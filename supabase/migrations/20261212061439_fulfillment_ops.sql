create table postcard.fulfillment_incidents(
    id bigint generated always as identity primary key, orderid text not null references postcard.orders,
    requestid text not null, kind text not null check(kind in ('returned','lost','reshipped')),
    reason text not null, followup text not null, at bigint not null, unique(orderid,requestid)
);
create index incidents_order on postcard.fulfillment_incidents(orderid,id);
alter table postcard.fulfillment_incidents enable row level security;
revoke all on postcard.fulfillment_incidents from public,anon,authenticated,service_role;

create function postcard.record_incident(target text, payload jsonb) returns void
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    request_id text := payload->>'requestId';
    incident text := payload->>'kind';
    why text := btrim(payload->>'reason');
    follow_up text := btrim(payload->>'followUp');
    prior fulfillment_incidents;
    previous text;
begin
    perform customer_fields(payload,array['requestId','kind','reason','followUp','expectedCount']);
    if not (payload ?& array['requestId','kind','reason','followUp','expectedCount'])
        or exists(select from jsonb_each(payload-'expectedCount') where jsonb_typeof(value)<>'string')
        or jsonb_typeof(payload->'expectedCount')<>'number' or (payload->>'expectedCount') !~ '^[0-9]{1,15}$'
        or request_id collate "C" !~ '^[A-Za-z0-9_-]{16,128}$'
        or incident not in ('returned','lost','reshipped')
        or why='' or follow_up='' or length(payload->>'reason')>200 or length(payload->>'followUp')>300
        or (why || follow_up) ~ '[[:cntrl:]]' then raise exception '400:처리 이력을 확인해 주세요.';
    end if;
    perform 1 from orders where orderid=target for update;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    if order_blocked(target) or not exists(select from addresses where orderid=target and shippedat is not null)
        then raise exception '409:발송 완료 후에만 기록할 수 있어요.'; end if;
    select * into prior from fulfillment_incidents where orderid=target and requestid=request_id;
    if found then
        if (incident,why,follow_up)=(prior.kind,prior.reason,prior.followup) then return; end if;
        raise exception '409:이미 다른 내용으로 저장된 이력이에요.';
    end if;
    select kind into previous from fulfillment_incidents where orderid=target order by id desc limit 1;
    if (select count(*) from fulfillment_incidents where orderid=target)<>(payload->>'expectedCount')::bigint
        or (incident='reshipped' and (previous is null or previous='reshipped')) then
        raise exception '409:가장 최근의 반송·분실 이력을 확인해 주세요.';
    end if;
    insert into fulfillment_incidents(orderid,requestid,kind,reason,followup,at)
        values(target,request_id,incident,why,follow_up,now_ms());
end
$$;

-- Narrow list projection. Never materialize private details to filter an admin queue.
create view postcard.admin_queue with (security_invoker=true) as
    select o.orderid,o.orderordinal,o.sendername,o.receivername,o.status,o.createdat,
        coalesce(o.paymentupdatedat,p.approvedat,o.recordedpaidat) as paymentupdatedat,
        coalesce(p.approvedat,o.recordedpaidat) as paidat,a.readyat,a.producedat,a.shippedat,
        n.day,n.sequence,l.addressrevision,l.heldat,l.rework,
        postcard.fulfillment_status(o.status,a.orderid is not null,a.producedat,a.shippedat) as stage
    from postcard.orders o left join postcard.addresses a using(orderid)
    left join postcard.address_links l using(orderid) left join postcard.order_approvals p using(orderid)
    left join postcard.postcard_numbers n using(orderid);
revoke all on postcard.admin_queue from public,anon,authenticated,service_role;

create function postcard.admin_summary(q postcard.admin_queue) returns jsonb
language sql stable set search_path = pg_catalog, postcard, pg_temp as $$
    select jsonb_build_object('orderId',q.orderid,'senderName',q.sendername,'receiverName',q.receivername,'status',q.status,
        'fulfillmentStatus',q.stage,'createdAt',iso_ms(q.createdat),'paymentUpdatedAt',iso_ms(q.paymentupdatedat),
        'paidAt',iso_ms(q.paidat),'readyAt',iso_ms(q.readyat),'producedAt',iso_ms(q.producedat),'shippedAt',iso_ms(q.shippedat))
        || case when q.day is null then '{}'::jsonb else
            jsonb_build_object('postcardNumber',jsonb_build_object('day',q.day,'sequence',q.sequence)) end
        || case when q.addressrevision>0 then jsonb_strip_nulls(jsonb_build_object('addressRevision',q.addressrevision,
            'onHold',case when q.heldat is not null then true end,'rework',q.rework)) else '{}'::jsonb end
$$;

create function postcard.search_queue(payload jsonb) returns jsonb
language plpgsql stable set search_path = pg_catalog, postcard, pg_temp as $$
declare
    choice text := coalesce(payload->>'filter','all');
    term text := lower(btrim(coalesce(payload->>'search','')));
    selected text := payload->>'selectedId';
    size integer;
    requested integer;
    result jsonb;
begin
    perform customer_fields(payload,array['filter','search','page','pageSize','selectedId']);
    if choice not in ('all','unpaid','held','awaiting_address','ready_to_produce','ready_to_ship','shipped')
        or (payload ? 'search' and jsonb_typeof(payload->'search')<>'string') or length(term)>100 or term ~ '[[:cntrl:]]'
        or selected !~ '^[a-f0-9-]{36}$'
        or (payload ? 'page' and (jsonb_typeof(payload->'page')<>'number' or payload->>'page' !~ '^[1-9][0-9]{0,6}$'))
        or (payload ? 'pageSize' and (jsonb_typeof(payload->'pageSize')<>'number' or payload->>'pageSize' !~ '^[1-9][0-9]{0,2}$'))
        then raise exception '400:주문 목록 조회 조건을 확인해 주세요.';
    end if;
    size := coalesce((payload->>'pageSize')::integer,30);
    requested := coalesce((payload->>'page')::integer,1);
    if size>100 or requested>1000000 then raise exception '400:주문 목록 조회 조건을 확인해 주세요.'; end if;
    with matches as materialized (
        select q as item, case when q.heldat is not null then 'held' else coalesce(q.stage,'unpaid') end as queue
        from admin_queue q
        where term='' or strpos(lower(q.orderid),term)>0 or strpos(lower(q.sendername),term)>0
            or strpos(lower(q.receivername),term)>0 or strpos(case when q.day is null then '주문번호 끝 ' || right(q.orderid,8)
            else substring(q.day,6,2)::int || '월 ' || right(q.day,2)::int || '일 ' || q.sequence || '번째 엽서' end,term)>0
    ), counts as (
        select jsonb_build_object('all',coalesce(sum(n),0)) || coalesce(jsonb_object_agg(queue,n),'{}') as totals
        from (select queue,count(*) as n from matches group by queue) c
    ), bounds as (
        select totals,coalesce((totals->>choice)::int,0) as total,
            least(requested,greatest(1,(coalesce((totals->>choice)::int,0)+size-1)/size)) as page from counts
    ), results as (
        select item,queue from matches where choice='all' or queue=choice
        order by (queue='ready_to_produce') desc,case when queue='ready_to_produce' then (item).readyat end asc nulls last,
            (item).orderordinal limit size offset (select (page-1)*size from bounds)
    )
    select jsonb_build_object('orders',coalesce((select jsonb_agg(admin_summary(item)) from results),'[]'),
        'counts',totals,'total',total,'page',page,'pageSize',size)
        || coalesce((select jsonb_build_object('selected',admin_summary(q)) from admin_queue q where q.orderid=selected),'{}')
        into result from bounds;
    return result;
end
$$;

-- Preserve prior checks, transitions, masks and address controls. The existing
-- queue_shipped trigger enqueues the original dispatch once. Incidents are append-only.
alter function postcard.admin_order_request(text,text,jsonb) rename to admin_order_before_ops;
create function postcard.admin_order_request(method text, route text, payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    target text := split_part(route,'/',5);
    result jsonb;
    history jsonb;
begin
    if method='GET' and route='/api/admin/orders' then return search_queue('{}'); end if;
    if method='POST' and route='/api/admin/orders/search' then return search_queue(payload); end if;
    if method='POST' and route ~ '^/api/admin/orders/[a-f0-9-]{36}/incident$' then
        perform record_incident(target,payload);
        result := admin_order_before_ops('GET','/api/admin/orders/' || target,'{}');
    else
        result := admin_order_before_ops(method,route,payload);
    end if;
    if result#>>'{order,fulfillmentStatus}'='shipped' then
        select jsonb_agg(jsonb_build_object('kind',kind,'reason',reason,'followUp',followup,'at',iso_ms(at)) order by id desc)
            into history from fulfillment_incidents where orderid=target;
        if history is not null then result := jsonb_set(result,'{order,incidents}',history); end if;
    end if;
    return result;
end
$$;
revoke all on function postcard.record_incident(text,jsonb),postcard.admin_summary(postcard.admin_queue),
    postcard.search_queue(jsonb),postcard.admin_order_request(text,text,jsonb) from public,anon,authenticated,service_role;

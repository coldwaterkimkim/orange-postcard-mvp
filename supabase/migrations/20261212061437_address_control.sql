-- Serialize changes on the order, then re-read the link. A share token matched
-- before waiting on the lock might no longer identify the current revision.
alter table postcard.address_links
    add column addressrevision integer not null default 0,
    add column heldat bigint,
    add column rework text check(rework in ('standard','envelope','remake'));
alter table postcard.addresses add column submissionid text;
create table postcard.address_events(
    orderid text not null references postcard.orders, revision integer not null,
    kind text not null check(kind in ('hold','resume','reissue')), at bigint not null,
    mode text, previousreadyat bigint, previousproducedat bigint,
    previouspostcode text, previousbase text, previousdetail text,
    primary key(orderid,revision)
);
alter table postcard.address_events enable row level security;
revoke all on postcard.address_events from public,anon,authenticated,service_role;

create function postcard.order_blocked(p_orderid text) returns boolean
language sql stable set search_path = pg_catalog, postcard, pg_temp as $$
    select not exists (
        select 1 from orders o join address_links l using(orderid)
        where o.orderid=p_orderid and o.status='paid' and l.heldat is null
    )
$$;

create function postcard.check_address_revision(payload jsonb, revision integer)
returns void language plpgsql set search_path = pg_catalog as $$
begin
    if coalesce(payload->'addressRevision','0'::jsonb) is distinct from to_jsonb(revision) then
        raise exception '409:주소 처리 상태가 변경됐어요. 다시 확인해 주세요.';
    end if;
end
$$;

alter function postcard.owner_order(postcard.orders) rename to owner_order_before_control;
create function postcard.owner_order(row_data postcard.orders) returns jsonb
language plpgsql stable set search_path = pg_catalog, postcard, pg_temp as $$
declare
    result jsonb := owner_order_before_control(row_data);
    link address_links;
begin
    if row_data.status='paid' then
        select * into link from address_links where orderid=row_data.orderid;
        if link.addressrevision>0 then
            result := result || jsonb_build_object('addressRevision',link.addressrevision);
            if link.heldat is not null then result := (result - 'shareToken') || '{"onHold":true}'::jsonb; end if;
        end if;
    end if;
    return result;
end
$$;

-- Keep the established projection for lookup and inquiry consumers.
alter view postcard.customer_orders rename to customer_orders_before_control;
create view postcard.customer_orders with (security_invoker=true) as
    select c.orderid,c.orderordinal,c.status,c.sendername,c.senderphone,c.ownertoken,c.registered,
        c.day,c.sequence,c.approvedat,c.approvalid,c.fulfillment,
        c.summary || case when l.heldat is not null then '{"onHold":true}'::jsonb else '{}'::jsonb end as summary
    from postcard.customer_orders_before_control c left join postcard.address_links l using(orderid);
revoke all on postcard.customer_orders from public,anon,authenticated,service_role;

alter function postcard.order_request(text,text,jsonb,text) rename to order_request_before_control;
create function postcard.order_request(method text, route text, payload jsonb, bearer text)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    target text;
    direct boolean;
    link address_links;
    saved addresses;
    result jsonb;
    submission text := payload->>'submissionId';
begin
    if route not in ('/api/address','/api/gift-address','/api/order/recipient-link-copied','/api/order/gift-message')
        or bearer is null or bearer !~ '^[a-f0-9]{64}$' then
        return order_request_before_control(method,route,payload,bearer);
    end if;
    perform settle_due();
    select orderid into target from orders where ownertoken=bearer;
    direct := found;
    if not direct and route in ('/api/address','/api/gift-address') then
        select orderid into target from address_links where sharetoken=bearer;
    end if;
    if target is null then raise exception '404:주소 입력 링크를 찾을 수 없어요.'; end if;
    if method='POST' then perform 1 from orders where orderid=target for update; end if;
    select * into link from address_links where orderid=target;
    if not direct and link.sharetoken is distinct from bearer then raise exception '404:주소 입력 링크를 찾을 수 없어요.'; end if;
    if link.heldat is not null then raise exception '409:주소 처리가 보류됐어요.'; end if;
    if method='POST' and route in ('/api/address','/api/order/recipient-link-copied') then
        if direct or payload ? 'addressRevision' then perform check_address_revision(payload,coalesce(link.addressrevision,0)); end if;
        payload := payload - 'addressRevision';
        if route='/api/address' then
            if payload ? 'submissionId' and (jsonb_typeof(payload->'submissionId') is distinct from 'string'
                or submission collate "C" !~ '^[A-Za-z0-9_-]{16,128}$') then
                raise exception '400:요청 번호를 확인해 주세요.';
            end if;
            payload := payload - 'submissionId';
            select * into saved from addresses where orderid=target;
            if found and (saved.submissionid,saved.postcode,saved.baseaddress,saved.detailaddress)
                is distinct from (submission,payload->>'postcode',btrim(payload->>'baseAddress'),btrim(payload->>'detailAddress')) then
                raise exception '409:이미 다른 요청으로 등록된 주소예요.';
            end if;
        end if;
    end if;
    result := order_request_before_control(method,route,payload,bearer);
    if route='/api/address' and method='POST' and saved.orderid is null and submission is not null then
        update addresses set submissionid=submission where orderid=target;
    end if;
    return result;
end
$$;

create function postcard.address_control_action(target text, action text, payload jsonb)
returns void language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    payment text;
    link address_links;
    saved addresses;
    stamp bigint;
    choice text := payload->>'mode';
begin
    perform customer_fields(payload,case when action='reissue' then array['addressRevision','mode'] else array['addressRevision'] end);
    select status into payment from orders where orderid=target for update;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    select * into link from address_links where orderid=target for update;
    if not found or payment<>'paid' then raise exception '409:결제된 주문만 처리할 수 있어요.'; end if;
    perform check_address_revision(payload,link.addressrevision);
    select * into saved from addresses where orderid=target for update;
    if saved.shippedat is not null or (link.heldat is not null)=(action='hold') then
        raise exception '409:현재 상태에서 처리할 수 없어요.';
    end if;
    if action='reissue' then
        if saved.producedat is not null or link.rework in ('envelope','remake') then
            if choice is null or choice not in ('envelope','remake') then
                raise exception '400:봉투 교체 또는 재제작 여부를 확인해 주세요.';
            end if;
        elsif choice is distinct from 'standard' then raise exception '400:주소 정정 방식을 확인해 주세요.';
        end if;
    else
        saved := null;
    end if;
    stamp := now_ms();
    insert into address_events(orderid,revision,kind,at,mode,previousreadyat,previousproducedat,
        previouspostcode,previousbase,previousdetail)
        values(target,link.addressrevision+1,action,stamp,choice,saved.readyat,saved.producedat,
            saved.postcode,saved.baseaddress,saved.detailaddress);
    if action='reissue' then
        delete from addresses where orderid=target;
        update address_links set sharetoken=new_token(32),recipientlinkcopied=0,rework=choice where orderid=target;
    end if;
    update address_links set addressrevision=addressrevision+1,heldat=case when action='hold' then stamp end where orderid=target;
end
$$;

create function postcard.admin_address_flags(link postcard.address_links) returns jsonb
language sql stable set search_path = pg_catalog as $$
    select case when link.addressrevision>0 then jsonb_strip_nulls(jsonb_build_object(
        'addressRevision',link.addressrevision,'onHold',case when link.heldat is not null then true end,'rework',link.rework))
        else '{}'::jsonb end
$$;

alter function postcard.admin_order_request(text,text,jsonb) rename to admin_order_before_control;
create function postcard.admin_order_request(method text, route text, payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    target text := split_part(route,'/',5);
    action text := split_part(route,'/',6);
    result jsonb;
    extra jsonb;
    link address_links;
begin
    if method='POST' and route ~ '^/api/admin/orders/[0-9a-f-]{36}/(hold|resume|reissue)$' then
        perform address_control_action(target,action,payload);
        result := admin_order_before_control('GET','/api/admin/orders/' || target,'{}');
    else
        if method='POST' and action in ('produce','ship') then
            perform 1 from orders where orderid=target for update;
            select * into link from address_links where orderid=target;
            perform check_address_revision(payload,coalesce(link.addressrevision,0));
            if link.heldat is not null then raise exception '409:처리 보류 중인 주문이에요.'; end if;
            payload := payload - 'addressRevision';
        end if;
        result := admin_order_before_control(method,route,payload);
    end if;
    if result ? 'order' then
        select * into link from address_links where orderid=target;
        if link.addressrevision>0 then
            extra := admin_address_flags(link) || jsonb_build_object('addressHistory',
                (select jsonb_agg(jsonb_build_object('kind',kind,'at',iso_ms(at),'mode',mode) order by revision desc)
                    from address_events where orderid=target));
            if link.rework is not null and link.heldat is null and result#>>'{order,fulfillmentStatus}'='awaiting_address' then
                extra := extra || jsonb_build_object('replacementToken',link.sharetoken);
            end if;
            result := jsonb_set(result,'{order}',(result->'order') || extra);
        end if;
    elsif result ? 'orders' then
        select coalesce(jsonb_agg(item || admin_address_flags(l) order by n),'[]') into extra
            from jsonb_array_elements(result->'orders') with ordinality as rows(item,n)
            left join address_links l on l.orderid=item->>'orderId';
        result := jsonb_set(result,'{orders}',extra);
    end if;
    return result;
end
$$;
revoke all on function postcard.order_blocked(text),postcard.check_address_revision(jsonb,integer),
    postcard.owner_order(postcard.orders),postcard.order_request(text,text,jsonb,text),
    postcard.address_control_action(text,text,jsonb),postcard.admin_address_flags(postcard.address_links),
    postcard.admin_order_request(text,text,jsonb) from public,anon,authenticated,service_role;

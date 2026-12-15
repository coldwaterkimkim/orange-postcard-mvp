-- Keep original dispatch time and old unnumbered orders intact. The current
-- shipment changes only on reship. A correction keeps its notification keys.
alter table postcard.addresses
    add column shipment_no integer not null default 1 check (shipment_no>0),
    add column deliveredat bigint check (deliveredat is null or (shippedat is not null and deliveredat>=shippedat));
alter table postcard.fulfillment_incidents add column trackingnumber text;
create table postcard.postal_shipments (
    orderid text not null references postcard.orders,
    shipment_no integer not null check (shipment_no>0),
    trackingnumber text not null unique check (trackingnumber collate "C" ~ '^[0-9]{13}$'),
    shippedat bigint not null,
    deliveredat bigint check (deliveredat>=shippedat),
    lasttrackedat bigint,
    problem boolean not null default false,
    registered boolean not null default false,
    failures integer not null default 0,
    corrections jsonb not null default '[]' check (jsonb_typeof(corrections)='array'),
    primary key (orderid,shipment_no)
);
create index postal_open on postcard.postal_shipments(lasttrackedat,shippedat)
    where deliveredat is null and not problem;
alter table postcard.postal_shipments enable row level security;
revoke all on postcard.postal_shipments from public,anon,authenticated,service_role;

do $$
begin
    if to_regrole('postcard_backup_reader') is not null then
        grant select on postcard.postal_shipments to postcard_backup_reader;
    end if;
end $$;

-- The order reference stays unchanged for all worker checks, cost limits,
-- dashboard joins and receipts. Non-delivery events still have just one slot.
alter table postcard.sms_outbox
    add column shipment_no integer not null default 1
        check (shipment_no=1 or (kind in ('shipped','arrival') and shipment_no>1)),
    drop constraint sms_outbox_kind_check,
    add constraint sms_outbox_kind_check check (kind in ('otp','reply','paid','address','shipped','arrival','reminder24','reminder72')),
    drop constraint sms_outbox_kind_ref_key,
    add unique (kind,ref,shipment_no);

alter function postcard.order_sms_text(text,text) rename to order_sms_text_before_postal;
create function postcard.order_sms_text(event_kind text, p_orderid text) returns text
language sql stable strict set search_path='' as $$
    select case event_kind
        when 'shipped' then E'[오렌지포스트카드] 엽서를 발송했습니다.\n우편함에 도착하면 다시 안내해 드리겠습니다.\n배송 확인하기\n'
            || postcard.order_sms_link(p_orderid)
        when 'arrival' then E'[오렌지포스트카드] 엽서가 받는 분의 우편함에 도착했습니다.\n내 엽서 확인하기\n'
            || replace(postcard.order_sms_link(p_orderid),'/my-postcards/#r=','/my-postcards/?via=arrival#r=')
        else postcard.order_sms_text_before_postal(event_kind,p_orderid) end
$$;

create or replace function postcard.enqueue_sms() returns trigger
language plpgsql set search_path='' as $$
declare
    k text := tg_argv[0];
    r text;
    recipient text;
    seq integer := 1;
begin
    if (select value from postcard.settings where key='sms_enabled') is distinct from '1' then return new; end if;
    if k='otp' then
        r := new.id;
        recipient := new.senderphone;
    elsif k='reply' then
        r := new.inquiryid;
        recipient := new.phone;
    else
        r := new.orderid;
        if k in ('shipped','arrival') then seq := new.shipment_no; end if;
        select senderphone into recipient from postcard.orders where orderid=r;
    end if;
    if recipient ~ '^010[0-9]{8}$' then
        insert into postcard.sms_outbox(id,kind,ref,phone,body,shipment_no)
        values(postcard.customer_digest(k||chr(10)||r||case when seq=1 then '' else chr(10)||seq end),
               k,r,recipient,postcard.sms_text(k,r),seq)
        on conflict (kind,ref,shipment_no) do nothing;
    end if;
    return new;
end $$;
create trigger queue_reshipped after update of shipment_no on postcard.addresses
    for each row when (new.shipment_no>old.shipment_no) execute function postcard.enqueue_sms('shipped');
create trigger queue_arrival after update of deliveredat on postcard.addresses
    for each row when (old.deliveredat is null and new.deliveredat is not null)
    execute function postcard.enqueue_sms('arrival');

create or replace function postcard.schedule_reminders(stamp timestamptz default clock_timestamp()) returns void
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare ms bigint := floor(extract(epoch from stamp)*1000);
begin
    if extract(hour from stamp at time zone 'Asia/Seoul') not between 10 and 17 or
       not exists(select from settings where key='sms_enabled' and value='1') then return; end if;
    with due as (
        select o.orderid,o.senderphone,
            case when p.approvedat<=ms-259200000 then 'reminder72' else 'reminder24' end as kind
        from order_approvals p join orders o using(orderid)
        where p.approvedat>greatest(0,ms-604800000) and p.approvedat<=ms-86400000
            and o.status='paid' and order_sms_allowed(o.orderid) and not order_blocked(o.orderid)
            and not exists(select from addresses a where a.orderid=o.orderid)
    )
    insert into sms_outbox(id,kind,ref,phone,body,created_at,next_attempt)
        select customer_digest(d.kind||chr(10)||d.orderid),d.kind,d.orderid,d.senderphone,
            order_sms_text(d.kind,d.orderid),stamp,stamp from due d
        where not exists(select from sms_outbox q where q.ref=d.orderid and q.kind=d.kind)
        on conflict(kind,ref,shipment_no) do nothing;
end $$;

-- Keep approved and uncertain attempts available for the existing receipt flow.
-- sms_stop runs on reservation, final confirmation and admin retries only.
create function postcard.postal_incident(target text) returns boolean
language sql stable set search_path='' as $$
    select coalesce((select kind in ('returned','lost') from postcard.fulfillment_incidents
        where orderid=target order by id desc limit 1),false)
$$;
alter function postcard.sms_stop(postcard.sms_outbox,timestamptz) rename to sms_stop_before_postal;
create function postcard.sms_stop(q postcard.sms_outbox, stamp timestamptz) returns text
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
begin
    if q.kind in ('shipped','arrival') and (postal_incident(q.ref) or not exists (
        select from addresses a left join postal_shipments s using(orderid,shipment_no)
        where a.orderid=q.ref and a.shipment_no=q.shipment_no and not coalesce(s.problem,false)
          and ((q.kind='arrival' and s.deliveredat is not null) or
               (q.kind='shipped' and a.deliveredat is null))
    )) then return 'superseded'; end if;
    return sms_stop_before_postal(q,stamp);
end $$;

create or replace function postcard.manage_sms(payload jsonb) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    operation text := payload->>'action';
    category text := payload->>'kind';
    candidate text := payload->>'messageId';
    job sms_outbox;
    why text;
begin
    if operation in ('pause','resume') then
        perform customer_fields(payload,array['action','kind']);
        if category is null or category not in ('all','paid','address','shipped','arrival','otp','reply','reminder24','reminder72')
            then raise exception '400:문자 유형을 확인해 주세요.'; end if;
        update sms_health set paused=case when operation='pause' then array_append(array_remove(paused,category),category)
            else array_remove(paused,category) end
        where singleton;
        if operation='resume' then
            update sms_outbox set next_attempt=now() where state='held' and reason='paused'
              and (kind=category or category='all');
        end if;
        return '{"ok":true}'::jsonb;
    end if;
    perform customer_fields(payload,array['action','id','attempts','messageId']);
    select * into job from sms_outbox where id=payload->>'id' for update;
    if not found or to_jsonb(job.attempts) is distinct from payload->'attempts' or job.lease_until is not null
        then raise exception '409:문자 상태를 다시 확인해 주세요.'; end if;
    if operation='retry' and job.state='failed' and job.kind<>'otp' then
        why := sms_stop(job,clock_timestamp());
        if why in ('expired','ineligible','superseded') then raise exception '409:발송 대상이 변경되었어요.'; end if;
        update sms_outbox set state='queued',reason=null,body=null,next_attempt=now(),lease=null,
             message_id=null,provider_status=null,reported_at=null where id=job.id;
        if not found then raise exception '409:발송 대상이 변경되었어요.'; end if;
    elsif operation='check' and job.state='unknown' and job.next_attempt is null then
        if job.message_id is not null then
            -- The provider already supplied this id. Only resume read-only receipt lookups.
            update sms_outbox set state='accepted',lease=null,next_attempt=now(),reason=null where id=job.id;
        elsif candidate ~ '^M[A-Za-z0-9_-]{8,95}$' then
            -- Never trust a pasted id as proof of failure. Match the per-attempt tag first.
            update sms_outbox set candidate_id=candidate,lease=null,next_attempt=now() where id=job.id;
        else raise exception '400:솔라피 메시지 ID를 확인해 주세요.'; end if;
    else raise exception '409:문자 상태를 다시 확인해 주세요.'; end if;
    return '{"ok":true}'::jsonb;
end $$;

create function postcard.postal_number(value jsonb) returns text
language plpgsql immutable set search_path=pg_catalog as $$
begin
    if jsonb_typeof(value) is distinct from 'string' or (value#>>'{}') collate "C" !~ '^[0-9]{13}$' then
        raise exception '400:준등기 번호 13자리를 확인해 주세요.';
    end if;
    return value#>>'{}';
end $$;

-- Keep correction history private. Release mistyped numbers for their real
-- owners. For A -> B -> A on the SAME order, (orderid, number) would also match
-- a reply to the first A. Serialize just that reuse with the poller's batch lock.
create function postcard.postal_correction() returns trigger
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
begin
    if tg_op='UPDATE' then
        if new.trackingnumber=old.trackingnumber then return new; end if;
        new.corrections := old.corrections || jsonb_build_object(
            'trackingNumber',old.trackingnumber,'correctedAt',now_ms());
        new.lasttrackedat := null;
        new.problem := false;
        new.registered := false;
        new.failures := 0;
    end if;
    if exists (select from postal_shipments p where p.orderid=new.orderid and
        p.corrections @> jsonb_build_array(jsonb_build_object('trackingNumber',new.trackingnumber))) then
        if not pg_try_advisory_xact_lock(hashtextextended('postcard.poll_postal',0)) then
            raise exception '409:배송 조회 중이에요. 잠시 후 다시 시도해 주세요.';
        end if;
    end if;
    return new;
end $$;
create trigger remember_postal_correction before insert or update of trackingnumber on postcard.postal_shipments
    for each row execute function postcard.postal_correction();

-- All shipment writers lock the parent order first. Re-read the current number
-- under that lock: a delayed poll must not complete a corrected or replaced item.
create function postcard.postal_dispatch(target text, num text, reship boolean) returns void
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    a addresses;
    seq integer;
begin
    select * into strict a from addresses where orderid=target for update;
    seq := a.shipment_no+reship::integer;
    insert into postal_shipments(orderid,shipment_no,trackingnumber,shippedat)
        values(target,seq,num,case when reship then greatest(now_ms(),a.shippedat) else a.shippedat end)
        on conflict(trackingnumber) do nothing;
    if not found then raise exception '409:이미 사용한 준등기 번호예요.'; end if;
    if reship then
        update addresses set shipment_no=seq,deliveredat=null where orderid=target;
    end if;
end $$;

-- Carrier trouble is sticky until an operator verifies delivery or fixes the
-- number. A return or loss requires reshipment even for manual confirmation.
create function postcard.postal_update(target text, expected text, outcome text, at_ms bigint, manual boolean)
returns boolean language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    s postal_shipments;
    stamp bigint;
    arrived bigint;
begin
    perform 1 from orders where orderid=target for update;
    if not found or order_blocked(target) then return false; end if;
    select p.* into s from postal_shipments p join addresses a using(orderid,shipment_no)
        where p.orderid=target and p.trackingnumber=expected for update of p;
    if not found or postal_incident(target) or (s.problem and not manual) then return false; end if;
    if s.deliveredat is not null then return manual and outcome='delivered'; end if;
    stamp := now_ms();
    if outcome='delivered' then
        arrived := coalesce(at_ms,stamp);
        if arrived<s.shippedat or arrived>stamp then return false; end if;
    elsif outcome is null or outcome not in ('pending','problem','unavailable') or at_ms is not null then
        return false;
    end if;
    update postal_shipments set lasttrackedat=stamp,deliveredat=arrived,problem=outcome='problem',
        registered=registered or outcome<>'unavailable',
        failures=case when outcome='unavailable' then failures+1 else 0 end
        where orderid=target and shipment_no=s.shipment_no;
    if arrived is not null then
        update addresses set deliveredat=arrived where orderid=target;
    end if;
    return true;
end $$;
create function postcard.postal_result(target text,expected text,outcome text,at_ms bigint)
returns boolean language sql set search_path='' as $$
    select postcard.postal_update(target,expected,outcome,at_ms,false)
$$;

create view postcard.postal_open_items with (security_invoker=true) as
    select p.*,postcard.postal_incident(p.orderid) as stopped
    from postcard.postal_shipments p join postcard.addresses a using(orderid,shipment_no)
    where p.deliveredat is null and not postcard.order_blocked(p.orderid);
revoke all on postcard.postal_open_items from public,anon,authenticated,service_role;

create function postcard.postal_due() returns table(orderid text,trackingnumber text,shippedat bigint)
language sql stable set search_path='' as $$
    select p.orderid,p.trackingnumber,p.shippedat from postcard.postal_open_items p
    where not p.stopped and not p.problem and
        (p.lasttrackedat is null or p.lasttrackedat<=extract(epoch from now())*1000-3600000)
    order by coalesce(p.lasttrackedat,p.shippedat),p.shippedat,p.orderid
$$;

-- A successful pending scan establishes receipt. Do not mistake a temporary
-- provider failure after that scan for a parcel that was never registered.
create function postcard.postal_faults() returns text[]
language sql stable set search_path='' as $$
    with items as (
        select p.*,to_timestamp(p.shippedat/1000.0) at time zone 'Asia/Seoul' as dispatched,
            now() at time zone 'Asia/Seoul' as checked
        from postcard.postal_open_items p
    )
    select array_remove(array[
        case when bool_or(not stopped and not problem and checked>=dispatched+interval '24 hours'
            and not registered) then 'postal_missing' end,
        case when bool_or(not stopped and not problem and checked>=dispatched+
            (case extract(isodow from dispatched) when 6 then 6 when 7 then 5 else 7 end)*interval '1 day')
            then 'postal_late' end,
        case when bool_or(problem) or exists (
            select from postcard.fulfillment_incidents i
            where i.kind in ('returned','lost') and not exists(
                select from postcard.fulfillment_incidents newer where newer.orderid=i.orderid and newer.id>i.id)
                and exists(select from postcard.postal_shipments t where t.orderid=i.orderid)
                and not postcard.order_blocked(i.orderid)
        ) then 'postal_problem' end,
        case when bool_or(not stopped and not problem and (failures>=3 or
            coalesce(lasttrackedat,shippedat)<=extract(epoch from now())*1000-10800000))
            then 'postal_outage' end
    ],null) from items
$$;

-- A shipment is never inferred from a legacy shippedAt. Do not expose a
-- number through the address recipient's link or the inquiry order selector.
create function postcard.postal_fields(num text, arrived bigint, checked bigint) returns jsonb
language sql immutable set search_path='' as $$
    select case when num is null then '{}'::jsonb else
        jsonb_build_object('trackingNumber',num,'deliveredAt',postcard.iso_ms(arrived),
            'lastTrackedAt',postcard.iso_ms(checked)) ||
        case when arrived is null then '{}'::jsonb else '{"fulfillmentStatus":"delivered"}'::jsonb end end
$$;
create function postcard.postal_fields(target text) returns jsonb
language sql stable set search_path='' as $$
    select coalesce((select postcard.postal_fields(p.trackingnumber,p.deliveredat,p.lasttrackedat)
        from postcard.addresses a join postcard.postal_shipments p using(orderid,shipment_no)
        where a.orderid=target),'{}'::jsonb)
$$;
alter function postcard.owner_order(postcard.orders) rename to owner_order_before_postal;
create function postcard.owner_order(row_data postcard.orders) returns jsonb
language sql stable set search_path='' as $$
    select postcard.owner_order_before_postal(row_data) ||
        case when row_data.status='paid' then postcard.postal_fields(row_data.orderid) else '{}'::jsonb end
$$;
alter function postcard.customer_request(text,text,jsonb,text,text,text) rename to customer_request_before_postal;
create function postcard.customer_request(method text, route text, payload jsonb, session_token text, peer text, origin text)
returns jsonb language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    result jsonb := customer_request_before_postal(method,route,payload,session_token,peer,origin);
begin
    if method='GET' and route='/api/lookup/orders' and result ? 'orders' then
        select jsonb_set(result,'{orders}',coalesce(jsonb_agg(item ||
            postal_fields(s.trackingnumber,s.deliveredat,s.lasttrackedat) order by ord),'[]'))
            into result from jsonb_array_elements(result->'orders') with ordinality as rows(item,ord)
            left join addresses a on a.orderid=item->>'orderId'
            left join postal_shipments s using(orderid,shipment_no);
    end if;
    return result;
end $$;

create or replace function postcard.record_incident(target text, payload jsonb) returns void
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    request_id text := payload->>'requestId';
    incident text := payload->>'kind';
    why text := btrim(payload->>'reason');
    follow_up text := btrim(payload->>'followUp');
    prior fulfillment_incidents;
    previous text;
    num text;
begin
    if incident='reshipped' then
        num := postal_number(payload->'trackingNumber');
        payload := payload-'trackingNumber';
    end if;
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
        if (incident,why,follow_up)=(prior.kind,prior.reason,prior.followup)
            and num is not distinct from prior.trackingnumber then return; end if;
        raise exception '409:이미 다른 내용으로 저장된 이력이에요.';
    end if;
    select kind into previous from fulfillment_incidents where orderid=target order by id desc limit 1;
    if (select count(*) from fulfillment_incidents where orderid=target)<>(payload->>'expectedCount')::bigint
        or (incident='reshipped' and (previous is null or previous='reshipped')) then
        raise exception '409:가장 최근의 반송·분실 이력을 확인해 주세요.';
    end if;
    if incident='reshipped' then perform postal_dispatch(target,num,true); end if;
    insert into fulfillment_incidents(orderid,requestid,kind,reason,followup,at,trackingnumber)
        values(target,request_id,incident,why,follow_up,now_ms(),num);
end
$$;

-- Dashboard figures distinguish in-transit from delivered orders. Neither is
-- counted as open production work.
create or replace view postcard.ops_orders with (security_invoker=true) as
with rows as (
    select o.orderid,o.amount,p.approvedat,n.day,n.sequence,a.readyat,a.producedat,a.shippedat,a.deliveredat,
        a.orderid is not null as registered, postcard.order_blocked(o.orderid) as blocked,
        floor(extract(epoch from now())*1000)::bigint as ms
    from postcard.orders o left join postcard.order_approvals p using(orderid)
        left join postcard.addresses a using(orderid) left join postcard.postcard_numbers n using(orderid)
    where o.status='paid' and postcard.order_sms_allowed(o.orderid)
), timed as (
    select *, case when approvedat>0 and approvedat<=ms then ms-approvedat end as elapsed from rows
)
select orderid,amount,approvedat,day,sequence,readyat,producedat,shippedat,registered,blocked,ms,elapsed,
    case when deliveredat is not null then 'delivered'
         when shippedat is not null then 'shipped'
         when blocked then 'held'
         when elapsed is null then 'undated'
         when not registered and elapsed>=604800000 then 'over7'
         when not registered and elapsed>=259200000 then 'over72'
         when not registered and elapsed>=86400000 then 'over24'
         when not registered then 'waiting'
         when producedat is not null then 'ship'
         when readyat<=ms-172800000 then 'late'
         else 'produce' end as stage,
    coalesce(approvedat between extract(epoch from postcard.sms_day(now()))*1000 and ms,false) as today
from timed;
revoke all on postcard.ops_orders from public,anon,authenticated,service_role;

create or replace function postcard.ops_filters(stage text,today boolean) returns text[]
language sql immutable set search_path='' as $$
    select array[stage]
        ||case when stage not in ('shipped','delivered') then array['total'] else '{}'::text[] end
        ||case when today then array['today'] else '{}'::text[] end
        ||case when stage in ('held','undated','over7') then array['review']
               when stage in ('over24','over72') then array['waiting']
               when stage='late' then array['produce'] else '{}'::text[] end
$$;

-- Narrow list projection. Never materialize private details to filter an admin queue.
create or replace view postcard.admin_queue with (security_invoker=true) as
    select o.orderid,o.orderordinal,o.sendername,o.receivername,o.status,o.createdat,
        coalesce(o.paymentupdatedat,p.approvedat,o.recordedpaidat) as paymentupdatedat,
        coalesce(p.approvedat,o.recordedpaidat) as paidat,a.readyat,a.producedat,a.shippedat,
        n.day,n.sequence,l.addressrevision,l.heldat,l.rework,
        case when o.status='paid' and a.deliveredat is not null then 'delivered'
            else postcard.fulfillment_status(o.status,a.orderid is not null,a.producedat,a.shippedat) end as stage,
        s.trackingnumber,a.deliveredat,s.lasttrackedat
    from postcard.orders o left join postcard.addresses a using(orderid)
    left join postcard.address_links l using(orderid) left join postcard.order_approvals p using(orderid)
    left join postcard.postcard_numbers n using(orderid)
    left join postcard.postal_shipments s using(orderid,shipment_no);
revoke all on postcard.admin_queue from public,anon,authenticated,service_role;

create or replace function postcard.admin_summary(q postcard.admin_queue) returns jsonb
language sql stable set search_path = pg_catalog, postcard, pg_temp as $$
    select jsonb_build_object('orderId',q.orderid,'senderName',q.sendername,'receiverName',q.receivername,'status',q.status,
        'fulfillmentStatus',q.stage,'createdAt',iso_ms(q.createdat),'paymentUpdatedAt',iso_ms(q.paymentupdatedat),
        'paidAt',iso_ms(q.paidat),'readyAt',iso_ms(q.readyat),'producedAt',iso_ms(q.producedat),'shippedAt',iso_ms(q.shippedat))
        || case when q.status='paid' then postal_fields(q.trackingnumber,q.deliveredat,q.lasttrackedat)
            else '{}'::jsonb end
        || case when q.day is null then '{}'::jsonb else
            jsonb_build_object('postcardNumber',jsonb_build_object('day',q.day,'sequence',q.sequence)) end
        || case when q.addressrevision>0 then jsonb_strip_nulls(jsonb_build_object('addressRevision',q.addressrevision,
            'onHold',case when q.heldat is not null then true end,'rework',q.rework)) else '{}'::jsonb end
$$;

create or replace function postcard.search_queue(payload jsonb) returns jsonb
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
    if choice not in ('all','unpaid','held','awaiting_address','ready_to_produce','ready_to_ship','shipped','delivered')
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
            or strpos(q.trackingnumber,term)>0 or strpos(lower(q.receivername),term)>0 or strpos(case when q.day is null then '주문번호 끝 ' || right(q.orderid,8)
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

create function postcard.postal_admin(target text, action text, payload jsonb) returns void
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    expected text := postal_number(payload->'expectedTrackingNumber');
    num text;
    s postal_shipments;
begin
    if action='deliver' then
        perform customer_fields(payload,array['expectedTrackingNumber']);
        if postal_update(target,expected,'delivered',null,true) then return; end if;
        raise exception '409:현재 배송 상태와 준등기 번호를 다시 확인해 주세요.';
    end if;
    perform customer_fields(payload,array['expectedTrackingNumber','trackingNumber']);
    num := postal_number(payload->'trackingNumber');
    perform 1 from orders where orderid=target for update;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    select p.* into s from postal_shipments p join addresses a using(orderid,shipment_no)
        where p.orderid=target and p.trackingnumber=expected for update of p;
    if not found or order_blocked(target) then
        raise exception '409:현재 배송 상태와 준등기 번호를 다시 확인해 주세요.';
    end if;
    if s.deliveredat is not null then raise exception '409:도착한 엽서의 준등기 번호는 변경할 수 없어요.'; end if;
    if num=expected then return; end if;
    begin
        update postal_shipments set trackingnumber=num
            where orderid=target and shipment_no=s.shipment_no;
    exception when unique_violation then raise exception '409:이미 사용한 준등기 번호예요.';
    end;
end $$;

-- Delegate the existing address revision, payment, production, shipping and
-- redaction checks. A failed number reservation rolls back the dispatch and SMS.
create or replace function postcard.admin_order_request(method text, route text, payload jsonb)
returns jsonb language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    target text := split_part(route,'/',5);
    action text := split_part(route,'/',6);
    result jsonb;
    history jsonb;
    num text;
    previous bigint;
begin
    if method='GET' and route='/api/admin/orders' then return search_queue('{}'); end if;
    if method='POST' and route='/api/admin/orders/search' then return search_queue(payload); end if;
    if method='POST' and route ~ '^/api/admin/orders/[a-f0-9-]{36}/ship$' then
        num := postal_number(payload->'trackingNumber');
        perform 1 from orders where orderid=target for update;
        select shippedat into previous from addresses where orderid=target;
        result := admin_order_before_ops(method,route,payload-'trackingNumber');
        if previous is null then
            perform postal_dispatch(target,num,false);
        elsif postal_fields(target)->>'trackingNumber' is distinct from num then
            raise exception '409:이미 발송한 주문이에요. 준등기 번호를 확인해 주세요.';
        end if;
    elsif method='POST' and route ~ '^/api/admin/orders/[a-f0-9-]{36}/(incident|deliver|correct-tracking)$' then
        if action='incident' then perform record_incident(target,payload);
        else perform postal_admin(target,action,payload); end if;
        result := admin_order_before_ops('GET','/api/admin/orders/' || target,'{}');
    else
        result := admin_order_before_ops(method,route,payload);
    end if;
    if result#>>'{order,fulfillmentStatus}'='shipped' then
        result := jsonb_set(result,'{order}',(result->'order') || postal_fields(target));
        select jsonb_agg(jsonb_build_object('kind',kind,'reason',reason,'followUp',followup,'at',iso_ms(at)) order by id desc)
            into history from fulfillment_incidents where orderid=target;
        if history is not null then result := jsonb_set(result,'{order,incidents}',history); end if;
    end if;
    return result;
end $$;

revoke all on function postcard.order_sms_text(text,text), postcard.postal_incident(text),
    postcard.sms_stop(postcard.sms_outbox,timestamptz), postcard.postal_number(jsonb),
    postcard.postal_correction(), postcard.postal_dispatch(text,text,boolean), postcard.postal_update(text,text,text,bigint,boolean),
    postcard.postal_result(text,text,text,bigint), postcard.postal_due(), postcard.postal_faults(),
    postcard.postal_fields(text,bigint,bigint), postcard.postal_fields(text),
    postcard.owner_order(postcard.orders), postcard.customer_request(text,text,jsonb,text,text,text),
    postcard.postal_admin(text,text,jsonb) from public,anon,authenticated,service_role;

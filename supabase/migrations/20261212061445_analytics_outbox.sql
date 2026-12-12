-- The client-facing API still delegates authorization and all state changes to
-- the existing dispatcher. Domain triggers write receipts in that same transaction.
-- Only anonymous keys go into the outbox. Nothing from a test environment or
-- historical import can become deliverable when the switch is turned on later.
create table postcard.analytics_orders (
    orderid text primary key references postcard.orders on delete cascade,
    order_key uuid not null unique default gen_random_uuid(),
    share_key uuid not null unique default gen_random_uuid(),
    distinct_id uuid not null default gen_random_uuid(), journey_id uuid, visit_id uuid,
    production boolean not null default false,
    address_version integer not null default 0
);
create table postcard.analytics_inquiries (
    inquiryid text primary key references postcard.inquiries on delete cascade,
    inquiry_key uuid not null unique default gen_random_uuid(),
    production boolean not null default false
);
create table postcard.analytics_outbox (
    uuid uuid primary key default gen_random_uuid(),
    event text not null, properties jsonb not null check (jsonb_typeof(properties)='object'),
    distinct_id uuid not null, occurred_ms bigint not null,
    production boolean not null, attempts integer not null default 0,
    next_ms bigint, lease uuid, sent_ms bigint, rejected boolean not null default false,
    check (production or next_ms is null)
);
create index analytics_due on postcard.analytics_outbox(next_ms,uuid) where next_ms is not null;
create index analytics_result_order on postcard.analytics_outbox((properties->>'order_key'),event);
create index analytics_result_time on postcard.analytics_outbox(occurred_ms) where production;
alter table postcard.analytics_orders enable row level security;
alter table postcard.analytics_inquiries enable row level security;
alter table postcard.analytics_outbox enable row level security;
revoke all on postcard.analytics_orders,postcard.analytics_inquiries,postcard.analytics_outbox from public,anon,authenticated,service_role;
insert into postcard.analytics_orders(orderid) select orderid from postcard.orders;
insert into postcard.analytics_inquiries(inquiryid) select id from postcard.inquiries;

create function postcard.analytics_live() returns boolean language sql stable set search_path='' as $$
    select exists (select from postcard.settings where key='analytics_environment' and value='production')
        and not exists (select from postcard.settings where key='mock_checkout_enabled' and value='1')
$$;

create function postcard.analytics_push(name text, props jsonb, live boolean, stamp bigint default null,
    visitor uuid default null) returns void language sql set search_path='' as $$
    insert into postcard.analytics_outbox(event,properties,distinct_id,occurred_ms,production,next_ms)
    select name,jsonb_strip_nulls(props),coalesce(visitor,gen_random_uuid()),coalesce(stamp,postcard.now_ms()),
        can_send,case when can_send then postcard.now_ms() end
    from (select coalesce(live,false) and postcard.analytics_live() as can_send) flags
$$;

create function postcard.analytics_order_result(target text, name text, props jsonb default '{}'::jsonb,
    stamp bigint default null) returns void language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    item analytics_orders%rowtype;
    visitor uuid;
    context jsonb;
begin
    select * into strict item from analytics_orders where orderid=target;
    if name in ('order_created','payment_succeeded','payment_failed','payment_cancelled') then
        visitor := item.distinct_id;
        props := props || jsonb_build_object('journey_id',item.journey_id,'visit_id',item.visit_id);
    elsif name='address_registered' then
        -- A link visitor never inherits the original buyer's visitor or journey.
        context := nullif(current_setting('postcard.address_analytics',true),'')::jsonb;
        visitor := (context->>'distinct_id')::uuid;
        props := props || jsonb_build_object('journey_id',context->>'journey_id','visit_id',context->>'visit_id');
    end if;
    perform analytics_push(name,props || jsonb_build_object('order_key',item.order_key),item.production,stamp,visitor);
end $$;

create function postcard.analytics_purchase() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
declare
    context jsonb;
    provider text;
    cost integer;
begin
    if tg_table_name='order_approvals' then
        select case when lower(btrim(paymentprovider)) in ('','mock') then 'mock' else 'other' end,amount
            into provider,cost from orders where orderid=new.orderid;
        perform analytics_order_result(new.orderid,'payment_succeeded',
            jsonb_build_object('amount',cost,'provider',provider),new.approvedat);
    elsif tg_op='INSERT' then
        context := nullif(current_setting('postcard.checkout_analytics',true),'')::jsonb;
        insert into analytics_orders(orderid,distinct_id,journey_id,visit_id,production)
        values (new.orderid,coalesce((context->>'distinct_id')::uuid,gen_random_uuid()),
            (context->>'journey_id')::uuid,(context->>'visit_id')::uuid,
            analytics_live() and lower(btrim(coalesce(new.paymentprovider,''))) not in ('','mock'));
        perform analytics_order_result(new.orderid,'order_created',
            jsonb_build_object('amount',new.amount,'provider',case when lower(btrim(new.paymentprovider)) in ('','mock') then 'mock' else 'other' end),
            new.createdat);
    elsif new.status in ('failed','cancelled') and old.status<>new.status then
        perform analytics_order_result(new.orderid,'payment_'||new.status,
            jsonb_build_object('reason_code',new.status,'provider',case when lower(btrim(new.paymentprovider)) in ('','mock') then 'mock' else 'other' end),
            new.paymentupdatedat);
    end if;
    return new;
end $$;
create trigger analytics_purchase after insert or update of status on postcard.orders
    for each row execute function postcard.analytics_purchase();
create trigger analytics_approved after insert on postcard.order_approvals
    for each row execute function postcard.analytics_purchase();

create function postcard.analytics_address() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
declare
    context jsonb := nullif(current_setting('postcard.address_analytics',true),'')::jsonb;
    actor text := coalesce(context->>'actor','unknown');
    paid bigint;
    version integer;
begin
    if tg_op='INSERT' or (new.readyat is not null and old.readyat is distinct from new.readyat) then
        update analytics_orders set address_version=address_version+1 where orderid=new.orderid returning address_version into version;
        select approvedat into paid from order_approvals where orderid=new.orderid;
        perform analytics_order_result(new.orderid,'address_registered',jsonb_build_object(
            'version',version,'actor',actor,'method',coalesce(context->>'method','unknown'),
            'share_mode',case when actor='recipient_link' then coalesce(context->>'share_mode','unknown') else 'none' end,
            'share_key',case when actor='recipient_link' then coalesce(context->>'share_key', (select share_key::text from analytics_orders where orderid=new.orderid)) end,
            'elapsed',case when paid is not null and new.readyat is not null then greatest(0,(new.readyat-paid)/1000) end
        ),new.readyat);
        perform analytics_order_result(new.orderid,'production_ready',jsonb_build_object('version',version),new.readyat);
    end if;
    if new.producedat is not null and (tg_op='INSERT' or old.producedat is null) then
        perform analytics_order_result(new.orderid,'production_completed','{}',new.producedat);
    end if;
    if new.shippedat is not null and (tg_op='INSERT' or old.shippedat is null) then
        perform analytics_order_result(new.orderid,'shipment_registered','{}',new.shippedat);
    end if;
    return new;
end $$;
create trigger analytics_address after insert or update of readyat,producedat,shippedat on postcard.addresses
    for each row execute function postcard.analytics_address();

create function postcard.analytics_inquiry() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
declare
    item analytics_inquiries%rowtype;
    linked analytics_orders%rowtype;
    started bigint;
begin
    if tg_table_name='inquiry_replies' then
        select * into strict item from analytics_inquiries where inquiryid=new.inquiryid;
        select createdat into started from inquiries where id=new.inquiryid;
        perform analytics_push('inquiry_answered',jsonb_build_object('inquiry_key',item.inquiry_key,
            'response_duration',greatest(0,(new.createdat-started)/1000)),item.production,new.createdat);
    elsif tg_op='INSERT' then
        select * into linked from analytics_orders where orderid=new.orderid;
        insert into analytics_inquiries(inquiryid,production)
            values (new.id,analytics_live() and (new.orderid is null or linked.production)) returning * into item;
        perform analytics_push('inquiry_submitted',jsonb_build_object('inquiry_key',item.inquiry_key,
            'order_key',linked.order_key,'guest',not new.replysmsenabled,'linked_order',new.orderid is not null),
            item.production,new.createdat);
    elsif new.replysmsenabled and not old.replysmsenabled then
        select * into strict item from analytics_inquiries where inquiryid=new.id;
        perform analytics_push('reply_notification_enabled',jsonb_build_object('inquiry_key',item.inquiry_key),item.production);
    end if;
    return new;
end $$;
create trigger analytics_inquiry after insert or update of replysmsenabled on postcard.inquiries
    for each row execute function postcard.analytics_inquiry();
create trigger analytics_reply after insert on postcard.inquiry_replies
    for each row execute function postcard.analytics_inquiry();

-- A provider receipt, not queueing or provider acceptance, confirms delivery.
create function postcard.analytics_sms() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
declare
    live boolean;
    props jsonb;
    stamp bigint;
    duration bigint;
    kind text := case when new.kind in ('otp','paid','address','shipped','reply','reminder','reminder24','reminder72')
        then new.kind else 'other' end;
begin
    if tg_op='UPDATE' and (old.state=new.state or new.state not in ('delivered','failed') or
        (new.state='failed' and new.next_attempt is not null)) then return new; end if;
    if new.kind='reply' then
        select production,jsonb_build_object('inquiry_key',inquiry_key) into live,props from analytics_inquiries
            where inquiryid=new.ref;
    elsif new.kind='otp' then
        live := analytics_live();
        props := '{}'::jsonb;
    else
        select production,jsonb_build_object('order_key',order_key) into live,props from analytics_orders
            where orderid=new.ref;
    end if;
    props := coalesce(props,'{}') || jsonb_build_object('message_kind',kind);
    if tg_op='INSERT' then
        perform analytics_push('sms_queued',props,live,(extract(epoch from new.created_at)*1000)::bigint);
    elsif new.state='delivered' then
        stamp := coalesce((extract(epoch from new.reported_at)*1000)::bigint,now_ms());
        duration := greatest(0,(stamp-(extract(epoch from new.created_at)*1000)::bigint)/1000);
        props := props || jsonb_build_object('delivery_duration',duration);
        perform analytics_push('sms_delivered',props,live,stamp);
        if new.kind='reply' then perform analytics_push('reply_sms_delivered',props,live,stamp); end if;
    else
        perform analytics_push('sms_failed',props,live);
    end if;
    return new;
end $$;
create trigger analytics_sms after insert or update of state on postcard.sms_outbox
    for each row execute function postcard.analytics_sms();

create function postcard.analytics_handling() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
begin
    if new.kind='reissue' then
        update analytics_orders set share_key=gen_random_uuid() where orderid=new.orderid;
        perform analytics_order_result(new.orderid,'address_correction_requested','{}',new.at);
    elsif new.kind='hold' then
        perform analytics_order_result(new.orderid,'order_held','{}',new.at);
    elsif new.kind in ('returned','reshipped') then
        perform analytics_order_result(new.orderid,case new.kind when 'returned' then 'shipment_returned' else 'shipment_resent' end,'{}',new.at);
    end if;
    return new;
end $$;
create trigger analytics_handling after insert on postcard.address_events
    for each row execute function postcard.analytics_handling();
create trigger analytics_incident after insert on postcard.fulfillment_incidents
    for each row execute function postcard.analytics_handling();
revoke all on function postcard.analytics_handling() from public,anon,authenticated,service_role;

-- Recheck the bridge before inspecting any order or challenge. Remove analytics
-- metadata before the existing strict validation / idempotency checks.
alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to postcard_request_before_analytics;
alter function public.postcard_request_before_analytics(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.postcard_request_before_analytics(text,text,text,jsonb,text,text,text)
    from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb language plpgsql security definer set search_path='' as $$
declare
    meta jsonb;
    result jsonb;
    target text;
    analysis_key uuid;
    share_id uuid;
    actor text;
    issued bigint;
    checkout boolean := p_method='POST' and p_route='/api/orders';
    address_write boolean := p_method='POST' and p_route in ('/api/address','/api/lookup/address');
    verifying boolean := p_method='POST' and p_route='/api/lookup/verify';
begin
    if p_bridge is null or length(p_bridge)>512 or not exists (
        select from postcard.settings where key='bridge_sha256' and value=encode(extensions.digest(p_bridge,'sha256'),'hex')
    ) then return jsonb_build_object('__error',403,'message','접근할 수 없어요.'); end if;
    if (checkout or address_write) and jsonb_typeof(p_payload)='object' and p_payload ? 'analytics' then
        meta := p_payload->'analytics';
        if jsonb_typeof(meta) is distinct from 'object' then
            return jsonb_build_object('__error',400,'message','분석 항목을 확인해 주세요.');
        end if;
        if (checkout and (not (meta ?& array['journey_id','visit_id','distinct_id']) or
                meta - array['journey_id','visit_id','distinct_id'] <> '{}')) or
            meta - array['journey_id','visit_id','distinct_id','method','share_key','share_mode'] <> '{}' or
            exists (select from jsonb_each(meta) where jsonb_typeof(value)<>'string' or
                case key when 'method' then value#>>'{}' not in ('search','manual')
                    when 'share_mode' then value#>>'{}' not in ('postcard','gift')
                    else value#>>'{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' end)
        then return jsonb_build_object('__error',400,'message','분석 항목을 확인해 주세요.'); end if;
        p_payload := p_payload - 'analytics';
    end if;
    if checkout then
        perform set_config('postcard.checkout_analytics',coalesce(meta::text,''),true);
    elsif address_write then
        actor := case when p_route='/api/lookup/address' then 'verified_sender'
            when exists (select from postcard.address_links where sharetoken=p_bearer) then 'recipient_link'
            when exists (select from postcard.orders o join postcard.lookup_sessions s
                on s.sendername=o.sendername and s.senderphone=o.senderphone where o.ownertoken=p_bearer
                and s.expiresat>postcard.now_ms() and s.digest=postcard.customer_digest(p_session)) then 'verified_sender'
            when exists (select from postcard.orders where ownertoken=p_bearer) then 'sender' else 'unknown' end;
        perform set_config('postcard.address_analytics',(coalesce(meta,'{}') || jsonb_build_object('actor',actor))::text,true);
    elsif verifying then
        select issuedat into issued from postcard.lookup_challenges where id=p_payload->>'challengeId';
    end if;
    result := postcard.postcard_request_before_analytics(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
    if checkout then perform set_config('postcard.checkout_analytics','',true); end if;
    if address_write then perform set_config('postcard.address_analytics','',true); end if;

    if verifying then
        if result->>'__error'='401' then
            perform postcard.analytics_push('verification_failed',
                '{"purpose":"lookup","reason_code":"invalid_or_expired"}',postcard.analytics_live());
        elsif result->>'ok'='true' and issued is not null then
            perform postcard.analytics_push('verification_succeeded',jsonb_build_object('purpose','lookup',
                'duration',greatest(0,(postcard.now_ms()-issued)/1000)),postcard.analytics_live());
        end if;
    end if;
    if result ? '__error' or p_method<>'GET' then return result; end if;

    if p_route in ('/api/order','/api/address','/api/gift-address','/api/lookup/order','/api/lookup/address') then
        if p_route in ('/api/order','/api/lookup/order') then
            target := result->>'orderId';
        elsif p_route='/api/lookup/address' then
            select o.orderid into target from postcard.orders o join postcard.lookup_sessions s
                on s.sendername=o.sendername and s.senderphone=o.senderphone
                where s.digest=postcard.customer_digest(p_session) and o.status='paid'
                and (o.orderid=p_bearer or o.locator=p_bearer or (o.ownerexpiresat is null and o.ownertoken=p_bearer));
        else
            select orderid into target from postcard.address_links where sharetoken=p_bearer;
        end if;
        if target is null then select orderid into target from postcard.orders where ownertoken=p_bearer; end if;
        select order_key,share_key into analysis_key,share_id from postcard.analytics_orders where orderid=target;
        if share_id is not null and (result ? 'registered' or result->>'status'='paid') then
            result := result || jsonb_build_object('shareKey',share_id);
        end if;
    elsif p_route ~ '^/api/lookup/inquiries/[a-f0-9-]{36}$' then
        select inquiry_key into analysis_key from postcard.analytics_inquiries where inquiryid=result#>>'{inquiry,id}';
        if analysis_key is not null then return jsonb_set(result,'{inquiry,analyticsKey}',to_jsonb(analysis_key)); end if;
    end if;
    if analysis_key is not null then return result || jsonb_build_object('analyticsKey',analysis_key); end if;
    return result;
end $$;

-- The dedicated worker can claim one sanitized event at a time. next_ms is
-- also the visibility deadline. An expired lease cannot ack a later claim.
create function public.postcard_analytics_worker(p_token text,p_action text,p_uuid uuid default null,p_lease uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    item postcard.analytics_outbox%rowtype;
    stamp bigint := postcard.now_ms();
begin
    if p_token is null or p_token !~ '^[0-9a-f]{64}$' or not exists (
        select from postcard.settings where key='analytics_worker_sha256' and value=encode(extensions.digest(p_token,'sha256'),'hex')
    ) then raise exception using errcode='42501',message='Analytics worker authentication required'; end if;
    if p_action='claim' then
        if not postcard.analytics_live() then return 'null'::jsonb; end if;
        update postcard.analytics_outbox q set attempts=q.attempts+1,next_ms=stamp+60000,lease=gen_random_uuid()
        where q.uuid=(select x.uuid from postcard.analytics_outbox x where x.production and x.next_ms<=stamp
            order by x.next_ms,x.uuid limit 1 for update skip locked)
        returning q.* into item;
        if not found then return 'null'::jsonb; end if;
        return jsonb_build_object('uuid',item.uuid,'lease',item.lease,'production',item.production,
            'event',item.event,'properties',item.properties,'distinct_id',item.distinct_id,
            'timestamp',postcard.iso_ms(item.occurred_ms));
    end if;
    if p_action is null or p_action not in ('sent','retry','rejected') then return 'false'::jsonb; end if;
    update postcard.analytics_outbox set lease=null,rejected=p_action='rejected',
        sent_ms=case when p_action='sent' then stamp end,
        next_ms=case when p_action='retry' then stamp + least(3600000,5000*(1 << least(attempts-1,10))) end
    where uuid=p_uuid and lease=p_lease and production;
    return to_jsonb(found);
end $$;

revoke all on function postcard.analytics_live(),postcard.analytics_push(text,jsonb,boolean,bigint,uuid),
    postcard.analytics_order_result(text,text,jsonb,bigint),postcard.analytics_purchase(),postcard.analytics_address(),
    postcard.analytics_inquiry(),postcard.analytics_sms() from public,anon,authenticated,service_role;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text),
    public.postcard_analytics_worker(text,text,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text),
    public.postcard_analytics_worker(text,text,uuid,uuid) to anon;
notify pgrst,'reload schema';

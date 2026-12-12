-- The authenticated server bridge owns the PayApp protocol. Never expose a
-- provider request, phone, redirect or receipt directly through a public table.
insert into postcard.settings(key,value) values ('payapp_checkout_enabled','0')
    on conflict (key) do nothing;

create table postcard.payapp_attempts (
    attempt_id uuid primary key default gen_random_uuid(),
    orderid text not null references postcard.orders(orderid),
    ordinal bigint generated always as identity,
    amount integer not null check(amount=3900),
    status text not null default 'issuing'
        check(status in ('issuing','waiting','failed','cancelled','paid','reversed')),
    mul_no text check(mul_no ~ '^[0-9]{1,64}$'),
    pay_url text,
    created_at timestamptz not null default clock_timestamp(),
    changed_at timestamptz not null default clock_timestamp(),
    check ((mul_no is null) = (status in ('issuing','failed'))),
    check (pay_url is null or mul_no is not null)
);
create index payapp_history on postcard.payapp_attempts(orderid,ordinal desc);
create unique index payapp_one_open on postcard.payapp_attempts(orderid)
    where status in ('issuing','waiting','paid');
-- A differently padded representation cannot bind the same transaction twice.
create unique index payapp_one_payment on postcard.payapp_attempts(ltrim(mul_no,'0')) where mul_no is not null;

-- Store one occurrence per provider state, including late states. No raw
-- webhook body, authorization data or sender details enter this journal.
create table postcard.payapp_notifications (
    attempt_id uuid not null references postcard.payapp_attempts(attempt_id),
    state integer not null check(state in (1,10,4,8,16,31,32,9,64)),
    received_at timestamptz not null default clock_timestamp(),
    applied boolean not null,
    primary key(attempt_id,state)
);
alter table postcard.payapp_attempts enable row level security;
alter table postcard.payapp_notifications enable row level security;
revoke all on postcard.payapp_attempts,postcard.payapp_notifications from public,anon,authenticated,service_role;
revoke all on sequence postcard.payapp_attempts_ordinal_seq from public,anon,authenticated,service_role;

-- Preserve the existing visitor attribution, capture gate and event schema.
-- The purchase trigger historically grouped all non-mock providers as 'other'.
alter function postcard.analytics_order_result(text,text,jsonb,bigint) rename to analytics_order_result_before_payapp;
create function postcard.analytics_order_result(target text, name text, props jsonb default '{}'::jsonb,
    stamp bigint default null) returns void language plpgsql set search_path='' as $$
begin
    if props->>'provider'='other' and exists(
        select from postcard.orders where orderid=target and paymentprovider='payapp'
    ) then
        props := props || '{"provider":"payapp"}';
    end if;
    perform postcard.analytics_order_result_before_payapp(target,name,props,stamp);
end $$;
revoke all on function postcard.analytics_order_result(text,text,jsonb,bigint),
    postcard.analytics_order_result_before_payapp(text,text,jsonb,bigint) from public,anon,authenticated,service_role;

-- BEFORE INSERT triggers run in name order. The existing admit_public_checkout
-- runs first, including its sender/peer locks, limits and request-id exemption.
-- Stamp the provider before the row (and the analytics INSERT trigger) sees it.
create function postcard.set_payapp_provider() returns trigger
language plpgsql set search_path='' as $$
begin
    new.paymentprovider := 'payapp';
    return new;
end $$;
create trigger set_payapp_provider before insert on postcard.orders
    for each row when (current_setting('postcard.payapp_order',true)='1')
    execute function postcard.set_payapp_provider();

create function postcard.payapp_create(body jsonb, peer text) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    meta jsonb := body->'analytics';
    result jsonb;
begin
    if meta is not null then
        perform customer_fields(meta,array['distinct_id','journey_id','visit_id']);
        if not (meta ?& array['distinct_id','journey_id','visit_id'])
            or exists (select from jsonb_each(meta) where jsonb_typeof(value)<>'string'
                or value#>>'{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') then
            raise exception '400:분석 항목을 확인해 주세요.';
        end if;
    end if;
    perform set_config('postcard.checkout_analytics',coalesce(meta::text,''),true);
    perform set_config('postcard.checkout_peer_hash',customer_digest(coalesce(nullif(btrim(left(peer,100)),''),'unknown')),true);
    perform set_config('postcard.payapp_order','1',true);
    result := create_order(body-'analytics');
    perform set_config('postcard.payapp_order','',true);
    perform set_config('postcard.checkout_peer_hash','',true);
    perform set_config('postcard.checkout_analytics','',true);
    -- An exact replay must never recover a mock/legacy owner's capability.
    if not exists(select from orders where orderid=result->>'orderId' and paymentprovider='payapp'
        and public_checkout and amount=3900 and ownerexpiresat>now_ms()) then
        raise exception '409:주문을 다시 확인해 주세요.';
    end if;
    return result || jsonb_build_object('checkoutUrl',case when result->>'status'='paid' then '/complete/' else '/pay/' end);
end $$;

-- The order row serializes issuance, binding, failure and provider receipts.
-- There is no timeout-based reissue. A lost request response is ambiguous.
create function postcard.payapp_begin(bearer text) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    purchase orders;
    attempt payapp_attempts;
begin
    select * into purchase from orders where ownertoken=bearer and paymentprovider='payapp'
        and amount=3900 and ownerexpiresat>now_ms() for update;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    if purchase.status='paid' then return '{"action":"paid"}'; end if;
    select * into attempt from payapp_attempts where orderid=purchase.orderid order by ordinal desc limit 1;
    if attempt.status='waiting' and attempt.pay_url is not null then
        return jsonb_build_object('action','reuse','payUrl',attempt.pay_url);
    elsif attempt.status in ('issuing','waiting') or purchase.status='processing' then
        return '{"action":"pending"}';
    elsif attempt.status in ('paid','reversed') or exists(select from order_approvals where orderid=purchase.orderid) then
        raise exception '409:승인이 취소된 주문이에요. 새 주문을 작성해 주세요.';
    end if;
    insert into payapp_attempts(orderid,amount) values(purchase.orderid,purchase.amount) returning * into attempt;
    update orders set status='pending',paymentupdatedat=now_ms()
        where orderid=purchase.orderid and status in ('failed','cancelled');
    return jsonb_build_object('action','request','attemptId',attempt.attempt_id,'amount',attempt.amount,'phone',purchase.senderphone);
end $$;

-- A verified callback can arrive before the payment-window response. Both paths
-- must agree on the same merchant number, even after a retry or a mode switch.
create function postcard.payapp_result(operation text, body jsonb, bearer text) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    target uuid;
    number_text text := body->>'mulNo';
    redirect text := body->>'payUrl';
    code integer;
    purchase orders;
    attempt payapp_attempts;
    next_status text;
    violated text;
    ok constant jsonb := '{"ok":true}';
begin
    perform customer_fields(body,case operation
        when 'bind' then array['attemptId','mulNo','payUrl']
        when 'fail' then array['attemptId']
        when 'notify' then array['attemptId','mulNo','price','state'] end);
    if jsonb_typeof(body->'attemptId') is distinct from 'string' or
        body->>'attemptId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
        raise exception '400:결제 요청 번호를 확인해 주세요.';
    end if;
    target := (body->>'attemptId')::uuid;
    if operation<>'fail' and (jsonb_typeof(body->'mulNo') is distinct from 'string'
        or number_text !~ '^[0-9]{1,64}$') then
        raise exception '400:거래 번호를 확인해 주세요.';
    end if;

    if operation='notify' then
        if bearer is not null or jsonb_typeof(body->'price') is distinct from 'number'
            or body->>'price' is distinct from '3900'
            or jsonb_typeof(body->'state') is distinct from 'number'
            or body->>'state' not in ('1','10','4','8','16','31','32','9','64') then
            raise exception '400:결제 결과를 확인해 주세요.';
        end if;
        code := (body->>'state')::integer;
        -- Same lock order as mark_paid: allocation lock first, then order.
        if code=4 then perform pg_advisory_xact_lock(480116,1); end if;
        select o.* into purchase from orders o join payapp_attempts a using(orderid)
            where a.attempt_id=target and o.paymentprovider='payapp' and o.amount=a.amount for update of o;
    else
        select * into purchase from orders where ownertoken=bearer and ownerexpiresat>now_ms()
            and paymentprovider='payapp' and amount=3900 for update;
    end if;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    select * into attempt from payapp_attempts where attempt_id=target and orderid=purchase.orderid for update;
    if not found then raise exception '404:결제 요청을 찾을 수 없어요.'; end if;

    if operation='fail' then
        if attempt.status='failed' then return ok; end if;
        if attempt.status<>'issuing' then raise exception '409:이미 처리된 결제 요청이에요.'; end if;
        update payapp_attempts set status='failed',changed_at=clock_timestamp() where attempt_id=target;
        update orders set status='failed',paymentupdatedat=now_ms() where orderid=purchase.orderid;
        return ok;
    end if;

    if attempt.status='failed' or (attempt.mul_no is not null and attempt.mul_no<>number_text) then
        raise exception '409:거래 번호와 결제 요청이 일치하지 않아요.';
    end if;
    if operation='bind' then
        if jsonb_typeof(body->'payUrl') is distinct from 'string' or length(redirect)>2048
            or redirect !~* '^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])*payapp[.]kr(/|[?])[^[:space:][:cntrl:]]+$'
            or position(chr(92) in redirect)>0 or position(bearer in lower(redirect))>0 then
            raise exception '400:결제창 주소를 확인해 주세요.';
        end if;
        if attempt.pay_url is not null then
            if attempt.pay_url<>redirect then raise exception '409:결제창 주소가 일치하지 않아요.'; end if;
            return ok;
        end if;
        update payapp_attempts set mul_no=number_text,pay_url=redirect,changed_at=clock_timestamp(),
            status=case when status='issuing' then 'waiting' else status end where attempt_id=target;
        return ok;
    end if;

    -- A request cancellation is not an approval reversal. Pending events never
    -- undo approvals, and neither kind of cancellation can be undone by a late 4.
    -- Superseded attempts keep their receipts without changing the new order.
    if not exists(select from payapp_attempts where orderid=purchase.orderid and ordinal>attempt.ordinal) then
        next_status := case
            when code in (9,64) and attempt.status<>'reversed' then 'reversed'
            when attempt.status='issuing' and code in (1,10) then 'waiting'
            when attempt.status in ('issuing','waiting') and code=4 then 'paid'
            when attempt.status in ('issuing','waiting') and code in (8,16,31,32) then 'cancelled'
        end;
    end if;
    insert into payapp_notifications(attempt_id,state,applied) values(target,code,next_status is not null)
        on conflict do nothing;
    if not found or next_status is null then return ok; end if;
    update payapp_attempts set mul_no=number_text,status=next_status,changed_at=clock_timestamp()
        where attempt_id=target;
    if next_status='paid' then
        perform mark_paid(purchase.orderid);
        -- A delayed server notification cannot revive expired checkout access.
        if purchase.ownerexpiresat<=now_ms() then
            update orders set ownerexpiresat=purchase.ownerexpiresat where orderid=purchase.orderid;
        end if;
    elsif next_status in ('cancelled','reversed') then
        -- Preserve approval, address and fulfillment history. Paid-only queues,
        -- customer access and worker checks all consult the order status.
        update orders set status='cancelled',paymentupdatedat=now_ms() where orderid=purchase.orderid and status<>'cancelled';
        update sms_outbox set state='expired',reason='ineligible',body=null,next_attempt=null
            where ref=purchase.orderid and kind in ('paid','address','shipped','reminder24','reminder72')
                and state in ('queued','held') and lease is null;
    end if;
    return ok;
exception when unique_violation then
    get stacked diagnostics violated = constraint_name;
    if violated='payapp_one_payment' then raise exception '409:이미 사용된 거래 번호예요.'; end if;
    raise;
end $$;

revoke all on function postcard.set_payapp_provider(),postcard.payapp_create(jsonb,text),
    postcard.payapp_begin(text),postcard.payapp_result(text,jsonb,text) from public,anon,authenticated,service_role;

alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_payapp;
alter function public.request_before_payapp(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_payapp(text,text,text,jsonb,text,text,text)
    from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
    payment boolean := p_route like '/api/payapp/%';
    issuing boolean := p_route in ('/api/payapp/orders','/api/payapp/begin');
    mock boolean := p_method='POST' and p_route in ('/api/orders','/api/mock-payment');
    result jsonb;
begin
    if payment or mock then
        if not postcard.bridge_valid(p_bridge) then raise exception '403:접근할 수 없어요.'; end if;
        if p_method is distinct from 'POST' then raise exception '404:요청 경로를 확인해 주세요.'; end if;
        -- Lock both switches in a deterministic order. A shutdown must not lose
        -- a previously issued payment, its binding, rejection or reversal.
        if issuing or mock then
            perform from postcard.settings where key in ('mock_checkout_enabled','payapp_checkout_enabled') order by key for share;
            if not exists(select from postcard.settings where key='payapp_checkout_enabled'
                    and value=case when mock then '0' else '1' end)
                or not exists(select from postcard.settings where key='mock_checkout_enabled'
                    and value=case when mock then '1' else '0' end) then
                raise exception '503:현재 결제를 이용할 수 없어요.';
            end if;
        end if;
        if payment then
            if jsonb_typeof(p_payload) is distinct from 'object' then raise exception '400:요청 항목을 확인해 주세요.'; end if;
            case p_route
                when '/api/payapp/orders' then
                    if p_bearer is not null then raise exception '400:요청 항목을 확인해 주세요.'; end if;
                    return postcard.payapp_create(p_payload,p_peer);
                when '/api/payapp/begin' then
                    if p_payload<>'{}' then raise exception '400:요청 항목을 확인해 주세요.'; end if;
                    return postcard.payapp_begin(p_bearer);
                when '/api/payapp/bind','/api/payapp/fail','/api/payapp/notify' then
                    return postcard.payapp_result(split_part(p_route,'/',4),p_payload,p_bearer);
                else raise exception '404:요청 경로를 확인해 주세요.';
            end case;
        end if;
    end if;
    result := postcard.request_before_payapp(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
    -- The customer can retry a cancelled request but not an approval reversal.
    -- Check only the order already returned by the existing authorization path.
    if p_method='GET' and p_route in ('/api/order','/api/lookup/order') and result->>'status'='cancelled'
        and exists(select from postcard.payapp_attempts where orderid=result->>'orderId' and status='reversed') then
        result := result || '{"paymentReversed":true}'::jsonb;
    end if;
    return result;
exception when sqlstate 'P0001' then
    if sqlerrm ~ '^(400|401|403|404|409|429|503):' then
        return jsonb_build_object('__error',left(sqlerrm,3)::int,'message',substring(sqlerrm from 5));
    end if;
    raise;
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;
notify pgrst,'reload schema';

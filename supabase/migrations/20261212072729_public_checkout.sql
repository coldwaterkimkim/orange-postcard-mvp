-- Admission still uses mock_checkout_enabled, which this migration never enables.
-- Keep the payment provider and face value intact. Existing rows, imports and
-- direct inserts never acquire the public checkout marker on approval or replay.
alter table postcard.orders
    add column public_checkout boolean not null default false,
    add column checkout_peer_hash text;
create index orders_checkout_phone on postcard.orders(senderphone,createdat) where public_checkout;
create index orders_checkout_peer on postcard.orders(checkout_peer_hash,createdat) where checkout_peer_hash is not null;

-- Only the bridge supplies the peer. The existing inner guest checkout still
-- authenticates the bridge, locks the switch and validates the entire payload.
alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_public_checkout;
alter function public.request_before_public_checkout(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_public_checkout(text,text,text,jsonb,text,text,text)
    from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
    if p_method='POST' and p_route='/api/orders' then
        perform set_config('postcard.checkout_peer_hash',
            postcard.customer_digest(coalesce(nullif(btrim(left(p_peer,100)),''),'unknown')),true);
        result := postcard.request_before_public_checkout(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
        perform set_config('postcard.checkout_peer_hash','',true);
        return result;
    end if;
    return postcard.request_before_public_checkout(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;

-- Match the guest-inquiry hourly ceilings. Serialize by sender then by peer,
-- counting pending and unsuccessful orders too. Reusing a request ID cannot
-- charge another slot or upgrade an old order via INSERT ... ON CONFLICT.
create function postcard.admit_public_checkout() returns trigger
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    peer_hash text := nullif(current_setting('postcard.checkout_peer_hash',true),'');
    cutoff bigint;
begin
    if peer_hash is null or new.paymentprovider<>'mock' or new.status<>'pending' then return new; end if;
    perform pg_advisory_xact_lock(35204,hashtext(new.senderphone));
    perform pg_advisory_xact_lock(35205,hashtext(peer_hash));
    if exists(select from orders where requestid=new.requestid) then return new; end if;
    cutoff := now_ms()-3600000;
    if (select count(*) from orders where public_checkout and senderphone=new.senderphone and createdat>cutoff)>=5
        or (select count(*) from orders where checkout_peer_hash=peer_hash and createdat>cutoff)>=20 then
        raise exception '429:요청이 많아요. 잠시 뒤 다시 시도해 주세요.';
    end if;
    new.public_checkout := true;
    new.checkout_peer_hash := peer_hash;
    return new;
end $$;
revoke all on function postcard.admit_public_checkout() from public,anon,authenticated,service_role;
create trigger admit_public_checkout before insert on postcard.orders
    for each row execute function postcard.admit_public_checkout();

-- The existing one-minute cron job calls this entry point by name.
alter function postcard.purge_expired_auth() rename to purge_auth_before_public_checkout;
create function postcard.purge_expired_auth() returns void language plpgsql set search_path='' as $$
begin
    perform postcard.purge_auth_before_public_checkout();
    update postcard.orders set checkout_peer_hash=null
        where checkout_peer_hash is not null and createdat<=postcard.now_ms()-3600000;
end $$;
revoke all on function postcard.purge_expired_auth(),postcard.purge_auth_before_public_checkout()
    from public,anon,authenticated,service_role;

-- Retire only the order backlog. Leave every OTP and inquiry reply untouched.
-- Do not lose a receipt, a pending journal recovery
-- or the cost of a send already authorized before the handoff.
do $$
begin
    lock table postcard.sms_outbox in share row exclusive mode;
    with retired as (
        update postcard.sms_outbox q
            set state='expired',reason='ineligible',next_attempt=null,lease=null,lease_until=null,body=null
        where q.kind in ('paid','address','shipped','reminder24','reminder72')
          and q.state in ('queued','held') and (q.lease is null or exists (
            select from postcard.sms_attempts a where a.event_id=q.id and a.attempt=q.attempts
              and a.state='reserved' and a.approved_at is null))
        returning q.id,q.attempts
    )
    update postcard.sms_attempts a set state='cancelled',estimated=0 from retired r
        where a.event_id=r.id and a.attempt=r.attempts and a.state='reserved' and a.approved_at is null;
end $$;

-- Both queue triggers, both worker checks, reminders and the operations views
-- depend on this predicate. OTP and inquiry notifications remain independent.
create or replace function postcard.order_sms_allowed(p_orderid text) returns boolean
language sql stable set search_path='' as $$
    select exists(select from postcard.orders where orderid=p_orderid
        and (lower(btrim(paymentprovider)) not in ('','mock')
            or (paymentprovider='mock' and public_checkout)))
$$;

-- Count fulfillment for public checkouts, but do not book simulated revenue.
create or replace function postcard.ops_summary_before_backup() returns jsonb
language sql stable set search_path=pg_catalog,postcard,pg_temp as $$
    with orderset as materialized (
        select w.stage,w.today,w.amount,lower(btrim(o.paymentprovider))='mock' as simulated
        from ops_orders w join orders o using(orderid)
    ), totals as (
        select f,count(*) as n from orderset cross join lateral unnest(ops_filters(stage,today)) f group by f
        union all select 'amount',coalesce(sum(amount),0) from orderset where today and not simulated
        union all select 'pending',count(*) from inquiries where status='pending'
        union all select 'registration',count(*) from inquiry_replies where notificationstatus='failed'
        union all select 'sms_'||state,count(*) from ops_messages group by state
    )
    select jsonb_build_object('asOf',now(),'counts',jsonb_object_agg(f,n),'system',sms_system()) from totals
$$;
notify pgrst,'reload schema';

-- No identifiers, free text, addresses or links leave the database. Four
-- monotonic counters survive monitor outages and commit with the business row.
create table postcard.monitor_counts(
    kind text primary key check(kind in ('paid','address','cancelled','inquiry')),
    total bigint not null default 0 check(total>=0)
);
insert into postcard.monitor_counts(kind) values ('paid'),('address'),('cancelled'),('inquiry');
alter table postcard.monitor_counts enable row level security;
revoke all on postcard.monitor_counts from public,anon,authenticated,service_role;

-- Older installations already have the restricted backup reader.
do $$
begin
    if to_regrole('postcard_backup_reader') is not null then
        grant select on postcard.monitor_counts to postcard_backup_reader;
    end if;
end $$;

create function postcard.count_monitor_event() returns trigger
language plpgsql set search_path='' as $$
begin
    -- No historical sweep. Ignore private test orders and simulated payments.
    if not exists(select from postcard.settings where key='sms_monitor_sha256' and value ~ '^[0-9a-f]{64}$') then
        return new;
    end if;
    if new.orderid is not null and not exists(
        select from postcard.orders o where o.orderid=new.orderid and o.paymentprovider='payapp'
          and (tg_argv[0] not in ('address','paid') or o.status='paid')
    ) then return new; end if;
    update postcard.monitor_counts set total=total+1 where kind=tg_argv[0];
    return new;
end $$;
revoke all on function postcard.count_monitor_event() from public,anon,authenticated,service_role;
create trigger monitor_payment after insert on postcard.order_approvals
    for each row execute function postcard.count_monitor_event('paid');
create trigger monitor_address after insert on postcard.addresses
    for each row execute function postcard.count_monitor_event('address');
create trigger monitor_cancel after update of status on postcard.orders
    for each row when (new.status='cancelled' and old.status is distinct from new.status)
    execute function postcard.count_monitor_event('cancelled');
create trigger monitor_inquiry after insert on postcard.inquiries
    for each row execute function postcard.count_monitor_event('inquiry');

create index monitor_analytics_pending on postcard.analytics_outbox(occurred_ms)
    where production and sent_ms is null;
create index monitor_sms_pending on postcard.sms_outbox(created_at)
    where state in ('queued','held');

-- Preserve the previous SMS-only RPC and its contract. This read-only endpoint
-- has no queue claim, administrative action or access to individual events.
create function public.postcard_sms_monitor(p_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
    stamp timestamptz := now();
    ms bigint := floor(extract(epoch from stamp)*1000);
    sms jsonb;
    result jsonb;
begin
    if p_token is null or p_token !~ '^[a-f0-9]{64}$' or not exists (
        select from postcard.settings s where s.key='sms_monitor_sha256' and s.value=postcard.customer_digest(p_token)
        and not exists(select from postcard.settings k where k.key<>s.key and k.key like '%_sha256' and k.value=s.value)
    ) then raise exception using errcode='42501',message='Monitor authentication required'; end if;

    -- Reuse the operational account, quota, spend and low-balance checks.
    -- The independent host allows a longer heartbeat delay than the dashboard.
    sms := postcard.sms_system()->'alerts';
    with attention as materialized (select category from postcard.ops_order_attention),
    backlog as (
        select exists(select from postcard.ops_messages where kind<>'otp' and state in ('queued','held')
            and created_at<=stamp-interval '5 minutes') as regular,
            exists(select from postcard.ops_messages where state='failed') as failed_sms,
            exists(select from postcard.ops_messages where state='unknown') as unknown_sms
    ), backup as (
        select max(value::bigint) filter(where key='backup_completed_ms') as completed,
               max(value::bigint) filter(where key='backup_failed_ms') as failed,
               postcard.backup_health_enabled() as enabled
        from postcard.settings where key in ('backup_completed_ms','backup_failed_ms') and value ~ '^[1-9][0-9]{12}$'
    )
    select jsonb_build_object(
        'counts',(select jsonb_object_agg(kind,total) from postcard.monitor_counts),
        'faults',array_remove(array[
            case when heartbeat is null or heartbeat<=stamp-interval '3 minutes' then 'worker' end,
            case when sms ? 'otp' then 'otp' end,
            case when regular then 'regular' end,
            case when sms ? 'balance' then 'balance' end,
            case when sms ? 'account' then 'account' end,
            case when sms ? 'quota' then 'quota' end,
            case when sms ? 'budget' then 'budget' end,
            case when failed_sms then 'failure' end,
            case when unknown_sms then 'unknown' end,
            case when exists(select from postcard.analytics_outbox where production and sent_ms is null
                and occurred_ms<=ms-1800000) then 'analytics' end,
            case when enabled and failed>coalesce(completed,0) then 'backup_failed' end,
            case when enabled and (completed is null or completed<=ms-93600000) then 'backup_stale' end,
            case when exists(select from postcard.ops_orders where stage='late') then 'production' end,
            case when exists(select from attention where category='ship_late') then 'ship_late' end,
            case when exists(select from attention where category='payment_review') then 'payment_review' end
        ],null)
    ) into result from postcard.sms_health cross join backlog cross join backup where singleton;
    return result;
end $$;
revoke all on function public.postcard_sms_monitor(text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_monitor(text) to anon;
notify pgrst,'reload schema';

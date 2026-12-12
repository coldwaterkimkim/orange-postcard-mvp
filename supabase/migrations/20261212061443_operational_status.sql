-- Schedule only the newest applicable reminder. An approval record, not a
-- reconstructed timestamp, is mandatory. Send-time checks are in sms_stop.
create index sms_approval_clock on postcard.order_approvals(approvedat);
create function postcard.schedule_reminders(stamp timestamptz default clock_timestamp()) returns void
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
        on conflict(kind,ref) do nothing;
end $$;
select cron.schedule('orangepostcard-address-reminders','*/5 1-8 * * *','select postcard.schedule_reminders()');

-- Each unshipped order belongs to exactly one work queue. Review takes precedence.
create view postcard.ops_orders with (security_invoker=true) as
with rows as (
    select o.orderid,o.amount,p.approvedat,n.day,n.sequence,a.readyat,a.producedat,a.shippedat,
        a.orderid is not null as registered, postcard.order_blocked(o.orderid) as blocked,
        floor(extract(epoch from now())*1000)::bigint as ms
    from postcard.orders o left join postcard.order_approvals p using(orderid)
        left join postcard.addresses a using(orderid) left join postcard.postcard_numbers n using(orderid)
    where o.status='paid' and postcard.order_sms_allowed(o.orderid)
), timed as (
    select *, case when approvedat>0 and approvedat<=ms then ms-approvedat end as elapsed from rows
)
select *,
    case when shippedat is not null then 'shipped'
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

create function postcard.ops_filters(stage text,today boolean) returns text[]
language sql immutable set search_path='' as $$
    select array[stage]
        ||case when stage<>'shipped' then array['total'] else '{}'::text[] end
        ||case when today then array['today'] else '{}'::text[] end
        ||case when stage in ('held','undated','over7') then array['review']
               when stage in ('over24','over72') then array['waiting']
               when stage='late' then array['produce'] else '{}'::text[] end
$$;

create view postcard.ops_messages with (security_invoker=true) as
select q.id,q.kind,case when q.kind<>'otp' then q.ref end as ref,q.created_at,q.state,q.reason,
       q.provider_status,q.attempts,q.message_id,
       q.state='unknown' and q.next_attempt is not null as checking
from postcard.sms_outbox q
where q.kind in ('otp','reply') or postcard.order_sms_allowed(q.ref);
revoke all on postcard.ops_messages from public,anon,authenticated,service_role;

create function postcard.sms_system() returns jsonb
language sql stable set search_path=pg_catalog,postcard,pg_temp as $$
    with health as (
        select *,coalesce(heartbeat<=now()-interval '60 seconds',true) as offline,
            balance_failed_at is null and balance_at>now()-interval '15 minutes' as balance_ok,
            expect_remaining and remaining_failed_at is null and remaining_at>now()-interval '15 minutes' as remaining_ok,
            quota_failed_at is null and quota_at>now()-interval '15 minutes' as quota_ok
        from sms_health
    ), backlog as (
        select min(created_at) as oldest,min(created_at) filter(where kind='otp') as otp,
            count(*) as n,coalesce(sum(case when kind='otp' then 19.8 else 49.5 end),0) as estimate
        from ops_messages where state in ('queued','held')
    ), cost as (
        select coalesce(sum(estimated),0) as total,count(*) as reserved_today
        from sms_attempts where reserved_at>=sms_day(now()) and state<>'cancelled'
    )
    select jsonb_build_object(
        'local',false,'enabled',exists(select from settings where key='sms_enabled' and value='1'),
        'heartbeat',heartbeat,'checkedAt',checked_at,'paused',paused,
        'balance',case when balance_ok then balance end,'remaining',case when remaining_ok then remaining end,
        'quotaTotal',case when quota_ok then quota_total end,'reservedToday',reserved_today,
        'cost',total,'dailyCap',15000,
        'oldestSeconds',coalesce(greatest(0,floor(extract(epoch from now()-oldest))),0),
        'backupAt',(select case when value ~ '^[0-9]{13}$' then to_timestamp(value::bigint/1000.0) end from settings
                where key='backup_completed_ms'),
        'alerts',array_remove(array[
            case when offline then 'worker' end,
            case when otp<=now()-interval '30 seconds' then 'otp' end,
            case when balance_ok is not true or quota_ok is not true
                or (expect_remaining and remaining_ok is not true) then 'account' end,
            case when balance<greatest(1000,estimate) then 'balance' end,
            case when remaining<greatest(20,n) or quota_total-reserved_today<greatest(20,n) then 'quota' end,
            case when total+estimate>=15000 then 'budget' end,
            case when exists(select from ops_messages where state in ('failed','unknown')) then 'failure' end
        ],null)
    ) from health,backlog,cost
$$;

create function postcard.ops_summary() returns jsonb
language sql stable set search_path=pg_catalog,postcard,pg_temp as $$
    with orderset as materialized (select stage,today,amount from ops_orders),
    totals as (
        select f,count(*) as n from orderset cross join lateral unnest(ops_filters(stage,today)) f group by f
        union all select 'amount',coalesce(sum(amount),0) from orderset where today
        union all select 'pending',count(*) from inquiries where status='pending'
        union all select 'registration',count(*) from inquiry_replies where notificationstatus='failed'
        union all select 'sms_'||state,count(*) from ops_messages group by state
    )
    select jsonb_build_object('asOf',now(),'counts',jsonb_object_agg(f,n),'system',sms_system()) from totals
$$;

create function postcard.ops_list(payload jsonb) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    choice text := payload->>'filter';
    first_row integer;
    rows jsonb;
begin
    perform customer_fields(payload,array['filter','offset']);
    if jsonb_typeof(payload->'offset') is distinct from 'number' or payload->>'offset' !~ '^[0-9]{1,7}$'
        then raise exception '400:목록 위치를 확인해 주세요.'; end if;
    first_row := (payload->>'offset')::integer;
    if choice in ('total','waiting','produce','ship','review','today','held','undated','over7','over24','over72','late') then
        select jsonb_agg(item) into rows from (
            select jsonb_build_object('id',orderid,'type','order','stage',stage,'day',day,'sequence',sequence,
                'createdAt',iso_ms(approvedat),'amount',amount) as item
            from ops_orders where choice=any(ops_filters(stage,today))
            order by approvedat asc nulls first,orderid limit 25 offset first_row
        ) t;
    elsif choice in ('pending','registration') then
        select jsonb_agg(item) into rows from (
            select jsonb_build_object('id',i.id,'type','inquiry','createdAt',iso_ms(i.createdat)) as item
            from inquiries i left join inquiry_replies r on r.inquiryid=i.id
            where (choice='pending' and i.status='pending') or (choice='registration' and r.notificationstatus='failed')
            order by i.createdat,i.id limit 25 offset first_row
        ) t;
    elsif choice in ('sms_queued','sms_accepted','sms_delivered','sms_expired','sms_failed','sms_unknown','sms_held') then
        select jsonb_agg(item) into rows from (
            select jsonb_build_object('id',id,'type','sms','kind',kind,'ref',ref,'state',state,'reason',reason,
                'attempts',attempts,'createdAt',created_at,'providerStatus',provider_status,
                'messageId',message_id,'checking',checking) as item
            from ops_messages where state=substr(choice,5) order by created_at desc,id limit 25 offset first_row
        ) t;
    else raise exception '400:목록 조건을 확인해 주세요.'; end if;
    return jsonb_build_object('items',coalesce(rows,'[]'::jsonb));
end $$;

alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_operations;
alter function public.request_before_operations(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_operations(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
    if p_route='/api/admin/operations' and p_method in ('GET','POST') then
        if not postcard.bridge_valid(p_bridge) then raise exception '403:접근할 수 없어요.'; end if;
        perform postcard.require_admin(p_session);
        if p_method='GET' then return postcard.ops_summary(); end if;
        return postcard.ops_list(p_payload);
    end if;
    return postcard.request_before_operations(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
exception when sqlstate 'P0001' then
    if sqlerrm ~ '^(400|401|403|404|409|429|503):' then
        return jsonb_build_object('__error',left(sqlerrm,3)::int,'message',substring(sqlerrm from 5));
    end if;
    raise;
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;

-- Independent monitor can only read a short list of fault codes. No SMS credentials,
-- customer data, message bodies, account figures or administrator rights.
create function public.postcard_sms_alerts(p_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
    if p_token is null or p_token !~ '^[a-f0-9]{64}$' or not exists(select from postcard.settings
        where key='sms_monitor_sha256' and value=postcard.customer_digest(p_token)) then
        raise exception using errcode='42501',message='Monitor authentication required';
    end if;
    return postcard.sms_system()->'alerts';
end $$;
revoke all on function public.postcard_sms_alerts(text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_alerts(text) to anon;
revoke all on function postcard.schedule_reminders(timestamptz),postcard.ops_filters(text,boolean),
    postcard.sms_system(),postcard.ops_summary(),postcard.ops_list(jsonb) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';

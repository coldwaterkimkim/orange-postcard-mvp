-- The event id never changes. Each explicitly approved retry has a new journal id.
alter table postcard.sms_outbox
    drop constraint sms_outbox_kind_check,
    add constraint sms_outbox_kind_check check (kind in ('otp','reply','paid','address','shipped','reminder24','reminder72')),
    drop constraint sms_outbox_state_check,
    add constraint sms_outbox_state_check check (state in ('queued','accepted','delivered','failed','unknown','expired','held')),
    add column attempts integer not null default 0,
    add column reason text,
    add column candidate_id text,
    add column reserved_at timestamptz;
create index sms_open on postcard.sms_outbox (state,kind,created_at)
    where state <> 'delivered';
create table postcard.sms_health(
    singleton boolean primary key default true check (singleton),
    heartbeat timestamptz, checked_at timestamptz, balance numeric, remaining integer,
    balance_at timestamptz, balance_failed_at timestamptz,
    expect_remaining boolean not null default false, remaining_at timestamptz, remaining_failed_at timestamptz,
    quota_total integer, quota_at timestamptz, quota_failed_at timestamptz,
    paused text[] not null default '{}'
);
insert into postcard.sms_health default values;
create table postcard.sms_attempts(
    event_id text not null, attempt integer not null, kind text not null,
    phone_hash text not null, order_ref text, reserved_at timestamptz not null,
    estimated numeric(8,1) not null, state text not null, provider_status text, message_id text,
    approved_at timestamptz,
    primary key(event_id,attempt)
);
create index sms_estimate_time on postcard.sms_attempts(reserved_at);
create index sms_estimate_order on postcard.sms_attempts(order_ref) where order_ref is not null;
alter table postcard.sms_health enable row level security;
alter table postcard.sms_attempts enable row level security;
revoke all on postcard.sms_health, postcard.sms_attempts from public,anon,authenticated,service_role;

-- Never replay a pre-cutover send after a worker loss or revive an old control link.
update postcard.sms_outbox set attempts=1, reserved_at=coalesce(reported_at,created_at)
    where state in ('accepted','unknown','failed','delivered') or lease is not null;
update postcard.sms_outbox set state='unknown', reason='receipt_timeout'
    where state='accepted' and next_attempt is null;
update postcard.sms_outbox set state='expired',reason='ineligible',body=null,next_attempt=null
    where state='queued' and lease is null and kind not in ('otp','reply') and not exists
      (select from postcard.orders o where o.orderid=ref and postcard.order_sms_allowed(o.orderid) and o.status='paid');

create function postcard.sms_text(k text, r text) returns text
language plpgsql set search_path = pg_catalog,postcard,pg_temp as $$
declare brand text := '[오렌지포스트카드] ';
begin
    if k='otp' then
        return (select brand||'인증번호는 '||code||'입니다. 3분 안에 입력해 주세요.' from lookup_challenges where id=r);
    elsif k='reply' then
        return brand||'남겨주신 문의에 답변이 등록되었습니다.'||chr(10)
            ||'답변 확인하기 https://orangepostcard.vercel.app/inquiries/?via=sms#'||r;
    end if;
    return order_sms_text(k,r);
end $$;

-- Keep the message shown in the queue identical to the outgoing payload.
-- Only unclaimed jobs may be updated. Existing delivered links stay valid.
create or replace function postcard.replace_owner_sms() returns trigger language plpgsql set search_path='' as $$
begin
    new.body := postcard.sms_text(new.kind,new.ref);
    return new;
end $$;
create trigger format_reply_sms before insert on postcard.sms_outbox for each row
    when (new.kind='reply' and new.body like '%/inquiries/#%')
    execute function postcard.replace_owner_sms();
update postcard.sms_outbox set body=postcard.sms_text(kind,ref)
    where kind='reply' and state='queued' and lease is null and body like '%/inquiries/#%';

create function postcard.sms_day(t timestamptz) returns timestamptz language sql immutable
set search_path='' as $$select date_trunc('day',t at time zone 'Asia/Seoul') at time zone 'Asia/Seoul'$$;
create function postcard.sms_journal(q postcard.sms_outbox) returns text language sql immutable
set search_path='' as $$select case when q.attempts<=1 then q.id else
    encode(extensions.digest(q.id||'/'||q.attempts,'sha256'),'hex') end$$;

-- A reason that can change is a hold. Expired, superseded or ineligible jobs are terminal.
create function postcard.sms_stop(q postcard.sms_outbox, stamp timestamptz) returns text
language plpgsql set search_path = pg_catalog,postcard,pg_temp as $$
declare
    ms bigint := floor(extract(epoch from stamp)*1000);
    age_ms bigint;
    registered boolean;
    shipped boolean;
    stops text[];
begin
    if q.kind='otp' then
        if not exists (select from lookup_challenges where id=q.ref and senderphone=q.phone
            and remaining>0 and issuedat>ms-180000) then return 'expired'; end if;
    elsif q.kind='reply' then
        if not exists (select from inquiries i join inquiry_replies r on r.inquiryid=i.id
            where i.id=q.ref and i.replysmsenabled and i.senderphone=q.phone) then return 'ineligible'; end if;
    else
        select ms-p.approvedat, a.orderid is not null, a.shippedat is not null
           into age_ms,registered,shipped
           from orders o join order_approvals p using(orderid) left join addresses a using(orderid)
           where o.orderid=q.ref and o.status='paid' and postcard.order_sms_allowed(o.orderid)
             and o.senderphone=q.phone and p.approvedat>0 and p.approvedat<=ms;
        if not found or (q.kind='address' and not registered) or (q.kind='shipped' and not shipped)
            then return 'ineligible'; end if;
        if q.kind in ('reminder24','reminder72') then
            if registered or age_ms>=604800000 or age_ms<86400000
                or (q.kind='reminder24')<>(age_ms<259200000) then return 'superseded'; end if;
            if extract(hour from stamp at time zone 'Asia/Seoul') not between 10 and 17 then return 'quiet'; end if;
            if q.kind='reminder72' and exists(select from sms_outbox earlier where earlier.kind='reminder24'
                and earlier.ref=q.ref and (earlier.reserved_at>stamp-interval '24 hours'
                or earlier.state='unknown' or (earlier.state='queued' and earlier.lease is not null)))
            then return 'spacing'; end if;
        end if;
        if order_blocked(q.ref) is not false then return 'blocked'; end if;
    end if;
    select paused into stops from sms_health;
    if 'all'=any(stops) or q.kind=any(stops) or not exists
       (select from settings where key='sms_enabled' and value='1') then return 'paused'; end if;
    return null;
end $$;

create function postcard.sms_hold(q postcard.sms_outbox, why text) returns void
language sql set search_path='' as $$
    update postcard.sms_outbox set state=case when why in ('expired','ineligible','superseded') then 'expired' else 'held' end,
        reason=why,body=null, lease=null,lease_until=null,
        next_attempt=case when why not in ('expired','ineligible','superseded') then now()+interval '1 minute' end
        where id=q.id
$$;

-- Reuse the unique event only after a correction and with a complete history
-- proving no send was authorized. Legacy, uncertain and delivered events stay put.
create function postcard.restore_unsent_address_sms() returns trigger
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
begin
    update sms_outbox q set state='queued',reason=null,body=sms_text('address',new.orderid),
        next_attempt=now(),reserved_at=null
    where q.kind='address' and q.ref=new.orderid and q.state='expired' and q.reason='ineligible'
      and q.lease is null and q.lease_until is null and q.reported_at is null
      and q.message_id is null and q.provider_status is null and q.candidate_id is null
      and exists(select from address_events where orderid=new.orderid and kind='reissue')
      and q.attempts=(select count(*) from sms_attempts a where a.event_id=q.id
                      and a.state='cancelled' and a.approved_at is null)
      and exists(select from settings where key='sms_enabled' and value='1')
      and coalesce(sms_stop(q,clock_timestamp()),'ok') in ('ok','paused');
    return new;
end $$;
revoke all on function postcard.restore_unsent_address_sms() from public,anon,authenticated,service_role;
create trigger restore_unsent_address_sms after insert on postcard.addresses
    for each row execute function postcard.restore_unsent_address_sms();

-- Upper bounds include uncertain and failed attempts, not only successful receipts.
-- Cost units are won including VAT. Serialize reservations across all worker processes.
create function postcard.sms_budget(q postcard.sms_outbox, stamp timestamptz, cost numeric) returns text
language plpgsql set search_path = pg_catalog,postcard,pg_temp as $$
declare
    h sms_health; today numeric; per_phone numeric; per_kind integer;
    recent numeric; used integer; daily_count integer;
    midnight timestamptz := sms_day(stamp);
begin
    select * into h from sms_health;
    select coalesce(sum(estimated) filter(where reserved_at>=midnight),0),
        coalesce(sum(estimated) filter(where reserved_at>=midnight and phone_hash=customer_digest(q.phone)),0),
        count(*) filter(where kind=q.kind and reserved_at>stamp-interval '1 minute'),
        coalesce(sum(estimated) filter(where state='reserved' or coalesce(approved_at,reserved_at)>=h.balance_at),0),
        count(*) filter(where state='reserved' or coalesce(approved_at,reserved_at)>=h.remaining_at),
        count(*) filter(where reserved_at>=midnight)
    into today,per_phone,per_kind,recent,used,daily_count from sms_attempts
    where state<>'cancelled' and reserved_at>=least(midnight,h.balance_at,h.remaining_at,stamp)-interval '1 minute'
      and not (event_id=q.id and attempt=q.attempts and state='reserved');
    if q.kind not in ('otp','reply') and
        (select coalesce(sum(estimated),0) from sms_attempts where order_ref=q.ref
            and not (event_id=q.id and attempt=q.attempts and state='reserved'))+cost>396 then return 'order_cost'; end if;
    if per_phone+cost>990 then return 'phone_cost'; end if;
    if today+cost>15000 then return 'daily_cost'; end if;
    if per_kind>=30 then return 'burst'; end if;
    -- A failed or stale reading never clears a known shortage.
    if h.balance<recent+cost then return 'balance'; end if;
    if h.remaining<=used or h.quota_total<=daily_count then return 'quota'; end if;
    return null;
end $$;

create function public.postcard_sms_account(p_token text, p_balance numeric, p_remaining integer,
        p_quota_total integer default null, p_expect_remaining boolean default true)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
    perform postcard.require_sms_worker(p_token);
    if p_balance<0 or p_balance>1e10 or p_remaining<0 or p_quota_total<0 then
        raise exception 'Invalid account snapshot';
    end if;
    update postcard.sms_health set
        balance=coalesce(p_balance,balance),
        balance_at=case when p_balance is not null then now() else balance_at end,
        balance_failed_at=case when p_balance is null then now() end,
        expect_remaining=coalesce(p_expect_remaining,true),
        remaining=coalesce(p_remaining,remaining),
        remaining_at=case when p_remaining is not null then now() else remaining_at end,
        remaining_failed_at=case when p_remaining is null and p_expect_remaining then now() end,
        quota_total=coalesce(p_quota_total,quota_total),
        quota_at=case when p_quota_total is not null then now() else quota_at end,
        quota_failed_at=case when p_quota_total is null then now() end,
        checked_at=case when p_balance is not null and (p_remaining is not null or p_quota_total is not null)
                        then now() else checked_at end;
    return '{"ok":true}'::jsonb;
end $$;
revoke all on function public.postcard_sms_account(text,numeric,integer,integer,boolean) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_account(text,numeric,integer,integer,boolean) to anon;

create or replace function public.postcard_sms_pull(p_token text, p_probe boolean default false)
returns jsonb language plpgsql security definer set search_path = pg_catalog,postcard,pg_temp as $$
declare
    enabled boolean;
    job sms_outbox;
    claim uuid := gen_random_uuid();
    action text;
    why text;
    cost numeric;
    content text;
begin
    perform require_sms_worker(p_token);
    enabled := exists(select from settings where key='sms_enabled' and value='1');
    if p_probe then return jsonb_build_object('ok',true,'enabled',enabled); end if;
    perform pg_advisory_xact_lock(480117,1);
    update sms_health set heartbeat=now() where heartbeat is null or heartbeat<now()-interval '5 seconds';
    if not enabled then return null; end if;
    for job in select q.* from sms_outbox q where q.next_attempt<=now() and
        (q.lease_until is null or q.lease_until<=now())
        order by (q.kind='otp' and q.state in ('queued','held')) desc, q.next_attempt, q.created_at, q.id
        limit 50 for update skip locked
    loop
        if job.state='accepted' then action := 'receipt';
        elsif job.state='unknown' then action := 'match';
        elsif job.lease is not null and not exists (
            select from sms_attempts a where a.event_id=job.id and a.attempt=job.attempts
              and a.state='reserved' and a.approved_at is null
        ) then action := 'recover';
        else
            if job.lease is not null then
                update sms_attempts set state='cancelled',estimated=0
                    where event_id=job.id and attempt=job.attempts;
            end if;
            why := sms_stop(job,clock_timestamp());
            cost := case when job.kind='otp' then 19.8 else 49.5 end;
            if why is null then why := sms_budget(job,now(),cost); end if;
            if why is null then
                content := sms_text(job.kind,job.ref);
                if content is null then why := 'link'; end if;
            end if;
            if why is not null then
                perform sms_hold(job,why);
                continue;
            end if;
            job.attempts := job.attempts+1;
            action := case when job.attempts=1 then 'prepare' else 'retry' end;
            insert into sms_attempts(event_id,attempt,kind,phone_hash,order_ref,reserved_at,estimated,state)
              values(job.id,job.attempts,job.kind,customer_digest(job.phone),
                     case when job.kind not in ('otp','reply') then job.ref end,now(),cost,'reserved');
            update sms_outbox set state='queued',reason=null,body=content,attempts=job.attempts,reserved_at=now()
                where id=job.id;
            if not found then raise exception 'Dispatch guard rejected job'; end if;
        end if;
        update sms_outbox set lease=claim,lease_until=now()+interval '60 seconds' where id=job.id;
        return jsonb_build_object('id',job.id,'lease',claim,'action',action,'journalId',sms_journal(job)) ||
            case when action in ('prepare','retry') then jsonb_build_object('to',job.phone,'text',content)
                 when action in ('receipt','match') then jsonb_build_object('messageId',coalesce(job.candidate_id,job.message_id))
                 else '{}'::jsonb end;
    end loop;
    return null;
end $$;

create function public.postcard_sms_confirm(p_token text,p_id text,p_lease uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,postcard,pg_temp as $$
declare job sms_outbox; why text;
begin
    perform require_sms_worker(p_token);
    select * into job from sms_outbox where id=p_id and lease=p_lease and state='queued'
        and lease_until>clock_timestamp() for update;
    if not found or not exists(select from sms_attempts where event_id=job.id and attempt=job.attempts
        and state='reserved' and approved_at is null) then return '{"send":false}'::jsonb; end if;
    why := sms_stop(job,clock_timestamp());
    -- Account limits can change after pull. Exclude this reservation when checking it again.
    if why is null then
        why := sms_budget(job,now(),case when job.kind='otp' then 19.8 else 49.5 end);
    end if;
    if why is null and job.body is distinct from sms_text(job.kind,job.ref) then why := 'changed'; end if;
    if why is not null then
        update sms_attempts set state='cancelled',estimated=0 where event_id=job.id and attempt=job.attempts;
        perform sms_hold(job,why);
        return '{"send":false}'::jsonb;
    end if;
    update sms_attempts set approved_at=clock_timestamp(),state='approved'
        where event_id=job.id and attempt=job.attempts;
    return '{"send":true}'::jsonb;
end $$;
revoke all on function public.postcard_sms_confirm(text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_confirm(text,text,uuid) to anon;

create or replace function public.postcard_sms_ack(p_token text, p_id text, p_lease uuid,
        p_state text, p_message_id text default null, p_status_code text default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog,postcard,pg_temp as $$
declare job sms_outbox; recheck timestamptz; why text;
begin
    perform require_sms_worker(p_token);
    select * into job from sms_outbox where id=p_id and lease=p_lease for update;
    if not found then return '{"ok":false}'::jsonb; end if;
    if job.lease_until is null then return '{"ok":true}'::jsonb; end if;
    if job.state='queued' and exists(select from sms_attempts where event_id=job.id
        and attempt=job.attempts and approved_at is null) then return '{"ok":false}'::jsonb; end if;
    if p_state is null or p_state not in ('accepted','unknown','failed','delivered') or
       (p_message_id is not null and p_message_id !~ '^M[A-Za-z0-9_-]{8,95}$') or
       (p_status_code is not null and p_status_code !~ '^[0-9]{4}$') or
       (job.state='queued' and p_state='delivered') or
       (job.state='accepted' and (p_state='unknown' or p_message_id is distinct from job.message_id)) or
       (job.state='unknown' and p_state<>'unknown' and p_message_id is distinct from job.candidate_id) or
       (p_state in ('accepted','delivered') and p_message_id is null) or
       (p_state='delivered' and p_status_code is distinct from '4000') or
       (p_state='failed' and p_status_code in ('2000','3000','4000')) then
        raise exception using errcode='22023',message='Invalid delivery update';
    end if;
    if p_state='accepted' then
        recheck := case
            when job.state='queued' then now()+interval '8 seconds'
            when job.reserved_at>now()-interval '5 minutes' then now()+interval '20 seconds'
            when job.reserved_at>now()-interval '2 days' then now()+interval '15 minutes'
        end;
        if recheck is null then p_state := 'unknown'; why := 'receipt_timeout'; end if;
    elsif p_state='unknown' then why := case when job.state='unknown' then 'unmatched' else 'uncertain' end;
    elsif p_state='failed' then why := 'rejected'; end if;
    update sms_outbox set state=p_state,reason=why,body=null,lease_until=null,candidate_id=null,
        message_id=coalesce(p_message_id,message_id),provider_status=coalesce(p_status_code,provider_status),
        reported_at=now(),next_attempt=recheck where id=p_id;
    update sms_attempts set state=p_state,provider_status=coalesce(p_status_code,provider_status),
        message_id=coalesce(p_message_id,message_id) where event_id=p_id and attempt=job.attempts;
    return '{"ok":true}'::jsonb;
end $$;

create function postcard.manage_sms(payload jsonb) returns jsonb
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
        if category is null or category not in ('all','paid','address','shipped','otp','reply','reminder24','reminder72')
            then raise exception '400:문자 유형을 확인해 주세요.'; end if;
        update sms_health set paused=case when operation='pause' then array_append(array_remove(paused,category),category)
            else array_remove(paused,category) end;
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

-- Registration failure is distinct from carrier failure. A failed enqueue rolls back
-- only the inner block. Never roll back an answer or re-enqueue a registered event.
create or replace function postcard.record_reply_notification(item postcard.inquiries,retry_failed boolean) returns void
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare current_status text;
begin
    if not item.replysmsenabled then return; end if;
    select notificationstatus into current_status from inquiry_replies where inquiryid=item.id;
    if not found or current_status='sent' or (current_status='failed' and not retry_failed) then return; end if;
    begin
        insert into inquiry_answer_messages(inquiryid,phone,fromphone,createdat)
            values (item.id,item.senderphone,(select value from settings where key='sms_from'),now_ms())
            on conflict (inquiryid) do nothing;
        if not exists(select from sms_outbox where kind='reply' and ref=item.id and phone=item.senderphone) then
            raise exception 'No durable SMS event';
        end if;
        update inquiry_replies set notificationstatus='sent' where inquiryid=item.id;
    exception when others then
        update inquiry_replies set notificationstatus='failed' where inquiryid=item.id;
    end;
end $$;

create function postcard.reply_sms_status(item jsonb) returns jsonb
language sql stable set search_path=pg_catalog,postcard,pg_temp as $$
    select case when item->>'notificationStatus'='sent' then item || coalesce((
        select jsonb_build_object('deliveryStatus',q.state,'smsId',q.id,'smsAttempts',q.attempts)
        from sms_outbox q where q.kind='reply' and q.ref=item->>'id'
    ),'{"deliveryStatus":"missing"}'::jsonb) else item end
$$;

alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to postcard_before_sms;
alter function public.postcard_before_sms(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.postcard_before_sms(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
    if p_method='POST' and p_route='/api/admin/sms' then
        if not postcard.bridge_valid(p_bridge)
           then raise exception '403:접근할 수 없어요.'; end if;
        perform postcard.require_admin(p_session);
        return postcard.manage_sms(p_payload);
    end if;
    result := postcard.postcard_before_sms(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
    if result ? '__error' then return result; end if;
    if p_route='/api/lookup/start' and result ? 'challengeId' and
        (not exists(select from postcard.sms_health where heartbeat>now()-interval '2 minutes'
            and not (paused && array['otp','all'])) or not exists (
                select from postcard.settings where key='sms_enabled' and value='1')) then
        result := result||'{"smsDelayed":true}'::jsonb;
    elsif p_route='/api/admin/inquiries' and result ? 'inquiries' then
        result := jsonb_set(result,'{inquiries}',coalesce((select jsonb_agg(postcard.reply_sms_status(item) order by n)
            from jsonb_array_elements(result->'inquiries') with ordinality as rows(item,n)),'[]'::jsonb));
    elsif p_route like '/api/admin/inquiries/%' and result ? 'inquiry' then
        result := jsonb_set(result,'{inquiry}',postcard.reply_sms_status(result->'inquiry'));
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
revoke all on function postcard.sms_text(text,text),postcard.sms_day(timestamptz),
    postcard.sms_journal(postcard.sms_outbox),postcard.sms_stop(postcard.sms_outbox,timestamptz),
    postcard.sms_hold(postcard.sms_outbox,text),postcard.sms_budget(postcard.sms_outbox,timestamptz,numeric),
    postcard.manage_sms(jsonb),postcard.reply_sms_status(jsonb) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';

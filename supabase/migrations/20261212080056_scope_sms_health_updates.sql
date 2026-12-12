-- PostgREST enforces safe updates even on tables constrained to a single row.
-- Keep the existing RPC signatures, grants and worker authentication intact.
create or replace function public.postcard_sms_account(p_token text, p_balance numeric, p_remaining integer,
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
                        then now() else checked_at end
    where singleton;
    return '{"ok":true}'::jsonb;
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
        if category is null or category not in ('all','paid','address','shipped','otp','reply','reminder24','reminder72')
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

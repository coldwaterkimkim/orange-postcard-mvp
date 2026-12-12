-- Preserve one scheduler for both workers. Only an explicit protocol setting
-- changes eligibility. Skipped work keeps its original lease, next attempt,
-- journal key and reservation so switching back requires no data repair.
create function postcard.sms_pull_current(p_probe boolean,p_legacy boolean) returns jsonb
language plpgsql set search_path=pg_catalog,postcard,pg_temp as $$
declare
    enabled boolean;
    job sms_outbox;
    claim uuid := gen_random_uuid();
    action text;
    why text;
    cost numeric;
    content text;
begin
    enabled := exists(select from settings where key='sms_enabled' and value='1');
    if p_probe then return jsonb_build_object('ok',true,'enabled',enabled); end if;
    perform pg_advisory_xact_lock(480117,1);
    update sms_health set heartbeat=now() where heartbeat is null or heartbeat<now()-interval '5 seconds';
    if not enabled then return null; end if;
    for job in select q.* from sms_outbox q where q.next_attempt<=now() and
        (q.lease_until is null or q.lease_until<=now())
        -- Filter before LIMIT, locks and reservation. A legacy worker cannot
        -- reconcile a journal, match a dispatch tag or use a retry journal ID.
        and (not p_legacy or (q.state='accepted' and q.message_id is not null) or (
            q.state in ('queued','held') and q.attempts=0 and q.lease is null and q.lease_until is null
            and q.reserved_at is null and q.reported_at is null and q.provider_status is null
            and q.message_id is null and q.candidate_id is null
            and not exists(select from sms_attempts a where a.event_id=q.id)
        ))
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

revoke all on function postcard.sms_pull_current(boolean,boolean) from public,anon,authenticated,service_role;

create or replace function public.postcard_sms_pull(p_token text,p_probe boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    legacy boolean;
    job jsonb;
begin
    perform postcard.require_sms_worker(p_token);
    -- Do not let a mode change split a claim from its authorization.
    select value='legacy' into legacy from postcard.settings where key='sms_worker_protocol' for share;
    legacy := coalesce(legacy,false);
    job := postcard.sms_pull_current(p_probe,legacy);
    if not legacy or p_probe or job is null then return job; end if;
    if job->>'action'='receipt' then return job-'journalId'; end if;
    if job->>'action' is distinct from 'prepare' or job->>'journalId' is distinct from job->>'id' then
        raise exception 'Unsafe legacy SMS claim';
    end if;
    -- 3b7ef2e sends immediately. Commit the one-time authorization before
    -- disclosing the payload. Losing this RPC response must never permit replay.
    if public.postcard_sms_confirm(p_token,job->>'id',(job->>'lease')::uuid)->>'send'='true' then
        return (job-'journalId') || '{"action":"send"}'::jsonb;
    end if;
    return null;
end $$;
revoke all on function public.postcard_sms_pull(text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_pull(text,boolean) to anon;
notify pgrst,'reload schema';

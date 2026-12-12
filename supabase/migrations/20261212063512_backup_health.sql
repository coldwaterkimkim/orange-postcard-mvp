-- Install after operational_status. No default token, database writer, SMS access or new table.
-- Refuse accidental reuse of an existing application credential.
create function postcard.backup_health_enabled() returns boolean
language sql stable set search_path='' as $$
    select exists (
        select from postcard.settings s
        where s.key='backup_health_sha256' and s.value ~ '^[0-9a-f]{64}$'
          and not exists (select from postcard.settings other
              where other.key<>s.key and other.key like '%_sha256' and other.value=s.value)
    )
$$;

-- One pending timestamp, then the same start with either a completed or a failed timestamp.
-- The previous successful completion remains available during a new or failed attempt.
create function public.postcard_backup_health(p_token text, p_times jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
    started bigint;
    finished bigint;
    prior_start bigint;
    prior_end bigint;
    end_key text;
begin
    if p_token is null or p_token !~ '^[a-f0-9]{64}$' then
        raise exception using errcode='42501',message='Backup reporter authentication required';
    end if;
    -- Serialize reporters without locking customer orders, backups, or the SMS worker.
    perform 1 from postcard.settings where key='backup_health_sha256'
        and value=postcard.customer_digest(p_token) for update;
    if not found or not postcard.backup_health_enabled() then
        raise exception using errcode='42501',message='Backup reporter authentication required';
    end if;
    if jsonb_typeof(p_times) is distinct from 'object' then
        raise exception using errcode='22023',message='Invalid backup timestamps';
    end if;
    if not p_times ? 'backup_attempted_ms'
       or p_times ?& array['backup_completed_ms','backup_failed_ms']
       or exists (select from jsonb_each(p_times) as t(k,v)
            where k not in ('backup_attempted_ms','backup_completed_ms','backup_failed_ms')
                or jsonb_typeof(v)<>'number' or v::text !~ '^[1-9][0-9]{12}$') then
        raise exception using errcode='22023',message='Invalid backup timestamps';
    end if;
    started := (p_times->>'backup_attempted_ms')::bigint;
    end_key := case when p_times ? 'backup_completed_ms' then 'backup_completed_ms'
                    when p_times ? 'backup_failed_ms' then 'backup_failed_ms' end;
    finished := (p_times->>end_key)::bigint;
    if finished<started or coalesce(finished,started)>postcard.now_ms()+60000 then
        raise exception using errcode='22023',message='Invalid backup timestamps';
    end if;
    select max(value::bigint) filter(where key='backup_attempted_ms'),
           max(value::bigint) filter(where key<>'backup_attempted_ms')
        into prior_start,prior_end from postcard.settings
        where key in ('backup_attempted_ms','backup_completed_ms','backup_failed_ms')
          and value ~ '^[1-9][0-9]{12}$';
    -- A delayed update cannot replace a newer attempt or change a terminal result.
    if started<prior_start or started<=prior_end then
        return jsonb_build_object('ok',coalesce(started=prior_start and finished=prior_end
            and exists(select from postcard.settings where key=end_key and value=finished::text),false));
    end if;
    insert into postcard.settings(key,value) values ('backup_attempted_ms',started::text)
        on conflict(key) do update set value=excluded.value;
    if end_key is not null then
        insert into postcard.settings(key,value) values (end_key,finished::text)
            on conflict(key) do update set value=excluded.value;
    end if;
    return jsonb_build_object('ok',true);
end $$;
revoke all on function public.postcard_backup_health(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.postcard_backup_health(text,jsonb) to anon;

create function postcard.backup_health(at_ms bigint) returns jsonb
language sql stable set search_path='' as $$
    with times as (
        select max(value::bigint) filter(where key='backup_attempted_ms') as started,
               max(value::bigint) filter(where key='backup_completed_ms') as completed,
               max(value::bigint) filter(where key='backup_failed_ms') as failed
        from postcard.settings where key in ('backup_attempted_ms','backup_completed_ms','backup_failed_ms')
            and value ~ '^[1-9][0-9]{12}$'
    ), checks as (
        select *,completed<at_ms-93600000 as stale,
            case when not postcard.backup_health_enabled() then 'off'
                 when started is null or greatest(started,completed,failed)>at_ms+60000 then 'unknown'
                 when failed>=started and failed>=coalesce(completed,0) then 'failed'
                 when completed is null or started>completed then 'unknown'
                 when completed<at_ms-93600000 then 'stale'
                 else 'ok' end as status
        from times
    )
    select jsonb_build_object(
        'backupStatus',status,'backupAt',postcard.iso_ms(completed),
        'backupAttemptedAt',postcard.iso_ms(started),'backupFailedAt',postcard.iso_ms(failed),
        'alerts',array_remove(array[
            case when status='failed' then 'backup_failed' end,
            case when status='unknown' then 'backup_unknown' end,
            case when status<>'off' and stale then 'backup_stale' end
        ],null))
    from checks
$$;

-- Extend only the authenticated admin summary. sms_system() and the independent
-- SMS monitor keep their original fault vocabulary and permissions.
alter function postcard.ops_summary() rename to ops_summary_before_backup;
create function postcard.ops_summary() returns jsonb
language sql stable set search_path='' as $$
    with data as materialized (
        select postcard.ops_summary_before_backup() as summary,
               postcard.backup_health(floor(extract(epoch from statement_timestamp())*1000)::bigint) as health
    )
    select jsonb_set(summary,'{system}',(summary->'system') || health ||
        jsonb_build_object('alerts',(summary#>'{system,alerts}') || (health->'alerts'))) from data
$$;
revoke all on function postcard.backup_health_enabled(),postcard.backup_health(bigint),
    postcard.ops_summary_before_backup(),postcard.ops_summary() from public,anon,authenticated,service_role;
notify pgrst,'reload schema';

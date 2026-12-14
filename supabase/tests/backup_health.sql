-- Synthetic, disposable PostgreSQL only. No actual network requests or worker.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings(key,value) values
    ('worker_sha256',postcard.customer_digest(repeat('a',64))),
    ('sms_monitor_sha256',postcard.customer_digest(repeat('b',64))),
    ('admin_sha256',postcard.customer_digest(repeat('c',64))),
    ('bridge_sha256',postcard.customer_digest(repeat('d',64)));
insert into postcard.admin_sessions(digest,expiresat)
    values (postcard.customer_digest(repeat('e',64)),postcard.now_ms()+60000);
do $$
begin
    assert postcard.ops_summary()#>>'{system,backupStatus}'='off';
    begin
        perform public.postcard_backup_health(repeat('f',64),'{}');
        raise exception 'Reporting was enabled without a token';
    exception when insufficient_privilege then null; end;
    insert into postcard.settings values ('backup_health_sha256',postcard.customer_digest(repeat('a',64)));
    assert not postcard.backup_health_enabled(), 'SMS credential reuse allowed';
    update postcard.settings set value=postcard.customer_digest(repeat('f',64)) where key='backup_health_sha256';
    assert not has_function_privilege('anon','postcard.ops_summary()','execute');
    assert not has_function_privilege('authenticated','public.postcard_backup_health(text,jsonb)','execute');
    assert not has_function_privilege('service_role','public.postcard_backup_health(text,jsonb)','execute');
end $$;

set local role anon;
do $$
declare
    tok text := repeat('f',64);
    ts bigint := floor(extract(epoch from statement_timestamp())*1000)-60000;
    started jsonb := jsonb_build_object('backup_attempted_ms',ts);
    completed jsonb := started || jsonb_build_object('backup_completed_ms',ts+1000);
    body jsonb;
    bad text;
    result jsonb;
begin
    foreach bad in array array[null,'',repeat('a',64),repeat('b',64),repeat('c',64),repeat('d',64)] loop
        begin
            perform public.postcard_backup_health(bad,started);
            raise exception 'Wrong credential accepted';
        exception when insufficient_privilege then null; end;
    end loop;
    begin
        perform public.postcard_sms_pull(tok,true);
        raise exception 'Backup reporter has SMS access';
    exception when insufficient_privilege then null; end;
    begin
        perform 1 from postcard.settings;
        raise exception 'Direct settings access';
    exception when insufficient_privilege then null; end;
    foreach body in array array[
        null,'{}'::jsonb,'[]'::jsonb,'{"backup_attempted_ms":"1700000000000"}'::jsonb,
        '{"backup_attempted_ms":1700000000000.5}'::jsonb, '{"backup_attempted_ms":true}'::jsonb,
        '{"backup_attempted_ms":9223372036854775809}'::jsonb,'{"backup_attempted_ms":1700000000}'::jsonb,
        started || '{"sms_enabled":1}'::jsonb,started || '{"archive":"private"}'::jsonb,
        started || jsonb_build_object('backup_completed_ms',ts-1),
        completed || jsonb_build_object('backup_failed_ms',ts+1),
        started || jsonb_build_object('backup_failed_ms',ts+1000000)
    ] loop
        begin
            perform public.postcard_backup_health(tok,body);
            raise exception 'Invalid timestamp accepted';
        exception when invalid_parameter_value then null; end;
    end loop;
    result := public.postcard_request(repeat('d',64),'GET','/api/admin/operations','{}',null,repeat('e',64),'local');
    assert result#>>'{system,backupStatus}'='unknown' and (result#>'{system,alerts}') ? 'backup_unknown';
    assert public.postcard_request(repeat('d',64),'GET','/api/admin/operations','{}',null,tok,'local')->>'__error'='401';
    assert public.postcard_backup_health(tok,started)='{"ok":true}'::jsonb;
    assert public.postcard_backup_health(tok,completed)='{"ok":true}'::jsonb;
    assert public.postcard_backup_health(tok,completed)='{"ok":true}'::jsonb, 'Duplicate completion not idempotent';
    assert public.postcard_backup_health(tok,started||jsonb_build_object('backup_failed_ms',ts+2000))='{"ok":false}'::jsonb;
    assert public.postcard_backup_health(tok,jsonb_build_object('backup_attempted_ms',ts+3000))='{"ok":true}'::jsonb;
    result := public.postcard_request(repeat('d',64),'GET','/api/admin/operations','{}',null,repeat('e',64),'local');
    assert result#>>'{system,backupStatus}'='unknown' and result#>>'{system,backupAt}' is not null;
    assert public.postcard_backup_health(tok,jsonb_build_object('backup_attempted_ms',ts+3000,'backup_failed_ms',ts+4000))='{"ok":true}'::jsonb;
    assert public.postcard_backup_health(tok,completed)='{"ok":false}'::jsonb, 'Late success overwrote failure';
    result := public.postcard_request(repeat('d',64),'GET','/api/admin/operations','{}',null,repeat('e',64),'local');
    assert result#>>'{system,backupStatus}'='failed' and (result#>'{system,alerts}') ? 'backup_failed';
    assert result#>>'{system,backupFailedAt}' is not null and result#>>'{system,backupAt}' is not null;
    assert not (public.postcard_sms_alerts(repeat('b',64)) ? 'backup_failed'), 'Backup code leaked into SMS monitor';
    assert public.postcard_backup_health(tok,jsonb_build_object('backup_attempted_ms',ts+5000,'backup_completed_ms',ts+6000))='{"ok":true}'::jsonb;
end $$;
reset role;
do $$
declare
    completed bigint := (select value::bigint from postcard.settings where key='backup_completed_ms');
    result jsonb := postcard.ops_summary();
begin
    assert result#>>'{system,backupStatus}'='ok';
    assert result#>'{system,alerts}'=postcard.sms_system()->'alerts';
    assert result->'counts'=((postcard.ops_summary_before_backup()->'counts')
        || '{"payment_review":0,"ship_late":0}'::jsonb), 'Unexpected change in operations counts';
    assert postcard.backup_health(completed+93600000)->>'backupStatus'='ok';
    assert postcard.backup_health(completed+93600001)->>'backupStatus'='stale';
    assert (postcard.backup_health(completed+93600001)->'alerts') ? 'backup_stale';
    assert not exists (select from postcard.settings where key='sms_enabled');
    assert not exists (select from postcard.sms_outbox);
end $$;
rollback;

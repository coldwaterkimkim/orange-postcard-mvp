-- The caller passes a single receipt number. Never persist provider XML, names,
-- offices, the request URI or provider errors. Unknown formats fail closed.
create function postcard.read_postal(payload text, expected text, dispatched bigint,
    out outcome text, out at_ms bigint)
language plpgsql stable set search_path='' as $$
declare
    doc xml;
    state text;
    event record;
    stamp bigint;
    last_event bigint;
    arrival bigint;
    accepted boolean := false;
begin
    outcome := 'unavailable';
    if payload is null or expected is null or dispatched is null or octet_length(payload)>131072
       or payload ~* '<!(DOCTYPE|ENTITY)' or expected !~ '^[0-9]{13}$' then return; end if;
    doc := xmlparse(document payload);
    if cardinality(xpath('//rgist',doc))<>1
       or (xpath('//rgist/text()',doc))[1]::text is distinct from expected
       or cardinality(xpath('//dlvySttus',doc))>1
       or cardinality(xpath('//error|//errorMessage|//errMsg',doc))>0 then return; end if;
    state := btrim((xpath('//dlvySttus/text()',doc))[1]::text);
    if state ~ '반송|분실|반환' then outcome:='problem'; return; end if;
    for event in select * from xmltable('//*[processSttus]' passing doc columns
        action text path 'processSttus', d text path 'dlvyDate', t text path 'dlvyTime', details text path 'detailDc')
    loop
        if concat(event.action,event.details) ~ '반송|분실|반환' then outcome:='problem';return;end if;
        if event.d is null or event.t is null or event.d !~ '^[0-9]{4}[.-]?[0-9]{2}[.-]?[0-9]{2}$'
           or event.t !~ '^([01][0-9]|2[0-3]):?[0-5][0-9]$' then return; end if;
        stamp := (extract(epoch from ((translate(event.d,'.-','')::date + event.t::time)
                   at time zone 'Asia/Seoul'))*1000)::bigint;
        if stamp>postcard.now_ms() or stamp<dispatched-86400000 then outcome:='problem'; return; end if;
        if btrim(event.action)='접수' then accepted:=true; end if;
        if btrim(event.action)='배달완료' then arrival:=stamp; end if;
        last_event := greatest(last_event,stamp);
    end loop;
    if not accepted then return; end if;
    if state='배달완료' and arrival=last_event and arrival>=dispatched then
        outcome:='delivered';
        at_ms:=arrival;
    elsif arrival is null and coalesce(state,'') in ('','미배달','접수','배송중','배달중','배달준비','배달전') then
        outcome:='pending';
    end if;
exception when others then
    outcome:='unavailable'; at_ms:=null;
end $$;

-- The scheduler stays inert until an operator has verified actual responses,
-- installed http in extensions and provisioned a decoded key in Supabase Vault.
create function postcard.fetch_postal(number_text text) returns text
language plpgsql set search_path='' as $$
declare
    api_key text;
    result record;
begin
    if number_text !~ '^[0-9]{13}$' then return null; end if;
    select decrypted_secret into strict api_key from vault.decrypted_secrets where name='postcard_epost_key';
    if nullif(api_key,'') is null then return null; end if;
    perform set_config('http.curlopt_connecttimeout_ms','2000',true);
    perform set_config('http.curlopt_timeout_ms','4500',true);
    select status,content into result from extensions.http_get(
        'https://openapi.epost.go.kr/trace/retrieveLongitudinalService/retrieveLongitudinalService/getLongitudinalDomesticList?ServiceKey='
        || extensions.urlencode(api_key) || '&rgist=' || number_text);
    if result.status=200 then return result.content; end if;
    return null;
exception when others then return null;
end $$;

create function postcard.poll_postal() returns integer
language plpgsql set search_path='' as $$
declare
    item record;
    result record;
    processed integer:=0;
begin
    if not exists(select from postcard.settings where key='postal_poll_enabled' and value='1')
        or not pg_try_advisory_xact_lock(hashtextextended('postcard.poll_postal',0)) then return 0; end if;
    -- Small bounded batches keep the cron transaction below one minute.
    for item in select * from postcard.postal_due() limit 6 loop
        select * into result from postcard.read_postal(postcard.fetch_postal(item.trackingnumber),
            item.trackingnumber,item.shippedat);
        perform postcard.postal_result(item.orderid,item.trackingnumber,result.outcome,result.at_ms);
        processed:=processed+1;
    end loop;
    return processed;
end $$;
revoke all on function postcard.read_postal(text,text,bigint),postcard.fetch_postal(text),postcard.poll_postal()
    from public,anon,authenticated,service_role;
select cron.schedule('orangepostcard-postal','* * * * *','select postcard.poll_postal()');

alter function public.postcard_sms_monitor(text) rename to monitor_before_postal;
alter function public.monitor_before_postal(text) set schema postcard;
revoke all on function postcard.monitor_before_postal(text) from public,anon,authenticated,service_role;
create function public.postcard_sms_monitor(p_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare snapshot jsonb; faults text[];
begin
    snapshot:=postcard.monitor_before_postal(p_token);
    faults:=postcard.postal_faults();
    if not exists(select from postcard.settings where key='postal_poll_enabled' and value='1') then
        faults:=array_remove(array_remove(faults,'postal_outage'),'postal_missing');
    end if;
    return jsonb_set(snapshot,'{faults}',(snapshot->'faults') || to_jsonb(faults));
end $$;
revoke all on function public.postcard_sms_monitor(text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_sms_monitor(text) to anon;
notify pgrst,'reload schema';

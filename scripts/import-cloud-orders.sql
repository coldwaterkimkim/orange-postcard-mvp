-- Install only for the cutover and remove immediately after the independent verification.
-- No schema or data outside the named private application tables are modified.
create or replace function public.postcard_import_orders(p_mode text, p_tables jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    names constant text[] := array['orders','order_approvals','address_links','addresses','gift_messages',
        'postcard_numbers','postcard_number_cutoff','inbox_messages','lookup_challenges','lookup_verify_limits',
        'lookup_sessions','inquiries','inquiry_replies','inquiry_answer_messages'];
    name text;
    sequence_column text;
    next_id bigint;
    differs boolean;
    counts jsonb := '{}';
begin
    if p_mode is null or p_mode not in ('verify','import','trial') or jsonb_typeof(p_tables) is distinct from 'object' then
        raise exception 'Invalid migration request';
    end if;
    if not (p_tables ?& names) or p_tables - names <> '{}' then raise exception 'Unexpected migration tables'; end if;

    -- Lock all tables once so the verified rows represent one consistent cutover.
    -- SHARE is sufficient to exclude writes for the read-only comparison.
    lock table postcard.settings in share mode;
    if p_mode <> 'verify' then
        if (select value from postcard.settings where key = 'sms_enabled') = '1' then raise exception 'SMS is enabled'; end if;
        lock table postcard.sms_outbox in share row exclusive mode;
        if exists (select from postcard.sms_outbox) then raise exception 'SMS outbox is not empty'; end if;
    end if;
    foreach name in array names loop
        if jsonb_typeof(p_tables -> name) is distinct from 'array' then raise exception 'Invalid migration rows'; end if;
        execute format('lock table postcard.%I in %s mode',name,
            case when p_mode = 'verify' then 'share' else 'share row exclusive' end);
        if p_mode <> 'verify' then
            execute format('select exists (select from postcard.%I)',name) into differs;
            if differs then raise exception 'Destination is not empty'; end if;
        end if;
    end loop;

    begin
        foreach name in array names loop
            if p_mode <> 'verify' then
                -- jsonb_populate_recordset uses the real destination types. The equality check
                -- below also rejects silently ignored fields, omitted nulls and type coercion.
                execute format('insert into postcard.%1$I select * from jsonb_populate_recordset(null::postcard.%1$I,$1)',name)
                    using p_tables -> name;
                sequence_column := case name when 'orders' then 'orderordinal' when 'inquiries' then 'inquiryordinal'
                    when 'order_approvals' then 'id' when 'inbox_messages' then 'id' end;
                if sequence_column is not null then
                    execute format('select greatest(coalesce(max(%I),0),0)+1 from postcard.%I',sequence_column,name) into next_id;
                    -- RESTART is transactional, including a dry run or any later failed equality check.
                    execute format('alter table postcard.%I alter column %I restart with %s',name,sequence_column,next_id);
                end if;
            end if;
            execute format('
                with source as (select value as row_data from jsonb_array_elements($1)),
                     dest as (select to_jsonb(r) as row_data from postcard.%I r)
                select exists ((select row_data from source except all select row_data from dest)
                               union all
                               (select row_data from dest except all select row_data from source))',name)
                into differs using p_tables -> name;
            if differs then raise exception 'Row comparison failed for %',name; end if;
            counts := counts || jsonb_build_object(name,jsonb_array_length(p_tables -> name));
        end loop;
        if p_mode = 'trial' then raise exception using errcode = 'P4499', message = 'Dry run complete'; end if;
    exception when sqlstate 'P4499' then
        if p_mode <> 'trial' then raise; end if;
    end;
    return jsonb_build_object('mode',p_mode,'counts',counts);
end
$$;
revoke all on function public.postcard_import_orders(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.postcard_import_orders(text,jsonb) to service_role;
notify pgrst, 'reload schema';

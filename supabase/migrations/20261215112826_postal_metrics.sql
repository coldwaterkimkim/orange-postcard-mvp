-- Keep the existing shipment_registered (first dispatch), shipment_returned
-- and shipment_resent receipts. A tracking number correction is not a dispatch.
-- The current address is reset for a reshipment, never for a tracking refresh.
create function postcard.analytics_postal_result() returns trigger
language plpgsql set search_path='' as $$
begin
    if tg_table_name='addresses' then
        perform postcard.analytics_order_result(new.orderid,'shipment_delivered','{}',new.deliveredat);
    else
        perform postcard.analytics_order_result(new.orderid,'shipment_exception','{}',new.lasttrackedat);
    end if;
    return new;
end $$;
revoke all on function postcard.analytics_postal_result() from public,anon,authenticated,service_role;

create trigger analytics_postal_delivery after update of deliveredat on postcard.addresses
    for each row when (old.deliveredat is null and new.deliveredat is not null)
    execute function postcard.analytics_postal_result();
create trigger analytics_postal_exception after update of problem on postcard.postal_shipments
    for each row when (not old.problem and new.problem)
    execute function postcard.analytics_postal_result();

-- The SMS row keeps the order reference for every shipment. Only its independent
-- message UUID, order analytics UUID, kind and confirmed duration can leave here.
create or replace function postcard.analytics_sms() returns trigger language plpgsql
set search_path=pg_catalog,postcard,pg_temp as $$
declare
    live boolean;
    props jsonb;
    stamp bigint;
    duration bigint;
    kind text := case when new.kind in ('otp','paid','address','shipped','arrival','reply','reminder','reminder24','reminder72')
        then new.kind else 'other' end;
begin
    if tg_op='UPDATE' and (old.state=new.state or new.state not in ('delivered','failed') or
        (new.state='failed' and new.next_attempt is not null)) then return new; end if;
    if new.kind='reply' then
        select production,jsonb_build_object('inquiry_key',inquiry_key) into live,props from analytics_inquiries
            where inquiryid=new.ref;
    elsif new.kind='otp' then
        live := analytics_live();
        props := '{}'::jsonb;
    else
        select production,jsonb_build_object('order_key',order_key) into live,props from analytics_orders
            where orderid=new.ref;
    end if;
    props := coalesce(props,'{}') || jsonb_build_object('message_kind',kind,'message_key',new.analytics_message_key);
    if tg_op='INSERT' then
        perform analytics_push('sms_queued',props,live,(extract(epoch from new.created_at)*1000)::bigint);
    elsif new.state='delivered' then
        stamp := coalesce((extract(epoch from new.reported_at)*1000)::bigint,now_ms());
        duration := greatest(0,(stamp-(extract(epoch from new.created_at)*1000)::bigint)/1000);
        props := props || jsonb_build_object('delivery_duration',duration);
        perform analytics_push('sms_delivered',props,live,stamp);
        if new.kind='reply' then perform analytics_push('reply_sms_delivered',props,live,stamp); end if;
    else
        perform analytics_push('sms_failed',props,live);
    end if;
    return new;
end $$;

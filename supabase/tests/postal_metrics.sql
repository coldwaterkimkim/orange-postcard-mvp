-- Isolated cluster only. No provider, no network, no claims, no production rows.
begin;
set local plpgsql.check_asserts=on;
set local search_path=pg_catalog,postcard,pg_temp;
insert into settings(key,value) values ('analytics_environment','production'),('sms_enabled','1');
insert into orders(orderid,ownertoken,locator,requestid,message,receivername,receiverphone,sendername,senderphone,
    amount,status,paymentprovider)
    select 'canary-'||k,repeat(c,64),repeat(d,64),'request-'||k,'private','수신인','01011111111','시험자','01022222222',
        3900,'paid',k from (values ('fixture','a','b'),('mock','c','d')) as names(k,c,d);
insert into order_approvals(orderid,approvedat) select orderid,now_ms()-50000 from orders;
insert into address_links(orderid,sharetoken) select orderid,new_token(32) from orders;
insert into addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat)
    select orderid,'00000','가상주소','비밀',now_ms()-40000,now_ms()-30000 from orders;
update addresses set shippedat=now_ms()-20000;

do $$
declare
    o text := 'canary-fixture';
    k uuid := (select order_key from analytics_orders where orderid=o);
    mock_key uuid := (select order_key from analytics_orders where orderid='canary-mock');
    arrival bigint;
begin
    assert not has_function_privilege('anon','postcard.analytics_postal_result()','execute');
    perform postal_dispatch(o,'1234567890123',false);
    perform postal_admin(o,'correct-tracking',
        '{"expectedTrackingNumber":"1234567890123","trackingNumber":"1234567890124"}');
    assert not postal_result(o,'1234567890123','delivered',now_ms());
    assert postal_result(o,'1234567890124','pending',null);
    assert postal_result(o,'1234567890124','unavailable',null);
    assert not exists(select from analytics_outbox where event in ('shipment_exception','shipment_delivered'));
    assert postal_result(o,'1234567890124','problem',null);
    assert not postal_result(o,'1234567890124','problem',null);
    assert not postal_result(o,'1234567890124','delivered',now_ms());
    assert not exists(select from analytics_outbox where event='shipment_delivered');
    assert (select count(*)=1 from analytics_outbox where event='shipment_exception'
        and properties=jsonb_build_object('order_key',k) and production and next_ms is not null);

    -- Manual resolution and its retry are one delivery, distinct from receipt of the SMS.
    perform postal_admin(o,'deliver','{"expectedTrackingNumber":"1234567890124"}');
    perform postal_admin(o,'deliver','{"expectedTrackingNumber":"1234567890124"}');
    update addresses set deliveredat=deliveredat where orderid=o;
    assert (select count(*)=1 from analytics_outbox where event='shipment_delivered');
    assert (select count(*)=1 from analytics_outbox where event='shipment_registered' and production);
    assert (select count(*)=1 from sms_outbox where kind='shipped' and ref=o);
    assert (select count(*)=1 from sms_outbox where kind='arrival' and ref=o
        and body like '%/my-postcards/?via=arrival#r='||repeat('b',64));
    assert not exists(select from analytics_outbox where event='sms_delivered');
    perform record_incident(o,'{"requestId":"return-canary-0001","kind":"returned",
        "reason":"비밀","followUp":"비밀","expectedCount":0}');
    perform record_incident(o,'{"requestId":"reship-canary-0001","kind":"reshipped",
        "reason":"비밀","followUp":"비밀","expectedCount":1,"trackingNumber":"1234567890125"}');
    assert not postal_result(o,'1234567890124','delivered',now_ms());
    arrival := now_ms();
    assert postal_result(o,'1234567890125','delivered',arrival);
    assert not postal_result(o,'1234567890125','delivered',arrival);
    assert (select count(*)=2 from analytics_outbox where event='shipment_delivered'
        and properties=jsonb_build_object('order_key',k) and production and next_ms is not null);
    assert exists(select from analytics_outbox where event='shipment_delivered' and occurred_ms=arrival);
    assert (select count(*)=1 from analytics_outbox where event='shipment_registered' and production);
    assert (select count(*)=1 from analytics_outbox where event='shipment_resent' and production);
    assert (select count(*)=1 from analytics_outbox where event='shipment_returned' and production);

    update sms_outbox set state='accepted' where kind='arrival';
    assert not exists(select from analytics_outbox where event='sms_delivered');
    update sms_outbox set state='delivered',reported_at=created_at+interval '3 seconds' where kind='arrival';
    update sms_outbox set state='delivered' where kind='arrival';
    assert (select count(*)=2 and count(distinct q.properties->>'message_key')=2
        from analytics_outbox q join analytics_outbox receipt
          on q.properties->>'message_key'=receipt.properties->>'message_key'
        where q.event='sms_queued' and receipt.event='sms_delivered'
            and q.properties->>'message_kind'='arrival' and q.properties->>'order_key'=k::text
            and receipt.properties=q.properties||'{"delivery_duration":3}'::jsonb
            and q.production and receipt.production);

    perform postal_dispatch('canary-mock','1234567890126',false);
    assert postal_result('canary-mock','1234567890126','delivered',now_ms());
    assert (select count(*)=1 from analytics_outbox where event='shipment_delivered'
        and properties=jsonb_build_object('order_key',mock_key) and not production and next_ms is null);
    assert not exists(select from analytics_outbox where properties::text ~
        'canary|private|가상주소|비밀|수신인|시험자|01011111111|01022222222|123456789012|[abcd]{64}|https?://|trackingnumber');
end $$;
rollback;

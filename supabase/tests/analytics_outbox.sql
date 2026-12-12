-- Empty isolated DB only. No real SMS or capture transports. All data rolls back.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings(key,value) values
    ('bridge_sha256',postcard.customer_digest('fixture-bridge')),
    ('analytics_worker_sha256',postcard.customer_digest(repeat('a',64))),
    ('analytics_environment','production'),('sms_enabled','0');
update postcard.settings set value='1' where key='mock_checkout_enabled';
create function pg_temp.call(method text, route text, body jsonb default '{}', bearer text default null,
    session_token text default null) returns jsonb language sql as $$
    select public.postcard_request('fixture-bridge',method,'/api/'||route,body,bearer,session_token,'fixture')
$$;

insert into postcard.lookup_challenges(id,sendername,senderphone,peer,issuedat,remaining,code)
    values (repeat('b',48),'시험자','01011111111','fixture',postcard.now_ms()-7000,5,'456789');

set local role anon;
do $$
declare
    ctx jsonb := jsonb_build_object('visit_id',gen_random_uuid(),'journey_id',gen_random_uuid(),'distinct_id',gen_random_uuid());
    draft jsonb := '{"requestId":"synthetic-request-key","message":"비밀엽서","senderName":"시험자",
        "senderPhone":"01011111111","receiverName":"수신인","receiverPhone":"01022222222"}';
    reg jsonb := '{"postcode":"12345","baseAddress":"가상주소","detailAddress":"비밀상세","analytics":{"method":"manual","share_mode":"gift"}}';
    res jsonb;
    buyer text;
    session_token text;
    share text;
    key text;
    oid text;
    iq text;
begin
    begin
        perform * from postcard.analytics_outbox;
        raise exception 'Private outbox is visible to anon';
    exception when insufficient_privilege then null; end;
    begin
        perform public.postcard_analytics_worker('wrong','claim');
        raise exception 'Anonymous queue claim';
    exception when insufficient_privilege then null; end;
    assert public.postcard_request('wrong','POST','/api/lookup/verify','{}',null,null,'fixture')->>'__error'='403';
    assert pg_temp.call('POST','orders',draft||'{"analytics":{"distinct_id":"01011111111"}}')->>'__error'='400';
    res := pg_temp.call('POST','orders',draft||jsonb_build_object('analytics',ctx));
    buyer := res->>'ownerToken';
    oid := res->>'orderId';
    assert buyer is not null and oid is not null, 'Checkout must not require analytics or OTP';
    assert pg_temp.call('POST','orders',draft)->>'ownerToken'=buyer;
    foreach key in array array['fail','fail','cancel','approve','approve'] loop
        assert not (pg_temp.call('POST','mock-payment',jsonb_build_object('outcome',key),buyer) ? '__error');
    end loop;
    res := pg_temp.call('GET','order','{}',buyer);
    key := res->>'analyticsKey';
    share := res->>'shareToken';
    assert key<>oid and length(key)=36 and key<>res->>'shareKey';
    assert pg_temp.call('GET','order','{}',key) ? '__error';
    assert pg_temp.call('GET','gift-address','{}',share)->>'analyticsKey'=key;
    assert pg_temp.call('GET','address','{}',share)->>'shareKey'=res->>'shareKey';
    assert pg_temp.call('POST','address',reg,share)->>'registered'='true';
    assert pg_temp.call('POST','address',reg,share)->>'registered'='true';
    assert pg_temp.call('POST','lookup/verify',jsonb_build_object('challengeId',repeat('b',48),'code','999999'))->>'__error'='401';
    session_token := pg_temp.call('POST','lookup/verify',
        jsonb_build_object('challengeId',repeat('b',48),'code','456789'))->>'__session';
    assert session_token is not null;
    assert pg_temp.call('GET','lookup/order','{}',oid,session_token)->>'analyticsKey'=key;
    assert pg_temp.call('GET','lookup/address','{}',oid,session_token)->>'analyticsKey'=key;
    iq := pg_temp.call('POST','inquiries','{"requestId":"synthetic-support","senderName":"시험자",
        "senderPhone":"01011111111","body":"비밀문의"}')->>'id';
    assert iq is not null;
    assert pg_temp.call('GET','lookup/inquiries/'||iq,'{}',null,session_token)#>>'{inquiry,analyticsKey}'<>iq;
    assert pg_temp.call('POST','lookup/inquiries/'||iq||'/notifications','{}',null,session_token)->>'ok'='true';
    assert pg_temp.call('POST','lookup/inquiries/'||iq||'/notifications','{}',null,session_token)->>'ok'='true';
    assert public.postcard_analytics_worker(repeat('a',64),'claim')='null'::jsonb;
end $$;
reset role;

do $$
declare
    oid text := (select orderid from postcard.orders);
    iq text := (select id from postcard.inquiries);
    key uuid := (select share_key from postcard.analytics_orders);
    owner_session text := repeat('c',64);
    answer jsonb := '{"body":"비밀답변"}';
    name text;
begin
    assert not exists(select from postcard.analytics_outbox where production or next_ms is not null);
    assert (select duration from (select (properties->>'duration')::integer duration from postcard.analytics_outbox
        where event='verification_succeeded') v)>=7;
    assert (select properties->>'actor'='recipient_link' and properties->>'method'='manual'
        and properties->>'share_mode'='gift' and properties->>'share_key'=key::text
        from postcard.analytics_outbox where event='address_registered');
    assert (select distinct_id from postcard.analytics_outbox where event='payment_succeeded') <>
        (select distinct_id from postcard.analytics_outbox where event='address_registered');
    assert (select q.distinct_id=a.distinct_id and q.properties->>'journey_id'=a.journey_id::text
        from postcard.analytics_outbox q cross join postcard.analytics_orders a where q.event='order_created');
    perform postcard.address_control_action(oid,'hold','{"addressRevision":0}');
    perform postcard.address_control_action(oid,'reissue','{"addressRevision":1,"mode":"standard"}');
    assert (select share_key<>key from postcard.analytics_orders);
    insert into postcard.lookup_sessions(digest,sendername,senderphone,expiresat)
        values(postcard.customer_digest(owner_session),'시험자','01011111111',postcard.now_ms()+60000);
    assert pg_temp.call('POST','lookup/address','{"postcode":"12345","baseAddress":"가상주소","detailAddress":"비밀상세",
        "addressRevision":2,"analytics":{"method":"search"}}',oid,owner_session)->>'registered'='true';
    assert (select properties->>'actor'='verified_sender' from postcard.analytics_outbox
        where event='address_registered' and properties->>'version'='2');
    update postcard.addresses set producedat=postcard.now_ms(),shippedat=postcard.now_ms();
    update postcard.addresses set producedat=producedat,shippedat=shippedat;
    insert into postcard.fulfillment_incidents(orderid,requestid,kind,reason,followup,at) values
        (oid,'return','returned','비밀사유','비밀조치',postcard.now_ms()),(oid,'send','reshipped','비밀사유','비밀조치',postcard.now_ms());
    perform postcard.answer_inquiry(iq,'answer',answer);
    perform postcard.answer_inquiry(iq,'answer',answer);
    insert into postcard.sms_outbox(id,kind,ref,phone,body) values ('fixture-reply','reply',iq,'01011111111','비밀문자');
    update postcard.sms_outbox set state='accepted' where id='fixture-reply';
    assert not exists(select from postcard.analytics_outbox where event='reply_sms_delivered');
    update postcard.sms_outbox set state='failed',next_attempt=null where id='fixture-reply';
    update postcard.sms_outbox set state='delivered',reported_at=clock_timestamp() where id='fixture-reply';
    update postcard.sms_outbox set state='delivered' where id='fixture-reply';
    foreach name in array array['order_created','payment_failed','payment_cancelled','payment_succeeded',
        'production_completed','shipment_registered','order_held','address_correction_requested','shipment_returned',
        'shipment_resent','verification_succeeded','verification_failed','inquiry_submitted','reply_notification_enabled',
        'inquiry_answered','sms_queued','sms_failed','sms_delivered','reply_sms_delivered'] loop
        assert (select count(*) from postcard.analytics_outbox where event=name)=1, name;
    end loop;
    assert (select count(distinct (properties->>'message_key')::uuid)=1 and count(properties->>'message_key')=4
        from postcard.analytics_outbox where event in ('sms_queued','sms_failed','sms_delivered','reply_sms_delivered'));
    assert (select count(*) from postcard.analytics_outbox where event='address_registered')=2;
    assert (select count(*) from postcard.analytics_outbox where event='production_ready')=2;
    assert not exists(select from postcard.analytics_outbox q where q::text ~ '비밀|가상주소|시험자|수신인|01011111111|01022222222|synthetic|fixture-reply'
        or q::text like '%'||oid||'%' or q::text like '%'||iq||'%');
end $$;

update postcard.settings set value='0' where key='mock_checkout_enabled';
do $$
declare
    token text := repeat('a',64);
    first_job jsonb;
    second_job jsonb;
    uid uuid;
    old_lease uuid;
begin
    assert public.postcard_analytics_worker(token,'claim')='null'::jsonb, 'Test data must stay excluded after cutover';
    begin
        insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
            values ('rolled-back','rolled-back','rollback','비밀','가','01022222222','나','01011111111',3900,'pending','fixture');
        raise exception 'rollback' using errcode='P0020';
    exception when sqlstate 'P0020' then null; end;
    assert not exists(select from postcard.analytics_outbox where production);
    insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
        values ('example','opaque','synthetic-live','비밀','가','01022222222','나','01011111111',3900,'pending','fixture'),
               ('test','test-only','synthetic-mock','비밀','가','01022222222','나','01011111111',3900,'pending','mock');
    first_job := public.postcard_analytics_worker(token,'claim');
    assert first_job->>'event'='order_created' and first_job->>'production'='true';
    assert public.postcard_analytics_worker(token,'claim')='null'::jsonb;
    uid := (first_job->>'uuid')::uuid;
    old_lease := (first_job->>'lease')::uuid;
    update postcard.analytics_outbox set next_ms=0 where uuid=uid;
    second_job := public.postcard_analytics_worker(token,'claim');
    assert second_job-'lease'=first_job-'lease' and second_job->>'lease'<>old_lease::text;
    assert public.postcard_analytics_worker(token,'sent',uid,old_lease)='false'::jsonb;
    assert public.postcard_analytics_worker(token,'retry',uid,(second_job->>'lease')::uuid)='true'::jsonb;
    assert public.postcard_analytics_worker(token,'claim')='null'::jsonb;
    update postcard.analytics_outbox set next_ms=0 where uuid=uid;
    second_job := public.postcard_analytics_worker(token,'claim');
    assert second_job-'lease'=first_job-'lease';
    assert public.postcard_analytics_worker(token,'sent',uid,(second_job->>'lease')::uuid)='true'::jsonb;
    assert public.postcard_analytics_worker(token,'claim')='null'::jsonb;
    assert (select attempts=3 and sent_ms is not null from postcard.analytics_outbox where uuid=uid);
end $$;
do $$
declare
    contact jsonb := '{"senderName":"가상인","senderPhone":"01077778888"}';
    cid text;
begin
    assert pg_temp.call('POST','lookup/start',contact||'{"purpose":"free text"}')->>'__error'='400';
    cid := pg_temp.call('POST','lookup/start',contact||'{"purpose":"link_order"}')->>'challengeId';
    assert cid is not null;
    update postcard.lookup_challenges set code='123456' where id=cid;
    assert pg_temp.call('POST','lookup/verify',jsonb_build_object('challengeId',cid,'code','123456','purpose','lookup'))->>'__error'='400';
    assert pg_temp.call('POST','lookup/verify',jsonb_build_object('challengeId',cid,'code','999999'))->>'__error'='401';
    assert pg_temp.call('POST','lookup/verify',jsonb_build_object('challengeId',cid,'code','123456'))->>'ok'='true';
    assert (select count(distinct event)=2 from postcard.analytics_outbox
        where properties->>'purpose'='link_order' and event in ('verification_failed','verification_succeeded'));
    assert not exists(select from postcard.analytics_outbox where properties::text like '%'||cid||'%');
end $$;
rollback;

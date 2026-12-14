-- Isolated fixture only. No real alerts, SMTP, payment provider or analytics.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('sms_monitor_sha256',postcard.customer_digest(repeat('a',64))),
    ('backup_health_sha256',postcard.customer_digest(repeat('b',64))),('sms_enabled','0'),
    ('backup_completed_ms',(floor(extract(epoch from now())*1000)-93599999)::bigint::text);
update postcard.sms_health set heartbeat=now()-interval '179 seconds',balance=1000,balance_at=now(),quota_at=now(),quota_total=100 where singleton;
set local role anon;
do $$
begin
    begin
        perform public.postcard_sms_monitor(repeat('b',64));
        raise exception 'Wrong credential accepted';
    exception when insufficient_privilege then null; end;
    begin
        perform 1 from postcard.monitor_counts;
        raise exception 'Counter table exposed';
    exception when insufficient_privilege then null; end;
    assert public.postcard_sms_monitor(repeat('a',64))=
        '{"faults":[],"counts":{"paid":0,"address":0,"cancelled":0,"inquiry":0}}'::jsonb;
end $$;
reset role;
do $$
declare
    t text:=repeat('a',64);
    ms bigint:=floor(extract(epoch from now())*1000);
    snapshot jsonb;
begin
    insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,
        sendername,senderphone,amount,status,paymentprovider)
    select k,postcard.new_token(32),k,'비공개','받는분','01000000001','보낸분','01000000002',3900,
           case when k='review' then 'pending' else 'paid' end,
           case when k='mock' then 'mock' else 'payapp' end
        from unnest(array['first','second','cancel','review','mock']) k;
    insert into postcard.payapp_attempts(orderid,amount,created_at) values('review',3900,now()-interval '899 seconds');
    insert into postcard.address_links(orderid,sharetoken)
        select orderid,postcard.new_token(32) from postcard.orders where status='paid';
    insert into postcard.order_approvals(orderid,approvedat)
        select orderid,ms-200000000 from postcard.orders where status='paid';
    insert into postcard.order_approvals(orderid,approvedat) values('first',ms) on conflict do nothing;
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat)
        values ('first','00000','비공개','',ms-172799999,null),
               ('second','00000','비공개','',ms-172799999,ms-86399999),
               ('mock','00000','비공개','',ms-200000000,null);
    update postcard.orders set status='cancelled' where orderid in ('cancel','mock');
    update postcard.orders set status='cancelled' where orderid='cancel';
    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat)
        values('q','r','01000000003','비공개','비공개',ms);
    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat)
        values('q','r','01000000003','비공개','비공개',ms) on conflict do nothing;
    insert into postcard.sms_outbox(id,kind,ref,phone,body,created_at) values
        ('otp','otp','secret','01000000004','비공개',now()-interval '29 seconds'),
        ('reply','reply','q','01000000003','비공개',now()-interval '299 seconds');
    insert into postcard.analytics_outbox(event,properties,distinct_id,occurred_ms,production,next_ms)
        values('test','{}',gen_random_uuid(),ms-1799999,true,ms),
              ('mock','{}',gen_random_uuid(),ms-1900000,false,null);
    snapshot:=public.postcard_sms_monitor(t);
    assert snapshot='{"faults":[],"counts":{"paid":3,"address":2,"cancelled":1,"inquiry":1}}'::jsonb;
    update postcard.sms_health set heartbeat=now()-interval '3 minutes',balance=999 where singleton;
    update postcard.sms_outbox set created_at=created_at-interval '1 second';
    update postcard.analytics_outbox set occurred_ms=ms-1800000 where event='test';
    update postcard.settings set value=(ms-93600000)::text where key='backup_completed_ms';
    insert into postcard.settings values('backup_failed_ms',(ms-1000)::text);
    update postcard.addresses set readyat=ms-172800000 where orderid='first';
    update postcard.addresses set producedat=ms-86400000 where orderid='second';
    update postcard.payapp_attempts set created_at=now()-interval '15 minutes' where orderid='review';
    snapshot:=public.postcard_sms_monitor(t);
    assert snapshot->'faults' ?& array['worker','otp','regular','balance','analytics','backup_failed',
        'backup_stale','production','ship_late','payment_review'];
    assert jsonb_array_length(snapshot->'faults')=10;
    assert snapshot=public.postcard_sms_monitor(t);
    update postcard.sms_health set quota_total=0,balance_failed_at=now() where singleton;
    insert into postcard.sms_attempts(event_id,attempt,kind,phone_hash,reserved_at,estimated,state)
        values ('synthetic',1,'otp','synthetic',now(),15000,'unknown');
    insert into postcard.sms_outbox(id,kind,ref,phone,state) values
        ('err','otp','challenge2','01000000000','failed'), ('pending','otp','challenge3','01000000000','unknown');
    assert public.postcard_sms_monitor(t)->'faults' ?& array['account','quota','budget','failure','unknown'];
    update postcard.sms_health set balance_failed_at=null where singleton;
    update postcard.sms_attempts set estimated=0,state='cancelled' where event_id='synthetic';
    update postcard.sms_health set heartbeat=now(),balance=1000,balance_at=now(),quota_at=now(),quota_total=100 where singleton;
    update postcard.sms_outbox set state='delivered',next_attempt=null;
    update postcard.analytics_outbox set sent_ms=ms,next_ms=null where event='test';
    update postcard.settings set value=ms::text where key='backup_completed_ms';
    update postcard.addresses set producedat=ms where orderid='first';
    update postcard.addresses set shippedat=ms where orderid='second';
    update postcard.payapp_attempts set status='failed' where orderid='review';
    assert public.postcard_sms_monitor(t)='{"faults":[],"counts":{"paid":3,"address":2,"cancelled":1,"inquiry":1}}'::jsonb;
end $$;
rollback;

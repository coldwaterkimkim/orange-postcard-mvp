-- Disposable PostgreSQL only. No network or real SMS provider involved.
begin;
set local plpgsql.check_asserts = on;
insert into postcard.settings(key,value) values ('sms_enabled','1'),
    ('worker_sha256',encode(extensions.digest(repeat('b',64),'sha256'),'hex'));
do $$
begin
    assert (select value from postcard.settings where key='mock_checkout_enabled')='0';
end $$;
update postcard.settings set value='1' where key='mock_checkout_enabled';

insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values ('mock',repeat('a',64),'mock-request','샘플','받는분','01000000001','보낸분','01000000000',3900,'paid');
insert into postcard.order_approvals(orderid,approvedat) values ('mock',postcard.now_ms());
insert into postcard.address_links(orderid,sharetoken) values ('mock',repeat('c',64));
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
    values ('mock','00000','테스트로','',postcard.now_ms());
update postcard.addresses set producedat=1,shippedat=2 where orderid='mock';
do $$
begin
    assert (select paymentprovider from postcard.orders where orderid='mock')='mock';
    assert not exists (select from postcard.sms_outbox), 'Mock order entered the delivery queue';
end $$;

-- Reproduce jobs queued before migration while leaving the queue guard enabled.
update postcard.orders set paymentprovider='fixture' where orderid='mock';
insert into postcard.sms_outbox(id,kind,ref,phone,body,state,message_id) values
    ('prior-send','paid','mock','01000000000','테스트','queued',null),
    ('prior-receipt','address','mock','01000000000',null,'accepted','M123456789');
update postcard.orders set paymentprovider='mock' where orderid='mock';
do $$
declare
    token text := repeat('b',64);
    job jsonb;
begin
    job := public.postcard_sms_pull(token);
    assert job->>'action'='receipt' and job->>'id'='prior-receipt', 'Lost an outstanding receipt';
    assert public.postcard_sms_pull(token) is null, 'Handed a prior mock SMS to the worker';
    assert exists(select from postcard.sms_outbox where id='prior-send' and state='expired' and reason='ineligible' and lease is null and body is null and next_attempt is null),
        'Historical mock must become terminal without dispatch';
end $$;
rollback;

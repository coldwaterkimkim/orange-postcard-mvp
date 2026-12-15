-- Disposable PostgreSQL only. Drive the authenticated RPC and the worker's
-- claim/confirmation functions without opening any external connection.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values
    ('worker_sha256',postcard.customer_digest(repeat('a',64))),('sms_enabled','1'),
    ('bridge_sha256',postcard.customer_digest('fixture'));
create function pg_temp.checkout(key text, phone text default '01000000000', peer text default 'peer-one')
returns jsonb language sql as $$
    select public.postcard_request('fixture','POST','/api/orders',
      jsonb_build_object('requestId',key,'senderName','보낸분','senderPhone',phone,'receiverName','받는분',
        'receiverPhone','0211112222','message','합성 엽서'),null,null,peer)
$$;
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    select gen_random_uuid()::text,postcard.new_token(32),'legacy-request-key-'||i,'합성 엽서','받는분',
        '0211112222','보낸분','01000000000',3900,'paid' from generate_series(1,19) i;
insert into postcard.address_links(orderid,sharetoken) select orderid,postcard.new_token(32) from postcard.orders;
insert into postcard.order_approvals(orderid,approvedat) select orderid,postcard.now_ms()-86400000 from postcard.orders;
do $$
begin
    assert pg_temp.checkout('public-request-0001')->>'__error'='503';
    assert not exists(select from postcard.sms_outbox);
end $$;
update postcard.settings set value='1' where key='mock_checkout_enabled';
set local role anon;
do $$
begin
    begin
        perform postcard.request_before_public_checkout('fixture','POST','/api/orders','{}',null,null,'peer');
        raise exception 'Unwrapped request is accessible';
    exception when insufficient_privilege then null; end;
    assert public.postcard_request('fixture','POST','/api/orders','{"public_checkout":true}',null,null,'peer')->>'__error'='400';
    assert pg_temp.checkout('legacy-request-key-1')->>'status'='paid';
end $$;
reset role;
do $$
declare
    token text:=repeat('a',64); response jsonb; target text; owner text; share text;
    job jsonb; claim uuid; item postcard.sms_outbox; summary jsonb;
    -- Keep the simulated reminder clock after the restored approval timestamp.
    stamp timestamptz:=((now() at time zone 'Asia/Seoul')::date + time '10:00') at time zone 'Asia/Seoul';
    paid_ms bigint:=floor(extract(epoch from now())*1000);
begin
    response:=pg_temp.checkout('public-request-0001');
    target:=response->>'orderId';
    owner:=response->>'ownerToken';
    assert target is not null and response=pg_temp.checkout('public-request-0001');
    assert not exists(select from postcard.lookup_challenges);
    assert (select count(*) from postcard.orders where public_checkout)=1;
    assert (select count(*) from postcard.orders where not public_checkout)=19;
    assert exists(select from postcard.orders where orderid=target and public_checkout and paymentprovider='mock'
        and receiverphone='0211112222' and checkout_peer_hash=postcard.customer_digest('peer-one'));
    assert not exists(select from postcard.sms_outbox);
    for i in 1..2 loop
        assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',
            owner,null,'peer-one')->>'status'='paid';
    end loop;
    assert (select count(*) from postcard.sms_outbox)=1;
    assert (select count(*) from postcard.ops_orders)=1;
    update postcard.order_approvals set approvedat=paid_ms where orderid=target;
    summary:=postcard.ops_summary();
    assert summary#>>'{counts,today}'='1' and summary#>>'{counts,amount}'='0'
        and summary#>>'{counts,waiting}'='1' and summary#>>'{counts,sms_queued}'='1';
    assert not exists(select from postcard.analytics_orders where orderid=target and production);
    job:=public.postcard_sms_pull(token);
    claim:=(job->>'lease')::uuid;
    assert job->>'action'='prepare' and job->>'to'='01000000000'
        and job->>'text'=postcard.order_sms_text('paid',target);
    assert public.postcard_sms_confirm(token,job->>'id',claim)->>'send'='true';
    assert public.postcard_sms_ack(token,job->>'id',claim,'accepted','M0000000000')->>'ok'='true';

    update postcard.order_approvals set approvedat=extract(epoch from stamp)*1000-86400000;
    perform postcard.schedule_reminders(stamp);
    perform postcard.schedule_reminders(stamp);
    select * into strict item from postcard.sms_outbox where kind='reminder24';
    assert item.ref=target and item.phone='01000000000' and postcard.sms_stop(item,stamp) is null;
    perform postcard.schedule_reminders(stamp+interval '48 hours');
    select * into strict item from postcard.sms_outbox where kind='reminder72';
    assert item.ref=target and postcard.sms_stop(item,stamp+interval '48 hours') is null;
    update postcard.order_approvals set approvedat=paid_ms where orderid=target;
    select sharetoken into share from postcard.address_links where orderid=target;
    perform postcard.order_request('POST','/api/address','{"postcode":"00000","baseAddress":"합성 주소","detailAddress":""}',share);
    assert postcard.sms_stop(item,stamp+interval '48 hours')='superseded';
    perform postcard.order_request('POST','/api/admin/orders/'||target||'/produce','{}',null);
    perform postcard.order_request('POST','/api/admin/orders/'||target||'/ship','{"trackingNumber":"0000000000001"}',null);
    assert (select count(*) from postcard.ops_messages where ref=target)=5;
    assert (select count(distinct kind) from postcard.sms_outbox where ref=target)=5;
    assert not exists(select from postcard.sms_outbox where ref<>target or phone<>'01000000000');
    assert exists(select from postcard.ops_orders where orderid=target and stage='shipped');
    for i in 1..2 loop
        job:=public.postcard_sms_pull(token);
        select * into strict item from postcard.sms_outbox where id=job->>'id';
        assert item.kind in ('address','shipped') and job->>'text'=postcard.order_sms_text(item.kind,target);
        assert public.postcard_sms_confirm(token,item.id,(job->>'lease')::uuid)->>'send'='true';
    end loop;
    assert public.postcard_sms_pull(token) is null;
end $$;
rollback;

begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('bridge_sha256',postcard.customer_digest('fixture')),
    ('worker_sha256',postcard.customer_digest(repeat('a',64))),('sms_enabled','1');
update postcard.settings set value='1' where key='mock_checkout_enabled';
create function pg_temp.submit(n integer, phone text, peer text) returns jsonb language sql as $$
    select public.postcard_request('fixture','POST','/api/orders',
        jsonb_build_object('requestId','public-checkout-limit-'||n,'message','합성 엽서',
            'senderName','보낸분','senderPhone',phone,'receiverName','받는분','receiverPhone','01099999999'),
        null,null,peer)
$$;
do $$
declare
    token text:=repeat('a',64); response jsonb; phone text:='01000000000'; item postcard.sms_outbox;
begin
    for i in 0..19 loop
        response:=pg_temp.submit(i,'0100000000'||(i/5),'peer');
        assert response ? 'orderId';
    end loop;
    assert pg_temp.submit(20,phone,'second-peer')->>'__error'='429';
    assert pg_temp.submit(21,'01000000009','peer')->>'__error'='429';
    assert pg_temp.submit(0,phone,'peer') ? 'orderId';
    assert (select count(*) from postcard.orders)=20;
    update postcard.orders set createdat=postcard.now_ms()-3600001;
    perform postcard.purge_expired_auth();
    assert not exists(select from postcard.orders where checkout_peer_hash is not null or not public_checkout);
    response:=pg_temp.submit(22,phone,'peer');
    assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',
        response->>'ownerToken',null,'peer')->>'status'='paid';
    select * into strict item from postcard.sms_outbox;
    insert into postcard.sms_attempts(event_id,attempt,kind,phone_hash,reserved_at,estimated,state)
        select 'prior-'||n,1,'paid','other',now(),49.5,'accepted' from generate_series(1,30) n;
    assert public.postcard_sms_pull(token) is null;
    assert exists(select from postcard.sms_outbox where state='held' and reason='burst');
    update postcard.sms_attempts set phone_hash=postcard.customer_digest(phone) where attempt=1;
    assert postcard.sms_budget(item,now(),49.5)='phone_cost';
    update postcard.sms_attempts set phone_hash='other',estimated=500;
    assert postcard.sms_budget(item,now(),49.5)='daily_cost';
end $$;
rollback;

-- Disposable PostgreSQL only. Synthetic credentials, fake receipts and local
-- outboxes: no provider, SMS transport, analytics worker or network access.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('bridge_sha256',postcard.customer_digest('payapp-fixture')),
    ('admin_sha256',postcard.customer_digest('operator-fixture')),('sms_enabled','1'),
    ('analytics_environment','production');

create function pg_temp.pa(path text, body jsonb default '{}', owner text default null, peer text default 'fixture')
returns jsonb language sql as $$
    select public.postcard_request('payapp-fixture','POST','/api/payapp/'||path,body,owner,null,peer)
$$;
create function pg_temp.draft(n integer, phone text default '01000000001') returns jsonb language sql as $$
    select jsonb_build_object('requestId','synthetic-payapp-'||n,'senderPhone',phone,'senderName','시험자',
        'receiverName','수신인','receiverPhone','0211112222','message','가상 엽서')
$$;
create function pg_temp.receipt(attempt text, payment text, code integer) returns jsonb language sql as $$
    select jsonb_build_object('attemptId',attempt,'mulNo',payment,'price',3900,'state',code)
$$;
create function pg_temp.window_data(attempt text, payment text) returns jsonb language sql as $$
    select jsonb_build_object('attemptId',attempt,'mulNo',payment,'payUrl','https://payapp.kr/L/'||payment)
$$;

set local role anon;
do $$
begin
    assert pg_temp.pa('orders',pg_temp.draft(1))->>'__error'='503';
    assert public.postcard_request('wrong','POST','/api/payapp/notify','{}',null,null,'x')->>'__error'='403';
    assert public.postcard_request('payapp-fixture','GET','/api/payapp/orders','{}',null,null,'x')->>'__error'='404';
    begin
        perform * from postcard.payapp_attempts;
        raise exception 'private payment table exposed';
    exception when insufficient_privilege then null; end;
    begin
        perform postcard.payapp_begin('invalid');
        raise exception 'private payment function exposed';
    exception when insufficient_privilege then null; end;
end $$;
reset role;

-- The switches are mutually exclusive, including shared request keys.
update postcard.settings set value='1' where key='mock_checkout_enabled';
do $$
declare
    mock jsonb := public.postcard_request('payapp-fixture','POST','/api/orders',pg_temp.draft(0),null,null,'fixture');
begin
    assert mock ? 'ownerToken';
    update postcard.settings set value='1' where key='payapp_checkout_enabled';
    assert pg_temp.pa('orders',pg_temp.draft(1))->>'__error'='503';
    assert public.postcard_request('payapp-fixture','POST','/api/orders',pg_temp.draft(1),null,null,'fixture')->>'__error'='503';
    update postcard.settings set value='0' where key='mock_checkout_enabled';
    assert pg_temp.pa('orders',pg_temp.draft(0))->>'__error'='409';
    assert pg_temp.pa('begin','{}',mock->>'ownerToken')->>'__error'='404';
end $$;

-- Checkout, retry, approval, phone verification, fulfillment and outboxes.
set local role anon;
do $$
declare
    meta jsonb := jsonb_build_object('distinct_id',gen_random_uuid(),'journey_id',gen_random_uuid(),'visit_id',gen_random_uuid());
    draft jsonb := pg_temp.draft(1)||jsonb_build_object('analytics',meta);
    res jsonb; payment jsonb; form jsonb; event jsonb; owner text; oid text; attempt text; link text; admin text;
    ok constant jsonb := '{"ok":true}';
begin
    assert pg_temp.pa('orders',draft||'{"analytics":{"distinct_id":"01000000000"}}')->>'__error'='400';
    assert pg_temp.pa('orders',draft||'{"amount":1}')->>'__error'='400';
    assert pg_temp.pa('orders',draft||'{"paymentprovider":"mock"}')->>'__error'='400';
    res := pg_temp.pa('orders',draft);
    owner := res->>'ownerToken';
    oid := res->>'orderId';
    assert res @> '{"status":"pending","amount":3900,"checkoutUrl":"/pay/"}' and owner ~ '^[a-f0-9]{64}$'
        and not (res ? '__session') and oid is not null;
    assert pg_temp.pa('orders',pg_temp.draft(1))=res;
    assert pg_temp.pa('orders',draft||'{"message":"바뀐 내용"}')->>'__error'='409';
    assert pg_temp.pa('begin','{}',repeat('f',64))->>'__error'='404';
    assert pg_temp.pa('begin','{"amount":0}',owner)->>'__error'='400';
    payment := pg_temp.pa('begin','{}',owner);
    assert payment @> '{"action":"request","phone":"01000000001","amount":3900}';
    attempt := payment->>'attemptId';
    assert pg_temp.pa('begin','{}',owner)='{"action":"pending"}'::jsonb;
    form := pg_temp.window_data(attempt,'5001');
    assert pg_temp.pa('bind',form,repeat('e',64))->>'__error'='404';
    assert pg_temp.pa('bind',form||'{"payUrl":"https://payapp.kr.example.invalid/path"}',owner)->>'__error'='400';
    assert pg_temp.pa('bind',form||'{"payUrl":"http://payapp.kr/pay"}',owner)->>'__error'='400';
    assert pg_temp.pa('bind',form,owner)=ok and pg_temp.pa('bind',form,owner)=ok;
    assert pg_temp.pa('bind',form||'{"payUrl":"https://payapp.kr/L/different"}',owner)->>'__error'='409';
    assert pg_temp.pa('begin','{}',owner)=jsonb_build_object('action','reuse','payUrl',form->>'payUrl');
    assert pg_temp.pa('fail',jsonb_build_object('attemptId',attempt),owner)->>'__error'='409';
    event := pg_temp.receipt(attempt,'5001',4);
    assert pg_temp.pa('notify',event,owner)->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"price":3899}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"price":"3900"}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"state":2}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"state":"4"}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"mulNo":5001}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"mulNo":"5002"}')->>'__error'='409';
    assert pg_temp.pa('notify',event||'{"attemptId":null}')->>'__error'='400';
    assert pg_temp.pa('notify',event||'{"state":10}')=ok;
    assert pg_temp.pa('notify',event)=ok and pg_temp.pa('notify',event)=ok;
    assert pg_temp.pa('notify',event||'{"state":1}')=ok and pg_temp.pa('notify',event||'{"state":8}')=ok;
    assert pg_temp.pa('begin','{}',owner)='{"action":"paid"}'::jsonb;
    assert pg_temp.pa('orders',draft)->>'checkoutUrl'='/complete/';
    res := public.postcard_request('payapp-fixture','GET','/api/order','{}',owner,null,'fixture');
    link := res->>'shareToken';
    assert res->>'status'='paid' and link is not null and res ? 'postcardNumber'
        and res ? 'analyticsKey' and (res->>'__accessMs')::bigint between 1 and 1800000;
    assert not (res ?| array['payUrl','mulNo','attemptId','ownerToken','phone']);
    assert pg_temp.pa('begin','{}',link)->>'__error'='404';
    assert public.postcard_request('payapp-fixture','GET','/api/lookup/order','{}',oid,null,'fixture')->>'__error'='401';
    assert public.postcard_request('payapp-fixture','POST','/api/address',
        '{"postcode":"01234","baseAddress":"가상로","detailAddress":"합성주소"}',link,null,'fixture')->>'registered'='true';
    admin := public.postcard_request('payapp-fixture','POST','/api/admin/login','{"password":"operator-fixture"}',null,null,'fixture')->>'__session';
    assert public.postcard_request('payapp-fixture','POST','/api/admin/orders/'||oid||'/produce','{}',null,admin,'fixture')#>>'{order,fulfillmentStatus}'='ready_to_ship';
    assert public.postcard_request('payapp-fixture','POST','/api/admin/orders/'||oid||'/ship','{"trackingNumber":"0000000000001"}',null,admin,'fixture')#>>'{order,fulfillmentStatus}'='shipped';
end $$;
reset role;
do $$
declare
    purchase postcard.orders;
    visitor postcard.analytics_orders;
    session_key text := repeat('c',64);
    res jsonb;
begin
    select * into strict purchase from postcard.orders where requestid='synthetic-payapp-1';
    assert purchase.paymentprovider='payapp' and purchase.public_checkout and purchase.checkout_peer_hash=postcard.customer_digest('fixture');
    assert (select count(*) from postcard.order_approvals where orderid=purchase.orderid)=1;
    assert (select count(*) from postcard.payapp_attempts where orderid=purchase.orderid)=1;
    assert (select pay_url is null from postcard.payapp_attempts where orderid=purchase.orderid);
    assert (select count(*) from postcard.payapp_notifications)=4;
    assert (select count(*) from postcard.sms_outbox where ref=purchase.orderid and phone=purchase.senderphone
        and kind in ('paid','address','shipped') and body like '%'||postcard.order_sms_link(purchase.orderid))=3;
    select * into strict visitor from postcard.analytics_orders where orderid=purchase.orderid;
    assert visitor.production and visitor.journey_id is not null and visitor.visit_id is not null;
    assert (select count(*) from postcard.analytics_outbox where production and distinct_id=visitor.distinct_id
        and event in ('order_created','payment_succeeded') and properties->>'amount'='3900' and properties->>'provider'='payapp')=2;
    assert (select count(*) from postcard.analytics_outbox where production and event='shipment_registered')=1;
    assert not exists(select from postcard.analytics_outbox where properties::text like '%payapp.kr/%'
        or properties::text like '%'||purchase.ownertoken||'%' or properties::text like '%'||purchase.senderphone||'%');
    insert into postcard.lookup_sessions values(postcard.customer_digest(session_key),purchase.sendername,purchase.senderphone,postcard.now_ms()+120000);
    res := public.postcard_request('payapp-fixture','GET','/api/lookup/order','{}',purchase.locator,session_key,'fixture');
    assert res->>'orderId'=purchase.orderid and res->>'fulfillmentStatus'='shipped';
    -- The dashboard uses transaction time, while approvals use wall time.
    update postcard.order_approvals set approvedat=floor(extract(epoch from now())*1000) where orderid=purchase.orderid;
    assert (postcard.ops_summary()#>>'{counts,amount}')::int=3900;
end $$;

-- An explicit refusal can retry. Lost responses cannot. A different order
-- cannot bind or reuse an attempt, even if the transaction ID is padded.
do $$
declare
    one jsonb := pg_temp.pa('orders',pg_temp.draft(2));
    two jsonb := pg_temp.pa('orders',pg_temp.draft(3));
    owner text := one->>'ownerToken';
    other text := two->>'ownerToken';
    oid text := one->>'orderId';
    attempt text; prior text; body jsonb; code integer;
    ok constant jsonb := '{"ok":true}';
begin
    assert owner is not null and other is not null;
    attempt := pg_temp.pa('begin','{}',owner)->>'attemptId';
    body := jsonb_build_object('attemptId',attempt);
    assert pg_temp.pa('fail',body,other)->>'__error'='404';
    assert pg_temp.pa('bind',pg_temp.window_data(attempt,'5002'),other)->>'__error'='404';
    assert pg_temp.pa('bind',pg_temp.window_data(attempt,'05001'),owner)->>'__error'='409';
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5001',4))->>'__error'='409';
    assert pg_temp.pa('begin','{}',owner)->>'action'='pending';
    assert pg_temp.pa('fail',body,owner)=ok and pg_temp.pa('fail',body,owner)=ok;
    assert (select status from postcard.orders where orderid=oid)='failed';
    foreach code in array array[8,16,31,32] loop
        prior := attempt;
        attempt := pg_temp.pa('begin','{}',owner)->>'attemptId';
        assert attempt is not null and prior<>attempt;
        assert pg_temp.pa('fail',body,owner)=ok;
        assert (select status from postcard.orders where orderid=oid)='pending';
        assert pg_temp.pa('notify',pg_temp.receipt(attempt,code::text,code))=ok;
        assert pg_temp.pa('notify',pg_temp.receipt(attempt,code::text,code))=ok;
        assert pg_temp.pa('notify',pg_temp.receipt(attempt,code::text,4))=ok;
        assert (select status from postcard.orders where orderid=oid)='cancelled';
    end loop;
    prior := attempt;
    attempt := pg_temp.pa('begin','{}',owner)->>'attemptId';
    assert pg_temp.pa('notify',pg_temp.receipt(prior,'32',9))=ok;
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5002',1))=ok;
    assert pg_temp.pa('begin','{}',owner)->>'action'='pending';
    assert pg_temp.pa('bind',pg_temp.window_data(attempt,'5003'),owner)->>'__error'='409';
    assert pg_temp.pa('bind',pg_temp.window_data(attempt,'5002'),owner)=ok;
    assert pg_temp.pa('begin','{}',owner)->>'action'='reuse';
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5002',64))=ok;
    assert (select pay_url is null from postcard.payapp_attempts where attempt_id=attempt::uuid);
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5002',4))=ok;
    assert pg_temp.pa('begin','{}',owner)->>'__error'='409';
    assert not exists(select from postcard.order_approvals where orderid=oid);
    assert not exists(select from postcard.sms_outbox where ref=oid);
    assert (select status from postcard.orders where orderid=oid)='cancelled';

    -- The authenticated notification wins even when it beats bind and the
    -- merchant has already shut down admission. Reversal stops fulfillment.
    oid := two->>'orderId';
    attempt := pg_temp.pa('begin','{}',other)->>'attemptId';
    update postcard.settings set value='0' where key='payapp_checkout_enabled';
    assert pg_temp.pa('begin','{}',other)->>'__error'='503';
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',4))=ok;
    assert pg_temp.pa('bind',pg_temp.window_data(attempt,'5003'),other)=ok;
    assert (select pay_url is null from postcard.payapp_attempts where attempt_id=attempt::uuid);
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',10))=ok;
    assert (select status from postcard.orders where orderid=oid)='paid';
    assert exists(select from postcard.ops_orders where orderid=oid);
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',9))=ok;
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',9))=ok;
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',4))=ok;
    assert (select status from postcard.orders where orderid=oid)='cancelled';
    assert (select status from postcard.payapp_attempts where orderid=oid)='reversed';
    assert (select count(*) from postcard.order_approvals where orderid=oid)=1;
    assert not exists(select from postcard.ops_orders where orderid=oid);
    assert exists(select from postcard.sms_outbox q where q.ref=oid and q.state='expired' and q.body is null);
    assert public.postcard_request('payapp-fixture','GET','/api/address','{}',other,null,'fixture')->>'__error'='409';
    update postcard.settings set value='1' where key='mock_checkout_enabled';
    assert public.postcard_request('payapp-fixture','POST','/api/mock-payment','{"outcome":"approve"}',other,null,'fixture')->>'__error'='404';
    assert public.postcard_request('payapp-fixture','POST','/api/orders',pg_temp.draft(3),null,null,'fixture')->>'__error'='409';
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5003',64))=ok;
    update postcard.settings set value='0' where key='mock_checkout_enabled';
    update postcard.settings set value='1' where key='payapp_checkout_enabled';
    assert pg_temp.pa('begin','{}',other)->>'__error'='409';
end $$;

-- Late settlement remains auditable without renewing an expired tab grant.
do $$
declare
    record jsonb := pg_temp.pa('orders',pg_temp.draft(4));
    owner text := record->>'ownerToken';
    attempt text := pg_temp.pa('begin','{}',owner)->>'attemptId';
begin
    update postcard.orders set ownerexpiresat=0 where ownertoken=owner;
    assert pg_temp.pa('begin','{}',owner)->>'__error'='404';
    assert pg_temp.pa('orders',pg_temp.draft(4))->>'__error'='409';
    assert pg_temp.pa('notify',pg_temp.receipt(attempt,'5004',4))='{"ok":true}'::jsonb;
    assert exists(select from postcard.orders where ownertoken=owner and status='paid' and ownerexpiresat=0);
    assert public.postcard_request('payapp-fixture','GET','/api/order','{}',owner,null,'fixture')->>'__error'='404';
    assert pg_temp.pa('orders',pg_temp.draft(5))->>'__error'='429';
    for i in 0..19 loop
        assert pg_temp.pa('orders',pg_temp.draft(20+i,'0100000001'||(i/5)),null,'second-peer') ? 'orderId';
    end loop;
    assert pg_temp.pa('orders',pg_temp.draft(40,'01000000019'),null,'second-peer')->>'__error'='429';
    assert pg_temp.pa('orders',pg_temp.draft(20,'01000000010'),null,'second-peer') ? 'orderId';
    assert (select count(*) from postcard.orders where checkout_peer_hash=postcard.customer_digest('second-peer'))=20;
end $$;
rollback;

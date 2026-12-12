-- A disposable test DB must explicitly enable simulated checkout.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('bridge_sha256',postcard.customer_digest('fixture'));
do $$
declare
    draft jsonb := '{"requestId":"shop-fixture-001","message":"합성 엽서","receiverName":"수신인","receiverPhone":"01000000002","senderName":"주문자","senderPhone":"01000000001"}';
    result jsonb;
    token text;
    id text;
begin
    assert (select value from postcard.settings where key='mock_checkout_enabled')='0';
    assert public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer')->>'__error'='503';
    assert not exists(select from postcard.orders);
    update postcard.settings set value='1' where key='mock_checkout_enabled';
    assert public.postcard_request('wrong','POST','/api/orders',draft,null,null,'peer')->>'__error'='403';
    result := public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer');
    assert result->>'checkoutUrl'='/pay/' and not (result ? '__session');
    token := result->>'ownerToken';
    id := result->>'orderId';
    assert token is not null;
    assert public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer')=result;
    update postcard.orders set paymentprovider='fixture' where orderid=id;
    assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',token,null,'peer')->>'__error'='404';
    assert public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer')->>'__error'='409';
    update postcard.orders set paymentprovider='mock' where orderid=id;
    update postcard.settings set value='0' where key='mock_checkout_enabled';
    assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',token,null,'peer')->>'__error'='503';
    assert not exists(select from postcard.order_approvals);
    update postcard.settings set value='1' where key='mock_checkout_enabled';
    assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',token,null,'peer')->>'status'='paid';
    assert public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer')->>'checkoutUrl'='/complete/';
    assert (select ownerexpiresat from postcard.orders where orderid=id) between postcard.now_ms()+1700000 and postcard.now_ms()+1800000;
    assert not exists(select from postcard.lookup_challenges) and not exists(select from postcard.lookup_sessions);
    update postcard.orders set ownerexpiresat=0 where orderid=id;
    assert public.postcard_request('fixture','POST','/api/mock-payment','{"outcome":"approve"}',token,null,'peer')->>'__error'='404';
    assert public.postcard_request('fixture','POST','/api/orders',draft,null,null,'peer')->>'__error'='409';
end $$;
rollback;

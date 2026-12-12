-- Synthetic identities, a retired owner link, an expired checkout and a live recipient.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('bridge_sha256',postcard.customer_digest('fixture'));
insert into postcard.lookup_sessions values
    (postcard.customer_digest('mine'),'주문자','01000000001',postcard.now_ms()+1800000),
    (postcard.customer_digest('other'),'동명이름','01000000001',postcard.now_ms()+1800000),
    (postcard.customer_digest('wrong'),'주문자','01000000002',postcard.now_ms()+1800000),
    (postcard.customer_digest('expired'),'주문자','01000000001',postcard.now_ms()-1);
insert into postcard.lookup_challenges values
    ('stale','주문자','01000000001','peer',postcard.now_ms()-181000,1,'123456',null),
    ('old','주문자','01000000001','peer',postcard.now_ms()-3600001,1,'123456',null);
insert into postcard.orders(orderid,ownertoken,ownerexpiresat,locator,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values ('00000000-0000-0000-0000-000000000001',repeat('a',64),null,repeat('b',64),'legacy','편지','수신인','01000000003','주문자','01000000001',3900,'paid'),
           ('00000000-0000-0000-0000-000000000002',repeat('c',64),postcard.now_ms()-1,repeat('d',64),'expired','편지','수신인','01000000003','주문자','01000000001',3900,'paid');
insert into postcard.address_links(orderid,sharetoken)
    select orderid,case when requestid='legacy' then repeat('e',64) else repeat('f',64) end from postcard.orders;
select postcard.purge_expired_auth();
do $$
begin
    assert not exists(select from postcard.lookup_challenges where code<>'' or id='old');
    assert (select count(*) from postcard.lookup_sessions)=3;
    assert postcard.order_sms_link('00000000-0000-0000-0000-000000000001')=
        'https://orangepostcard.vercel.app/my-postcards/#r=' || repeat('b',64);
end $$;
create function pg_temp.access_rpc(path text, ref text, actor text, body jsonb default null)
returns jsonb language sql as $$
    select public.postcard_request('fixture',case when body is null then 'GET' else 'POST' end,
        '/api/' || path,coalesce(body,'{}'::jsonb),ref,actor,'peer')
$$;
set local role anon;
do $$
declare
    ref text;
    data jsonb;
    owner_id text := '00000000-0000-0000-0000-000000000001';
    address jsonb := '{"postcode":"12345","baseAddress":"가상로","detailAddress":""}';
begin
    foreach ref in array array[repeat('a',64),repeat('b',64),repeat('c',64),repeat('d',64)] loop
        assert pg_temp.access_rpc('order',ref,'mine')->>'__error'='404';
        assert pg_temp.access_rpc('address',ref,null,address)->>'__error'='404';
        assert pg_temp.access_rpc('order/recipient-link-copied',ref,'mine','{}')->>'__error'='404';
        assert pg_temp.access_rpc('lookup/order',ref,null)->>'__error'='401';
        assert pg_temp.access_rpc('lookup/order',ref,'expired')->>'__error'='401';
        assert pg_temp.access_rpc('lookup/order',ref,'other')->>'__error'='404';
        assert pg_temp.access_rpc('lookup/address',ref,'wrong',address)->>'__error'='404';
    end loop;
    data := pg_temp.access_rpc('lookup/orders',null,'mine');
    assert (data->>'__accessMs')::bigint between 1 and 1800000;
    assert (pg_temp.access_rpc('lookup/order',owner_id,'mine')->>'__accessMs')::bigint between 1 and 1800000;
    assert not (pg_temp.access_rpc('lookup/order',owner_id,'expired') ? '__accessMs');
    assert jsonb_array_length(data->'orders')=2 and data::text !~ '(ownerToken|shareToken|locator)';
    assert pg_temp.access_rpc('lookup/order',repeat('a',64),'mine')->>'orderId'=owner_id;
    assert pg_temp.access_rpc('lookup/order',repeat('b',64),'mine')->>'orderId'=owner_id;
    assert pg_temp.access_rpc('lookup/order',repeat('e',64),'mine')->>'__error'='404';
    assert pg_temp.access_rpc('lookup/order',owner_id,'wrong')->>'__error'='404';
    assert pg_temp.access_rpc('lookup/order/recipient-link-copied',owner_id,'mine','{}')->>'recipientLinkCopied'='true';
    assert pg_temp.access_rpc('address',repeat('e',64),null,address)='{"registered":true}'::jsonb;
    assert pg_temp.access_rpc('lookup/address',repeat('d',64),'mine',address)='{"registered":true}'::jsonb;
    assert pg_temp.access_rpc('lookup/order',repeat('d',64),'mine')->>'addressRegistered'='true';
    assert pg_temp.access_rpc('lookup/logout',null,'mine','{}')->>'ok'='true';
    assert pg_temp.access_rpc('lookup/order',owner_id,'mine')->>'__error'='401';
end $$;
rollback;

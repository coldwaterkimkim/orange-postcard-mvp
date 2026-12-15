begin;
set local plpgsql.check_asserts = on;
insert into postcard.settings(key,value) values
    ('bridge_sha256',postcard.customer_digest('fixture-bridge')),
    ('admin_sha256',postcard.customer_digest('fixture-admin')),('sms_enabled','0');
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    select lpad(i::text,36,'0'),lpad(i::text,64,'0'),'ops-' || i,'표시 금지','받는분','021230000','보내는분','01000000000',3900,'paid'
    from generate_series(1,35) as series(i);
insert into postcard.address_links(orderid,sharetoken)
    select orderid,postcard.new_token(32) from postcard.orders;
insert into postcard.postcard_numbers(orderid,day,sequence)
    select orderid,'2026-12-12',row_number() over (order by orderordinal) from postcard.orders;
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
    select orderid,'11111','표시 금지','상세',10000-orderordinal from postcard.orders;
set local role anon;
do $$
declare
    target text := lpad('35',36,'0');
    path text := '/api/admin/orders/' || target;
    search text := '/api/admin/orders/search';
    admin text := public.postcard_request('fixture-bridge','POST','/api/admin/login',
        '{"password":"fixture-admin"}',null,null,'fixture')->>'__session';
    result jsonb;
    original text;
    incident jsonb := '{"requestId":"ops-incident-00001","kind":"returned","expectedCount":0,"reason":"반송","followUp":"재발송 확인"}';
begin
    assert public.postcard_request('fixture-bridge','POST',search,'{}',null,null,'fixture')->>'__error'='401';
    result := public.postcard_request('fixture-bridge','POST',search,'{"filter":"ready_to_produce","pageSize":10}',null,admin,'fixture');
    assert result->>'total'='35' and result#>>'{counts,all}'='35' and jsonb_array_length(result->'orders')=10;
    assert result#>>'{orders,0,orderId}'=target and result::text not like '%표시 금지%' and result::text not like '%Phone%';
    result := public.postcard_request('fixture-bridge','POST',search,'{"pageSize":10,"page":5}',null,admin,'fixture');
    assert result->>'page'='4' and jsonb_array_length(result->'orders')=5;
    result := public.postcard_request('fixture-bridge','POST',search,'{"search":"12월 12일 35번째"}',null,admin,'fixture');
    assert result->>'total'='1' and result#>>'{orders,0,orderId}'=target;
    assert public.postcard_request('fixture-bridge','POST',search,'{"pageSize":101}',null,admin,'fixture')->>'__error'='400';
    assert public.postcard_request('fixture-bridge','POST',path || '/incident',incident,null,admin,'fixture')->>'__error'='409';
    perform public.postcard_request('fixture-bridge','POST',path || '/produce','{}',null,admin,'fixture');
    result := public.postcard_request('fixture-bridge','POST',path || '/ship','{"trackingNumber":"0000000000001"}',null,admin,'fixture');
    original := result#>>'{order,shippedAt}';
    assert original is not null;
    result := public.postcard_request('fixture-bridge','POST',path || '/ship','{"trackingNumber":"0000000000001"}',null,admin,'fixture');
    assert result#>>'{order,shippedAt}'=original;
    perform public.postcard_request('fixture-bridge','POST',path || '/incident',incident,null,admin,'fixture');
    result := public.postcard_request('fixture-bridge','POST',path || '/incident',incident,null,admin,'fixture');
    assert jsonb_array_length(result#>'{order,incidents}')=1;
    incident := incident || '{"kind":"reshipped","trackingNumber":"0000000000002","requestId":"ops-incident-00002","expectedCount":1}'::jsonb;
    result := public.postcard_request('fixture-bridge','POST',path || '/incident',incident,null,admin,'fixture');
    assert result#>>'{order,incidents,0,kind}'='reshipped' and result#>>'{order,shippedAt}'=original;
    result := public.postcard_request('fixture-bridge','POST',search,'{"filter":"shipped"}',null,admin,'fixture');
    assert result->>'total'='1' and result::text not like '%incidents%';
end $$;
rollback;

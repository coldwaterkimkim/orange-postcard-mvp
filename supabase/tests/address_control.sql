begin;
set local plpgsql.check_asserts = on;
insert into postcard.settings(key,value) values ('sms_enabled','0');
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values(repeat('c',36),repeat('b',64),'address-fixture','합성 엽서','받는분','021230000','보내는분','01000000000',3900,'paid');
insert into postcard.address_links(orderid,sharetoken,recipientlinkcopied) values(repeat('c',36),repeat('a',64),1);
do $$
declare
    target text := repeat('c',36);
    url text := '/api/admin/orders/' || target;
    original text := repeat('a',64);
    replacement text;
    result jsonb;
    input jsonb := '{"postcode":"11111","baseAddress":"시험로","detailAddress":"원래","submissionId":"unique-attempt-001"}';
begin
    assert not postcard.order_blocked(target);
    assert postcard.order_blocked('missing');
    perform postcard.order_request('POST','/api/address',input,original);
    perform postcard.order_request('POST',url || '/produce','{}',null);
    result := postcard.order_request('POST',url || '/hold','{}',null);
    assert result#>>'{order,onHold}'='true' and postcard.order_blocked(target);
    assert (select summary->>'onHold'='true' from postcard.customer_orders where orderid=target);
    begin
        perform postcard.order_request('POST',url || '/ship','{"addressRevision":1,"trackingNumber":"0000000000001"}',null);
        assert false;
    exception when sqlstate 'P0001' then assert sqlerrm like '409:%'; end;
    result := postcard.order_request('POST',url || '/reissue','{"mode":"remake","addressRevision":1}',null);
    assert not postcard.order_blocked(target);
    assert result#>>'{order,rework}'='remake' and result#>>'{order,fulfillmentStatus}'='awaiting_address';
    assert result::text not like '%시험로%' and result::text not like '%원래%';
    replacement := result#>>'{order,replacementToken}';
    assert replacement<>original and length(replacement)=64;
    assert postcard.order_request('GET','/api/order','{}',repeat('b',64))->>'shareToken'=replacement;
    assert (select previousdetail='원래' from postcard.address_events where revision=2 and orderid=target);
    begin
        perform postcard.order_request('POST','/api/address',input,original);
        assert false;
    exception when sqlstate 'P0001' then assert sqlerrm like '404:%'; end;
    begin
        perform postcard.order_request('POST','/api/address',input,repeat('b',64));
        assert false;
    exception when sqlstate 'P0001' then assert sqlerrm like '409:%'; end;
    input := input || '{"detailAddress":"수정","submissionId":"unique-attempt-002"}'::jsonb;
    perform postcard.order_request('POST','/api/address',input,replacement);
    perform postcard.order_request('POST','/api/address',input,replacement);
    begin
        perform postcard.order_request('POST','/api/address',input || '{"detailAddress":"경쟁"}'::jsonb,replacement);
        assert false;
    exception when sqlstate 'P0001' then assert sqlerrm like '409:%'; end;
    assert postcard.order_request('GET','/api/gift-address','{}',replacement)='{"registered":true}'::jsonb;
    assert (select detailaddress='수정' and producedat is null from postcard.addresses where orderid=target);
    assert (select count(*)=1 from postcard.inbox_messages where orderid=target and type='address');
    result := postcard.order_request('POST',url || '/produce','{"addressRevision":2}',null);
    assert result#>>'{order,fulfillmentStatus}'='ready_to_ship';
end $$;
rollback;

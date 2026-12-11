-- Isolated synthetic orders. Names are visible only while the recipient needs to register.
begin;
set local plpgsql.check_asserts = on;
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values ('new',repeat('1',64),'one','편지','수신인','01011111111',' 보낸이 ','01022222222',3900,'paid'),
           ('honorific',repeat('2',64),'two','편지','수신인','01011111111','선생님','01022222222',3900,'paid'),
           ('legacy',repeat('3',64),'three','편지','수신인','01011111111','','01022222222',3900,'paid');
insert into postcard.address_links(orderid,sharetoken)
    values ('new',repeat('4',64)),('honorific',repeat('5',64)),('legacy',repeat('6',64));
do $$
declare
    item record;
    data jsonb;
    custom jsonb := '{"title":"내가 쓴 제목","description":"깜짝 선물을 받을 주소를 입력해 주세요."}';
    former jsonb := '{"title":"보내고 싶은 선물이 있어요.","description":"깜짝 선물을 받을 주소를 입력해 주세요."}';
begin
    for item in select o.*,l.sharetoken from postcard.orders o join postcard.address_links l using (orderid) loop
        assert postcard.order_request('GET','/api/order','{}',item.ownertoken)->>'senderName'=item.sendername;
        assert postcard.order_request('GET','/api/address','{}',item.sharetoken)=jsonb_build_object('registered',false,'senderName',item.sendername);
        assert postcard.order_request('GET','/api/gift-address','{}',item.sharetoken)=jsonb_build_object('registered',false,'senderName',item.sendername);
        perform postcard.order_request('POST','/api/order/gift-message',custom,item.ownertoken);
        assert postcard.order_request('GET','/api/gift-address','{}',item.sharetoken)->'giftMessage'=custom;
        data := jsonb_build_object('title',case item.orderid
            when 'new' then '보낸이님이 보내고 싶은 선물이 있어요.' when 'honorific' then '선생님이 보내고 싶은 선물이 있어요.'
            else '보내고 싶은 선물이 있어요.' end, 'description','선물을 받을 주소를 입력해 주세요.');
        perform postcard.order_request('POST','/api/order/gift-message',data,item.ownertoken);
        assert not exists(select from postcard.gift_messages where orderid=item.orderid), 'Default stored as custom';
        perform postcard.order_request('POST','/api/order/gift-message',custom,item.ownertoken);
        perform postcard.order_request('POST','/api/order/gift-message',former,item.ownertoken);
        assert not exists(select from postcard.gift_messages where orderid=item.orderid), 'Legacy client default stored as custom';
        perform postcard.order_request('POST','/api/order/gift-message',custom,item.ownertoken);
        perform postcard.order_request('POST','/api/address','{"postcode":"00000","baseAddress":"시험로","detailAddress":""}',item.sharetoken);
        assert postcard.order_request('GET','/api/address','{}',item.sharetoken)='{"registered":true}'::jsonb;
        assert postcard.order_request('GET','/api/gift-address','{}',item.sharetoken)='{"registered":true}'::jsonb;
    end loop;
end $$;
rollback;

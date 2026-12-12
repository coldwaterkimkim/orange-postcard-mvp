begin;
set local plpgsql.check_asserts = on;
insert into postcard.settings(key,value) values
    ('bridge_sha256',postcard.customer_digest('fixture-bridge')),
    ('admin_sha256',postcard.customer_digest('fixture-admin')), ('sms_enabled','0');
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values(repeat('c',36),repeat('b',64),'contact-fixture','합성 엽서','받는분','021230000','보내는분','01000000000',3900,'pending');
set local role anon;
do $$
declare
    url text := '/api/admin/orders/' || repeat('c',36);
    admin text := public.postcard_request('fixture-bridge','POST','/api/admin/login',
        '{"password":"fixture-admin"}',null,null,'fixture')->>'__session';
    result jsonb;
begin
    assert public.postcard_request('fixture-bridge','POST',url || '/contact','{"party":"sender"}',
        repeat('b',64),null,'fixture')->>'__error'='401';
    result := public.postcard_request('fixture-bridge','GET',url,'{}',null,admin,'fixture')->'order';
    assert result->>'senderPhone'='010-****-0000' and result->>'receiverPhone'='02-***-0000';
    assert public.postcard_request('fixture-bridge','POST',url || '/contact','{"party":"both"}',
        null,admin,'fixture')->>'__error'='400';
    assert public.postcard_request('fixture-bridge','POST',url || '/contact','{"party":"receiver"}',
        null,admin,'fixture')='{"phone":"021230000"}'::jsonb;
end $$;
reset role;
do $$ begin
    assert (select count(*)=1 and min(party)='receiver' and length(min(actor))=16 from postcard.admin_phone_audit);
end $$;
rollback;

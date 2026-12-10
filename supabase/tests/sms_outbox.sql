-- Run only in an isolated database with base.sql and outbox.sql loaded.
begin;
insert into postcard.settings values ('worker_sha256',encode(extensions.digest(repeat('a',64),'sha256'),'hex')),
    ('test_phone','01000000000'), ('sms_enabled','0');
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    values ('historical','token0','old','엽서','받는 분','01011111111','발신인','01000000000',3900,'paid'),
           ('new','token1','new','엽서','받는 분','01011111111','발신인','01000000000',3900,'paid'),
           ('other','token2','other','엽서','받는 분','01011111111','발신인','01022222222',3900,'paid');
insert into postcard.order_approvals(orderid,approvedat) values ('historical',postcard.now_ms());
update postcard.settings set value='1' where key='sms_enabled';
insert into postcard.order_approvals(orderid,approvedat) values ('new',postcard.now_ms()), ('other',postcard.now_ms());
insert into postcard.address_links values ('new','share1',0);
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
    values ('new','12345','주소','',postcard.now_ms());
update postcard.addresses set producedat=1, shippedat=1 where orderid='new';
update postcard.addresses set shippedat=2 where orderid='new';
insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat)
    values ('inquiry','i1','01000000000','발신인','문의',postcard.now_ms());
insert into postcard.inquiry_replies(inquiryid,body,createdat) values ('inquiry','답변',postcard.now_ms());
insert into postcard.inquiry_answer_messages values ('inquiry','01000000000',null,postcard.now_ms());
insert into postcard.lookup_challenges values
  ('expired','s','01000000000','local',postcard.now_ms()-180001,5,'000000',null),
  ('used','s','01000000000','local',postcard.now_ms(),0,'000001',null),
  ('fresh','s','01000000000','local',postcard.now_ms(),5,'012345',null);
do $$
begin
    if (select count(*) from postcard.sms_outbox) <> 7 then raise exception 'Wrong trigger count'; end if;
    if exists (select 1 from postcard.sms_outbox where ref in ('historical','other')) then
        raise exception 'Queued a historical or disallowed order';
    end if;
end $$;

set local role anon;
do $$
declare
    result jsonb;
    event jsonb;
    token text := repeat('a',64);
begin
    begin
        perform * from postcard.sms_outbox;
        raise exception 'Anonymous table exposure';
    exception when insufficient_privilege then null; end;
    begin
        perform public.postcard_sms_pull('wrong');
        raise exception 'Unauthenticated claim succeeded';
    exception when insufficient_privilege then null; end;
    begin
        perform public.postcard_sms_ack(null,'bad',gen_random_uuid(),'unknown');
        raise exception 'Unauthenticated ack succeeded';
    exception when insufficient_privilege then null; end;
    if not (public.postcard_sms_pull(token,true)->>'enabled')::boolean then raise exception 'Probe failed'; end if;
    event := public.postcard_sms_pull(token);
    if event->>'to' <> '01000000000' or event->>'text' not like '%012345%' then raise exception 'Wrong OTP'; end if;
    if event->>'id' = public.postcard_sms_pull(token)->>'id' then raise exception 'Duplicate claim'; end if;
    result := public.postcard_sms_ack(token,event->>'id',gen_random_uuid(),'unknown');
    if (result->>'ok')::boolean then raise exception 'Wrong lease approved'; end if;
    perform public.postcard_sms_ack(token,event->>'id',(event->>'lease')::uuid,'accepted','M123456789');
    perform public.postcard_sms_ack(token,event->>'id',(event->>'lease')::uuid,'accepted','M123456789');
end $$;
reset role;
do $$
declare
    token text := repeat('a',64);
    job jsonb;
begin
    if (select count(*) from postcard.sms_outbox where state='expired' and body is null) <> 2 then
        raise exception 'Expired OTP still available'; end if;
    if exists (select 1 from postcard.sms_outbox where state='accepted' and body is not null) then
        raise exception 'Retained OTP body'; end if;
    -- Finish outstanding jobs in the fixture and make only the receipt available.
    update postcard.sms_outbox set next_attempt=null where state='queued';
    update postcard.sms_outbox set next_attempt=now() where state='accepted';
    job := public.postcard_sms_pull(token);
    if job->>'action' <> 'receipt' or job ? 'text' then raise exception 'Expected a private receipt job'; end if;
    perform public.postcard_sms_ack(token,job->>'id',(job->>'lease')::uuid,'delivered','M123456789','4000');
    if public.postcard_sms_pull(token) is not null then raise exception 'Delivered SMS requeued'; end if;
end $$;
rollback;

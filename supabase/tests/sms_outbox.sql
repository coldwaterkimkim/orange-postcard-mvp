-- Run only in an isolated database with the postcard schema and current SMS migrations loaded.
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
    if exists (
        select 1 from (values
            ('paid', 'new', E'엽서 1장(3,900원) 결제가 완료되었습니다.\n내 주문에서 주소를 입력하거나, 받는 분께 보낼 주소 입력 링크를 복사해 주세요.\n내 주문 보기 https://orangepostcard.vercel.app/complete/#token1'),
            ('address', 'new', E'받는 분의 주소가 등록되었습니다.\n내 주문 보기 https://orangepostcard.vercel.app/complete/#token1'),
            ('shipped', 'new', E'엽서를 우편으로 발송했습니다.\n내 주문 보기 https://orangepostcard.vercel.app/complete/#token1'),
            ('otp', 'fresh', '인증번호는 012345입니다. 3분 안에 입력해 주세요.'),
            ('reply', 'inquiry', E'남겨주신 문의에 답변이 등록되었습니다.\n답변 확인하기 https://orangepostcard.vercel.app/inquiries/#inquiry')
        ) as expected(kind, ref, message)
        left join postcard.sms_outbox q using (kind, ref)
        where q.body is distinct from ('[오렌지포스트카드] ' || expected.message)
    ) then raise exception 'Incorrect SMS copy or destination'; end if;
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

-- Receipts reflect the amount saved with each order.
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status)
    select 'other-price','token3','other-price',message,receivername,receiverphone,sendername,senderphone,2500,status
    from postcard.orders where orderid = 'new';
insert into postcard.order_approvals(orderid,approvedat) values ('other-price',postcard.now_ms());
do $$
begin
    if not exists (select 1 from postcard.sms_outbox where kind='paid' and ref='other-price'
        and body like '%엽서 1장(2,500원) 결제가 완료되었습니다.%') then
        raise exception 'Receipt does not reflect the saved order amount';
    end if;
end $$;
rollback;

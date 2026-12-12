-- Synthetic handoffs only. No provider calls or real accounts.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('worker_sha256',postcard.customer_digest(repeat('a',64))),('sms_enabled','1');
insert into postcard.lookup_challenges values ('otp1','s','01000000000','local',postcard.now_ms(),5,'000000',null);
do $$
declare token text:=repeat('a',64); first_job jsonb; job jsonb; event text; claim uuid;
begin
    first_job:=public.postcard_sms_pull(token);
    event:=first_job->>'id';
    assert first_job->>'action'='prepare';
    assert public.postcard_sms_ack(token,event,(first_job->>'lease')::uuid,'unknown')->>'ok'='false';
    update postcard.sms_outbox set lease_until=now()-interval '1 second';
    job:=public.postcard_sms_pull(token);
    claim:=(job->>'lease')::uuid;
    assert job->>'action'='retry' and job->>'id'=event and job->>'journalId'<>first_job->>'journalId';
    assert (select sum(estimated) from postcard.sms_attempts)=19.8;
    assert public.postcard_sms_confirm(token,event,(first_job->>'lease')::uuid)->>'send'='false';
    assert public.postcard_sms_confirm(token,event,claim)->>'send'='true';
    assert public.postcard_sms_confirm(token,event,claim)->>'send'='false';
    assert (select count(*) from postcard.sms_attempts where approved_at is not null)=1;
    update postcard.lookup_challenges set issuedat=postcard.now_ms()-181000;
    update postcard.sms_outbox set lease_until=now()-interval '1 second';
    perform postcard.purge_expired_auth();
    assert exists(select from postcard.sms_outbox where state='queued' and body is null and lease=claim);
    job:=public.postcard_sms_pull(token);
    assert job->>'action'='recover' and not job ? 'text';
    claim:=(job->>'lease')::uuid;
    assert public.postcard_sms_confirm(token,event,claim)->>'send'='false';
    assert public.postcard_sms_ack(token,event,claim,'accepted','M0000000000')->>'ok'='true';
    update postcard.sms_outbox set next_attempt=now();
    job:=public.postcard_sms_pull(token);
    assert job->>'action'='receipt';
    assert public.postcard_sms_ack(token,event,(job->>'lease')::uuid,'delivered','M0000000000','4000')->>'ok'='true';
end $$;

update postcard.settings set value='0' where key='sms_enabled';
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
    values ('o1','token','request','내용','받는분','01011111111','보낸분','01000000000',3900,'paid','fixture');
insert into postcard.address_links(orderid,sharetoken) values('o1',postcard.new_token(32));
insert into postcard.order_approvals(orderid,approvedat) values('o1',postcard.now_ms());
update postcard.settings set value='1' where key='sms_enabled';
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
    values ('o1','00000','합성 주소','',postcard.now_ms());
do $$
declare token text:=repeat('a',64); job jsonb; event text;
begin
    job:=public.postcard_sms_pull(token);
    event:=job->>'id';
    perform postcard.address_control_action('o1','hold','{}');
    perform postcard.address_control_action('o1','reissue','{"addressRevision":1,"mode":"standard"}');
    assert public.postcard_sms_confirm(token,event,(job->>'lease')::uuid)->>'send'='false';
    assert exists(select from postcard.sms_outbox where id=event and state='expired');
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
        values ('o1','00000','합성 주소 수정','',postcard.now_ms());
    job:=public.postcard_sms_pull(token);
    assert job->>'id'=event and job->>'text'=postcard.order_sms_text('address','o1');
    assert public.postcard_sms_confirm(token,event,(job->>'lease')::uuid)->>'send'='true';
    assert public.postcard_sms_ack(token,event,(job->>'lease')::uuid,'unknown')->>'ok'='true';
    perform postcard.address_control_action('o1','hold','{"addressRevision":2}');
    perform postcard.address_control_action('o1','reissue','{"addressRevision":3,"mode":"standard"}');
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat)
        values ('o1','00000','합성 주소 수정2','',postcard.now_ms());
    assert public.postcard_sms_pull(token) is null;
    assert exists(select from postcard.sms_outbox where id=event and state='unknown');
end $$;

update postcard.settings set value='0' where key='sms_enabled';
insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat,replysmsenabled)
    values ('i1','r1','01000000000','합성','문의',postcard.now_ms(),true);
do $$
begin
    perform postcard.answer_inquiry('i1','answer','{"body":"답변"}');
    assert exists(select from postcard.inquiry_replies where body='답변' and notificationstatus='failed');
    assert not exists(select from postcard.inquiry_answer_messages);
    update postcard.settings set value='1' where key='sms_enabled';
    perform postcard.answer_inquiry('i1','notify','{}');
    perform postcard.answer_inquiry('i1','notify','{}');
    assert exists(select from postcard.inquiry_replies where body='답변' and notificationstatus='sent');
    assert (select count(*) from postcard.sms_outbox where kind='reply' and ref='i1')=1;
    assert (select count(*) from postcard.inquiry_answer_messages)=1;
end $$;
do $$
declare token text:=repeat('a',64); job jsonb;
begin
    job:=public.postcard_sms_pull(token);
    perform public.postcard_sms_account(token,0,null,100,false);
    perform public.postcard_sms_account(token,null,null,null,false);
    assert public.postcard_sms_confirm(token,job->>'id',(job->>'lease')::uuid)->>'send'='false';
    assert exists(select from postcard.sms_outbox where ref='i1' and state='held' and reason='balance');
end $$;
rollback;

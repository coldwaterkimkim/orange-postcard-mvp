-- 3b7ef2e wire formats. No worker, credentials, network or provider involved.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('worker_sha256',postcard.customer_digest(repeat('a',64))),('sms_enabled','1');
insert into postcard.lookup_challenges values ('held','s','01000000000','local',postcard.now_ms(),5,'000000',null);
do $$
declare t text:=repeat('a',64); j jsonb;
begin
    assert not exists(select from postcard.settings where key='sms_worker_protocol');
    assert not has_function_privilege('anon','postcard.sms_pull_current(boolean,boolean)','execute');
    insert into postcard.settings values('sms_worker_protocol','legacy');
    assert public.postcard_sms_pull(t,true)='{"ok":true,"enabled":true}'::jsonb;
    assert not exists(select from postcard.sms_attempts);
    begin
        perform public.postcard_sms_pull('bad');
        raise exception 'Missing authentication';
    exception when insufficient_privilege then null; end;
    perform postcard.manage_sms('{"action":"pause","kind":"otp"}');
    assert public.postcard_sms_pull(t) is null;
    perform postcard.manage_sms('{"action":"resume","kind":"otp"}');
    perform public.postcard_sms_account(t,0,null,100,false);
    assert public.postcard_sms_pull(t) is null;
    assert not exists(select from postcard.sms_attempts);
    perform public.postcard_sms_account(t,10000,null,100,false);
    update postcard.sms_outbox set next_attempt=now();
    j:=public.postcard_sms_pull(t);
    assert j->>'action'='send' and j->>'to'='01000000000' and j->>'text' like '%000000%'
        and j-array['id','lease','action','to','text']='{}'::jsonb;
    assert exists(select from postcard.sms_attempts where event_id=j->>'id' and attempt=1
        and state='approved' and approved_at is not null and estimated=19.8);
    assert public.postcard_sms_confirm(t,j->>'id',(j->>'lease')::uuid)->>'send'='false';
    assert public.postcard_sms_pull(t) is null;
    assert public.postcard_sms_ack(t,j->>'id',(j->>'lease')::uuid,'accepted','M123456789')->>'ok'='true';
    update postcard.sms_outbox set next_attempt=now();
    j:=public.postcard_sms_pull(t);
    assert j->>'action'='receipt' and j->>'messageId'='M123456789'
        and j-array['id','lease','action','messageId']='{}'::jsonb;
    assert public.postcard_sms_ack(t,j->>'id',(j->>'lease')::uuid,'delivered','M123456789','4000')->>'ok'='true';
    assert public.postcard_sms_pull(t) is null;
end $$;

-- An unacknowledged legacy claim, a manually requested match and a failed
-- event awaiting admin retry must retain their exact journal state.
do $$
declare
    t text:=repeat('a',64); j jsonb; lost jsonb; failed jsonb; uncertain jsonb;
    prior jsonb; actions text[]:='{}';
begin
    insert into postcard.lookup_challenges values ('lost','s','01000000000','local',postcard.now_ms(),5,'111111',null);
    lost:=public.postcard_sms_pull(t);
    assert lost->>'action'='send';
    update postcard.sms_outbox set lease_until=now()-interval '1 second' where id=lost->>'id';
    assert public.postcard_sms_pull(t) is null;
    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat,replysmsenabled)
        values ('q1','rq1','01000000001','합성','문의',postcard.now_ms(),true),
               ('q2','rq2','01000000002','합성','문의',postcard.now_ms(),true);
    perform postcard.answer_inquiry('q1','answer','{"body":"답변"}');
    failed:=public.postcard_sms_pull(t);
    assert failed->>'action'='send';
    perform public.postcard_sms_ack(t,failed->>'id',(failed->>'lease')::uuid,'failed',null,'3031');
    perform postcard.manage_sms(jsonb_build_object('id',failed->>'id','attempts',1,'action','retry'));
    perform postcard.answer_inquiry('q2','answer','{"body":"답변"}');
    uncertain:=public.postcard_sms_pull(t);
    assert uncertain->>'action'='send' and uncertain->>'id'<>failed->>'id';
    perform public.postcard_sms_ack(t,uncertain->>'id',(uncertain->>'lease')::uuid,'unknown');
    perform postcard.manage_sms(jsonb_build_object('id',uncertain->>'id','attempts',1,'action','check','messageId','M987654321'));
    select jsonb_agg(to_jsonb(q) order by id) into prior from postcard.sms_outbox q;
    for i in 1..3 loop
        assert public.postcard_sms_pull(t) is null;
    end loop;
    assert prior=(select jsonb_agg(to_jsonb(q) order by id) from postcard.sms_outbox q);
    assert (select count(*) from postcard.sms_attempts)=4;
    delete from postcard.settings where key='sms_worker_protocol';
    for i in 1..3 loop
        j:=public.postcard_sms_pull(t);
        actions:=array_append(actions,j->>'action');
        if j->>'id'=lost->>'id' then
            assert j->>'action'='recover' and j->>'journalId'=lost->>'id' and not j ? 'text';
        elsif j->>'id'=uncertain->>'id' then
            assert j->>'action'='match' and j->>'messageId'='M987654321' and not j ? 'text';
        else
            assert j->>'id'=failed->>'id' and j->>'action'='retry' and j->>'journalId'<>failed->>'id';
            assert public.postcard_sms_confirm(t,j->>'id',(j->>'lease')::uuid)->>'send'='true';
        end if;
    end loop;
    assert actions @> array['match','recover','retry'];
    insert into postcard.lookup_challenges values ('new','s','01000000003','local',postcard.now_ms(),5,'222222',null);
    j:=public.postcard_sms_pull(t);
    assert j->>'action'='prepare' and j->>'journalId'=j->>'id';
    insert into postcard.settings values ('sms_worker_protocol','legacy');
    update postcard.sms_outbox set lease_until=now()-interval '1 second' where id=j->>'id';
    assert public.postcard_sms_pull(t) is null;
    assert (select count(*) from postcard.sms_attempts where event_id=j->>'id')=1;
    update postcard.settings set value='current' where key='sms_worker_protocol';
    assert public.postcard_sms_pull(t)->>'action'='retry';
end $$;
rollback;

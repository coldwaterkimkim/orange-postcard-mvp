-- Synthetic data only. This exercises the real triggers, grants, RPCs and reservations.
begin;
set local plpgsql.check_asserts=on;
-- Plain local Postgres accepts unscoped writes. The hosted API rejects them
-- even for sms_health, which has a CHECK making its primary key always true.
do $$
declare
    fn regprocedure;
begin
    foreach fn in array array[
        'public.postcard_sms_account(text,numeric,integer,integer,boolean)'::regprocedure,
        'postcard.manage_sms(jsonb)'::regprocedure
    ] loop
        assert pg_get_functiondef(fn) ~* 'update\s+(postcard\.)?sms_health\s+set[^;]+\mwhere\s+singleton\M',
            format('%s must scope its health update to the singleton', fn);
    end loop;
end $$;
insert into postcard.settings values
    ('worker_sha256',postcard.customer_digest(repeat('a',64))),('sms_enabled','1'),
    ('admin_sha256',postcard.customer_digest('admin')),('bridge_sha256',postcard.customer_digest('bridge'));
insert into postcard.admin_sessions(digest,expiresat) values(postcard.customer_digest(repeat('c',64)),postcard.now_ms()+60000);
create function pg_temp.manage(body jsonb) returns jsonb language sql as $$
    select public.postcard_request('bridge','POST','/api/admin/sms',body,null,repeat('c',64),'local')
$$;
set local role anon;
do $$
begin
    assert public.postcard_request('bad','POST','/api/admin/sms','{}',null,null,'local')->>'__error'='403';
    assert public.postcard_request('bridge','POST','/api/admin/sms','{}',null,null,'local')->>'__error'='401';
    assert pg_temp.manage('{"action":"pause","kind":"other"}')->>'__error'='400';
    begin
        perform public.postcard_sms_confirm('bad','unknown',gen_random_uuid());
        raise exception 'No worker authentication';
    exception when insufficient_privilege then null; end;
    begin
        perform postcard.postcard_before_sms('bridge','GET','/api/admin/inquiries','{}',null,null,'local');
        raise exception 'Unwrapped API exposed';
    exception when insufficient_privilege then null; end;
end $$;
reset role;
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
    select gen_random_uuid()::text,postcard.new_token(32),gen_random_uuid()::text,'내용','받는분','01011111111','보낸분','01000000000',3900,'paid',v
        from unnest(array['mock','fixture']) v;
insert into postcard.address_links(orderid,sharetoken) select orderid,postcard.new_token(32) from postcard.orders;
insert into postcard.order_approvals(orderid,approvedat) select orderid,postcard.now_ms() from postcard.orders;
do $$
declare
    token text := repeat('a',64);
    job jsonb;
    payload jsonb;
    retry jsonb;
    id text;
    mid text := 'M100000000000';
    item postcard.sms_outbox;
begin
    assert (select count(*) from postcard.sms_outbox)=1,'mock order must not enqueue';
    job := public.postcard_sms_pull(token);
    assert job->>'action'='prepare' and job->>'to'='01000000000' and job->>'text' like '%/my-postcards/#r=%';
    id := job->>'id';
    assert public.postcard_sms_pull(token) is null;
    perform pg_temp.manage('{"action":"pause","kind":"paid"}');
    assert public.postcard_sms_confirm(token,id,(job->>'lease')::uuid)->>'send'='false';
    assert exists(select from postcard.sms_outbox where state='held' and reason='paused');
    perform pg_temp.manage('{"action":"resume","kind":"paid"}');
    job := public.postcard_sms_pull(token);
    assert public.postcard_sms_confirm(token,id,(job->>'lease')::uuid)->>'send'='true';
    update postcard.sms_outbox set lease_until=now()-interval '1 second';
    retry := public.postcard_sms_pull(token);
    assert retry->>'action'='recover' and not retry ? 'text' and retry->>'journalId'=job->>'journalId';
    assert public.postcard_sms_ack(token,id,(job->>'lease')::uuid,'failed')->>'ok'='false';
    perform public.postcard_sms_ack(token,id,(retry->>'lease')::uuid,'unknown');
    payload := jsonb_build_object('id',id,'action','retry','attempts',2);
    assert pg_temp.manage(payload)->>'__error'='409';
    assert public.postcard_sms_pull(token) is null;
    assert pg_temp.manage(payload||jsonb_build_object('action','check','messageId',mid))->>'ok'='true';
    job := public.postcard_sms_pull(token);
    assert job->>'action'='match' and not job ? 'text';
    perform public.postcard_sms_ack(token,id,(job->>'lease')::uuid,'failed',mid,'3031');
    assert pg_temp.manage(payload)->>'ok'='true';
    assert pg_temp.manage(payload)->>'__error'='409';
    retry := public.postcard_sms_pull(token);
    assert retry->>'action'='retry' and retry->>'journalId'<>job->>'journalId';
    assert public.postcard_sms_confirm(token,id,(retry->>'lease')::uuid)->>'send'='true';
    perform public.postcard_sms_ack(token,id,(retry->>'lease')::uuid,'accepted','M200000000000');
    perform public.postcard_sms_ack(token,id,(retry->>'lease')::uuid,'failed');
    assert exists(select from postcard.sms_outbox where state='accepted' and body is null);
    update postcard.sms_outbox set next_attempt=now();
    job := public.postcard_sms_pull(token);
    assert job->>'action'='receipt';
    perform public.postcard_sms_ack(token,id,(job->>'lease')::uuid,'delivered','M200000000000','4000');
    assert public.postcard_sms_pull(token) is null;
    assert pg_temp.manage(payload||'{"attempts":3}'::jsonb)->>'__error'='409';
    assert (select sum(estimated) from postcard.sms_attempts)=99;
    select * into item from postcard.sms_outbox limit 1;
    perform public.postcard_sms_account(token,10,200);
    assert postcard.sms_budget(item,now(),49.5)='balance';
    update postcard.sms_health set balance_at=now()-interval '20 minutes';
    perform public.postcard_sms_account(token,null,200);
    assert postcard.sms_budget(item,now(),49.5)='balance';
    assert exists(select from postcard.sms_health where balance=10 and balance_failed_at is not null
        and balance_at=now()-interval '20 minutes');
    assert postcard.sms_system()->>'balance' is null and postcard.sms_system()->>'remaining'='200';
    perform public.postcard_sms_account(token,10000,0);
    assert postcard.sms_budget(item,now(),49.5)='quota';
    perform public.postcard_sms_account(token,null,null);
    assert postcard.sms_budget(item,now(),49.5)='quota';
    assert postcard.sms_system()->>'remaining' is null and postcard.sms_system()->'alerts' ? 'account';
    perform public.postcard_sms_account(token,10000,200,2);
    assert postcard.sms_budget(item,now(),49.5)='quota';
    perform public.postcard_sms_account(token,10000,null,null,false);
    assert postcard.sms_budget(item,now(),49.5)='quota';
    perform public.postcard_sms_account(token,10000,null,3,false);
    assert postcard.sms_budget(item,now(),49.5) is null;
    assert postcard.sms_system()->>'remaining' is null and postcard.sms_system()->>'quotaTotal'='3'
        and postcard.sms_system()->>'reservedToday'='2' and not postcard.sms_system()->'alerts' ? 'account';
    update postcard.sms_attempts set estimated=400 where attempt=2;
    assert postcard.sms_budget(item,now(),49.5)='order_cost';
    update postcard.sms_attempts set estimated=1000,order_ref=null where attempt=2;
    assert postcard.sms_budget(item,now(),49.5)='phone_cost';
    update postcard.sms_attempts set estimated=15000,phone_hash='other' where attempt=2;
    assert postcard.sms_budget(item,now(),49.5)='daily_cost';
end $$;
-- A queued order becoming mock must never dispatch. An already accepted receipt
-- still needs a read-only result even after the order is no longer eligible.
insert into postcard.sms_outbox(id,kind,ref,phone,body)
 select postcard.new_token(32),'address',orderid,senderphone,'obsolete' from postcard.orders where paymentprovider='fixture';
insert into postcard.sms_outbox(id,kind,ref,phone,state,message_id,reserved_at)
 select postcard.new_token(32),'shipped',orderid,senderphone,'accepted','M333333333333',now()
 from postcard.orders where paymentprovider='fixture';
update postcard.orders set paymentprovider=' Mock ';
do $$
declare token text := repeat('a',64); job jsonb;
begin
    job := public.postcard_sms_pull(token);
    assert job->>'action'='receipt' and not job ? 'text';
    perform public.postcard_sms_ack(token,job->>'id',(job->>'lease')::uuid,'delivered','M333333333333','4000');
    assert public.postcard_sms_pull(token) is null;
    assert exists(select from postcard.sms_outbox where kind='address' and state='expired');
end $$;
delete from postcard.sms_attempts;
insert into postcard.lookup_challenges values
    ('old','s','01000000000','local',postcard.now_ms()-180000,5,'000000',null),
    ('used','s','01000000000','local',postcard.now_ms(),0,'111111',null),
    ('new','s','01000000000','local',postcard.now_ms(),5,'222222',null);
do $$
declare token text := repeat('a',64); job jsonb; result jsonb;
begin
    job := public.postcard_sms_pull(token);
    assert job->>'text' like '%222222%';
    update postcard.lookup_challenges set remaining=0;
    assert public.postcard_sms_confirm(token,job->>'id',(job->>'lease')::uuid)->>'send'='false';
    assert public.postcard_sms_pull(token) is null;
    assert (select count(*) from postcard.sms_outbox where kind='otp' and state='expired' and body is null)=3;
    update postcard.sms_health set heartbeat=now()-interval '2 minutes 1 second';
    result := public.postcard_request('bridge','POST','/api/lookup/start',
        '{"senderName":"합성","senderPhone":"01099999999"}',null,null,'local');
    assert result->>'smsDelayed'='true' and result ? 'challengeId';
end $$;
rollback;

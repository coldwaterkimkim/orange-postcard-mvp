begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('sms_enabled','1'),('bridge_sha256',postcard.customer_digest('bridge')),
 ('admin_sha256',postcard.customer_digest('admin')),('sms_monitor_sha256',postcard.customer_digest(repeat('d',64)));
insert into postcard.admin_sessions(digest,expiresat) values(postcard.customer_digest(repeat('c',64)),postcard.now_ms()+600000);
create function pg_temp.ops(body jsonb default null) returns jsonb language sql as $$
    select public.postcard_request('bridge',case when body is null then 'GET' else 'POST' end,
        '/api/admin/operations',coalesce(body,'{}'::jsonb),null,repeat('c',64),'local')
$$;
insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
    select gen_random_uuid()::text,postcard.new_token(32),v,'private message','받는분','01011111111','보낸분','01000000000',3900,
           case when v='cancelled' then 'cancelled' else 'paid' end,case when v='mock' then 'mock' else 'fixture' end
    from unnest(array['24','72','7','blocked','unknown','address','mock','cancelled','recent','ship','late']) v;
insert into postcard.address_links(orderid,sharetoken,heldat)
    select orderid,postcard.new_token(32),case when requestid='blocked' then postcard.now_ms() end from postcard.orders;
insert into postcard.order_approvals(orderid,approvedat)
    select orderid,extract(epoch from '2026-06-22 10:00:00+09'::timestamptz)*1000 -
        case requestid when '7' then 604800000 when '72' then 259200000 when 'recent' then 1000 else 86400000 end
    from postcard.orders where requestid<>'unknown';
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat)
    select orderid,'10000','private address','',postcard.now_ms()-case when requestid='late' then 200000000 else 500 end,
        case when requestid='ship' then postcard.now_ms() end
    from postcard.orders where requestid in ('address','ship','late');
do $$
declare
    stamp timestamptz := '2026-06-22 10:00:00+09';
    first_job postcard.sms_outbox;
    last_job postcard.sms_outbox;
    state jsonb;
begin
    perform postcard.schedule_reminders(stamp-interval '1 millisecond');
    perform postcard.schedule_reminders(stamp+interval '8 hours');
    assert not exists(select from postcard.sms_outbox where kind like 'reminder%');
    perform postcard.schedule_reminders(stamp);
    perform postcard.schedule_reminders(stamp);
    assert (select count(*) from postcard.sms_outbox where kind like 'reminder%')=2;
    select * into strict first_job from postcard.sms_outbox where kind='reminder24';
    select * into strict last_job from postcard.sms_outbox where kind='reminder72';
    assert first_job.body like '%/my-postcards/#r=%';
    assert postcard.sms_stop(first_job,stamp) is null;
    assert postcard.sms_stop(last_job,stamp) is null;
    assert postcard.sms_stop(first_job,stamp+interval '8 hours')='quiet';
    assert postcard.sms_stop(first_job,stamp+interval '48 hours')='superseded';
    assert postcard.sms_stop(last_job,stamp+interval '4 days')='superseded';
    update postcard.address_links set heldat=postcard.now_ms() where orderid=first_job.ref;
    assert postcard.sms_stop(first_job,stamp)='blocked';
    update postcard.address_links set heldat=null where orderid=first_job.ref;
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress) values(first_job.ref,'12345','addr','');
    assert postcard.sms_stop(first_job,stamp)='superseded';
    delete from postcard.addresses where orderid=first_job.ref;
    update postcard.orders set status='cancelled' where orderid=first_job.ref;
    assert postcard.sms_stop(first_job,stamp)='ineligible';
    update postcard.orders set status='paid' where orderid=first_job.ref;
    update postcard.sms_outbox set state='delivered',reserved_at=stamp+interval '40 hours' where id=first_job.id;
    perform postcard.schedule_reminders(stamp+interval '48 hours');
    select * into strict last_job from postcard.sms_outbox where kind='reminder72' and ref=first_job.ref;
    assert postcard.sms_stop(last_job,stamp+interval '48 hours')='spacing';
    assert postcard.sms_stop(last_job,stamp+interval '72 hours') is null;
    update postcard.order_approvals p set approvedat=floor(extract(epoch from now())*1000)-
        case requestid when '7' then 604800000 when '72' then 259200000 when 'recent' then 0 else 86400000 end
        from postcard.orders o where o.orderid=p.orderid;
    state := pg_temp.ops();
    assert state#>>'{counts,total}'='9' and state#>>'{counts,waiting}'='3' and state#>>'{counts,review}'='3';
    assert state#>>'{counts,produce}'='2' and state#>>'{counts,ship}'='1' and state#>>'{counts,late}'='1';
    assert state#>>'{counts,over24}'='1' and state#>>'{counts,over72}'='1' and state#>>'{counts,over7}'='1';
    assert state#>>'{counts,today}'='1' and state#>>'{counts,amount}'='3900';
    assert jsonb_array_length(pg_temp.ops('{"filter":"review","offset":0}')->'items')=3;
    assert pg_temp.ops('{"filter":"review","offset":0}')::text not like '%private%';
    assert pg_temp.ops('{"filter":"sms_queued","offset":0}')::text not like '%01000000000%';
    assert pg_temp.ops('{"filter":"unknown","offset":0}')->>'__error'='400';
    assert public.postcard_request('bridge','GET','/api/admin/operations','{}',null,null,'local')->>'__error'='401';
    assert public.postcard_sms_alerts(repeat('d',64)) ? 'worker';
    update postcard.sms_health set heartbeat=now(),balance=100,remaining=1,checked_at=now(),balance_at=now(),remaining_at=now(),expect_remaining=true;
    assert not public.postcard_sms_alerts(repeat('d',64)) ? 'worker';
    assert public.postcard_sms_alerts(repeat('d',64)) ?& array['balance','quota'];
    insert into postcard.lookup_challenges values('slow','s','01000000000','local',postcard.now_ms(),5,'999999',null);
    update postcard.sms_outbox set created_at=now()-interval '30 seconds' where kind='otp';
    assert public.postcard_sms_alerts(repeat('d',64)) ? 'otp';
    begin
        perform public.postcard_sms_alerts('bad');
        raise exception 'Monitor authentication missing';
    exception when insufficient_privilege then null; end;
end $$;
rollback;

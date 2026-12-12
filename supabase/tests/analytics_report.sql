-- Synthetic KST date boundaries, corrections, mock exclusion and reconciliation.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings(key,value) values ('analytics_environment','production'),('sms_enabled','0');
do $$
declare
    base bigint := (extract(epoch from '2026-06-06T00:00:00+09:00'::timestamptz)*1000)::bigint;
    hour_ms bigint := 3600000;
    day jsonb;
    row record;
    uid uuid;
begin
    for row in select * from (values
        ('before',-1,'01000000000','paid','fixture'),
        ('one',0,'01011111111','paid','fixture'),('two',3600000,'01011111111','paid','fixture'),
        ('cancelled',7200000,'01022222222','cancelled','fixture'),('third',82800000,'01033333333','paid','fixture'),
        ('after',86400000,'01044444444','paid','fixture'),('mock',1000,'01011111111','paid','mock'),
        ('mock-space',2000,'01011111111','paid',' MOCK ')) as v(id,ms,phone,state,provider)
    loop
        insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,
            amount,status,paymentprovider,createdat,paymentupdatedat)
        values (row.id,row.id,row.id,'비밀','받는이','01055555555','보내는이',row.phone,3900,row.state,row.provider,base+row.ms,base+row.ms);
        if row.state='paid' then
            insert into postcard.order_approvals(orderid,approvedat) values(row.id,base+row.ms);
            insert into postcard.address_links(orderid,sharetoken) values(row.id,row.id||'-share');
        end if;
    end loop;
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat) values
        ('one','00000','가상','',base+10000),('two','00000','가상','',base+hour_ms+30000);
    insert into postcard.address_events(orderid,revision,kind,at,previousreadyat)
        values ('one',1,'reissue',base+15000,base+10000);
    delete from postcard.addresses where orderid='one';
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat) values
        ('one','00000','가상','',base+20000);
    update postcard.addresses set producedat=readyat+5000,shippedat=readyat+15000;
    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat,replysmsenabled)
        values ('question','question','01011111111','보내는이','비밀문의',base+1000,false);
    insert into postcard.inquiry_replies(inquiryid,body,createdat) values ('question','비밀답변',base+3000);
    insert into postcard.sms_outbox(id,kind,ref,phone,created_at)
        values ('reply','reply','question','01011111111',to_timestamp((base+4000)/1000.0));
    update postcard.sms_outbox set state='delivered',next_attempt=null,reported_at=to_timestamp((base+7000)/1000.0);

    day := postcard.analytics_report('2026-06-06','2026-06-06',base+25*hour_ms);
    assert day->>'time_zone'='Asia/Seoul' and day->>'environment'='production';
    assert day->'sales'='{"paid_orders":3,"revenue_krw":11700,"cancelled_orders":1,"refunded_orders":0,
        "estimated_customers":2,"estimated_repeat_customers":1,"estimated_repeat_rate":0.5}'::jsonb;
    assert day#>'{address_windows,24}'='{"eligible":2,"missing":0,"missing_rate":0}'::jsonb;
    assert day#>'{address_windows,72,missing_rate}'='null'::jsonb;
    assert day#>'{seconds,approval_to_address}'='{"count":2,"median":20,"p90":28}'::jsonb;
    assert day#>>'{seconds,address_to_production,median}'='5';
    assert day#>>'{seconds,production_to_shipment,p90}'='10';
    assert day#>>'{seconds,inquiry_to_answer,median}'='2';
    assert day#>>'{seconds,sms_to_delivery,p90}'='3';
    assert day#>>'{sms,replies_delivered}'='1';
    assert day#>>'{inquiries,answered}'='1';
    assert day#>'{reconciliation,payment_succeeded}'='{"database":3,"recorded":3,"sent":0,"mismatched_keys":0}'::jsonb;
    assert day#>'{reconciliation,order_created}'='{"database":4,"recorded":4,"sent":0,"mismatched_keys":0}'::jsonb;
    assert day#>>'{reconciliation,address_registered,database}'='3';
    assert day#>>'{reconciliation,shipment_registered,database}'='2';
    assert not exists(select from jsonb_each(day->'reconciliation') where value->>'mismatched_keys'<>'0');
    assert day::text !~ '01011111111|가상|보내는이|비밀|order_key|distinct_id';
    assert postcard.analytics_report('2026-06-06','2026-06-06',base+192*hour_ms)#>>'{address_windows,168,missing}'='1';

    -- Equal number of receipts is insufficient. Check amounts and anonymous keys.
    select uuid into uid from postcard.analytics_outbox where event='payment_succeeded' and occurred_ms=base;
    update postcard.analytics_outbox set properties=jsonb_set(properties,'{amount}','1') where uuid=uid;
    day := postcard.analytics_report('2026-06-06','2026-06-06',base+25*hour_ms);
    assert day#>>'{reconciliation,payment_succeeded,mismatched_keys}'='1';
    assert day#>>'{sales,revenue_krw}'='11700';
end $$;
-- Capture disabled. Real orders, unlinked and linked inquiries remain in the
-- operating ledger, mock inquiries stay excluded and no backlog appears on enable.
insert into postcard.settings values ('analytics_worker_sha256',postcard.customer_digest(repeat('f',64)));
update postcard.settings set value='off' where key='analytics_environment';
update postcard.analytics_outbox set next_ms=null,sent_ms=postcard.now_ms() where production;
do $$
declare
    base bigint := (extract(epoch from '2026-06-09T00:00:00+09:00'::timestamptz)*1000)::bigint;
    report jsonb;
    job jsonb;
begin
    insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,
        amount,status,paymentprovider,createdat,paymentupdatedat)
        values ('offline','offline','offline','내용','가','01055555555','나','01011111111',3900,'paid','fixture',base,base);
    insert into postcard.order_approvals(orderid,approvedat) values ('offline',base);
    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat,orderid)
        values ('guest-off','guest-off','01011111111','나','내용',base+1000,null),
               ('live-off','live-off','01011111111','나','내용',base+1000,'offline'),
               ('mock-off','mock-off','01011111111','나','내용',base+1000,'mock');
    insert into postcard.inquiry_replies(inquiryid,body,createdat) values ('guest-off','내용',base+2000);
    insert into postcard.sms_outbox(id,kind,ref,phone,created_at)
        values ('private-sms-id','reply','guest-off','01011111111',to_timestamp((base+3000)/1000.0));
    update postcard.sms_outbox set state='delivered',reported_at=to_timestamp((base+4000)/1000.0) where id='private-sms-id';
    report := postcard.analytics_report('2026-06-09','2026-06-09',base+5000);
    assert report#>>'{sales,paid_orders}'='1';
    assert report#>>'{inquiries,submitted}'='2' and report#>>'{inquiries,answered}'='1';
    assert report#>>'{sms,replies_delivered}'='1';
    assert not exists(select from postcard.analytics_outbox where next_ms is not null or properties::text like '%private-sms-id%');
    assert (select count(distinct properties->>'message_key')=2 from postcard.analytics_outbox where event='sms_queued');
    update postcard.settings set value='production' where key='analytics_environment';
    assert public.postcard_analytics_worker(repeat('f',64),'claim')='null'::jsonb;
    insert into postcard.inquiry_replies(inquiryid,body,createdat) values ('live-off','내용',postcard.now_ms()),('mock-off','내용',postcard.now_ms());
    job := public.postcard_analytics_worker(repeat('f',64),'claim');
    assert job->>'event'='inquiry_answered' and job#>>'{properties,inquiry_key}'=
        (select inquiry_key::text from postcard.analytics_inquiries where inquiryid='live-off');
    assert public.postcard_analytics_worker(repeat('f',64),'claim')='null'::jsonb;
end $$;
set local role anon;
do $$
begin
    begin
        perform postcard.analytics_report('2026-06-06','2026-06-06');
        raise exception 'Business report is not public';
    exception when insufficient_privilege then null; end;
end $$;
rollback;

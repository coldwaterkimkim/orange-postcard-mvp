-- Synthetic orders only, with the authenticated RPC and a local outbox.
begin;
set local plpgsql.check_asserts=on;
set local search_path=pg_catalog,postcard,pg_temp;
insert into settings values ('bridge_sha256',customer_digest('postal-bridge')),
    ('admin_sha256',customer_digest('postal-admin')),('sms_enabled','0'),
    ('worker_sha256',customer_digest(repeat('a',64)));
insert into admin_sessions values (customer_digest('staff'),now_ms()+60000);
insert into lookup_sessions values (customer_digest('owner'),'가상1','01000000001',now_ms()+60000);
insert into orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,
    amount,status,paymentprovider)
    select repeat(i::text,36),repeat(i::text,64),'postal-'||i,'가상','받는분','01000000000','가상'||i,
        '0100000000'||i,3900,'paid','fixture' from generate_series(1,3) i;
insert into order_approvals(orderid,approvedat) select orderid,now_ms()-50000 from orders;
insert into address_links(orderid,sharetoken) select orderid,new_token(32) from orders;
insert into addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat,shippedat)
    select orderid,'00000','가상','','1','2',case when requestid='postal-3' then 3 end from orders;
update settings set value='1' where key='sms_enabled';

create function pg_temp.action(kind text, data jsonb, target text default repeat('1',36), actor text default 'staff')
returns jsonb language sql as $$
    select public.postcard_request('postal-bridge','POST','/api/admin/orders/'||target||'/'||kind,data,null,actor,'fixture')
$$;
create function pg_temp.lookup(route text, ref text default null) returns jsonb language sql as $$
    select public.postcard_request('postal-bridge','GET','/api/lookup/'||route,'{}',ref,'owner','fixture')
$$;
do $$
declare
    target text := repeat('1',36);
    second_id text := repeat('2',36);
    legacy text := repeat('3',36);
    first_num text := '0000000000001';
    corrected text := '0000000000002';
    resent text := '0000000000003';
    ship jsonb := jsonb_build_object('trackingNumber',first_num);
    expected jsonb := jsonb_build_object('expectedTrackingNumber',first_num);
    correction jsonb := expected||jsonb_build_object('trackingNumber',corrected);
    incident jsonb := '{"kind":"lost","reason":"분실","followUp":"확인","requestId":"lost-postal-00001","expectedCount":0}';
    reship jsonb := '{"kind":"reshipped","reason":"분실","followUp":"재발송","requestId":"send-postal-00002","expectedCount":1}';
    result jsonb;
    item sms_outbox;
    job jsonb;
    stamp bigint;
    token text := repeat('a',64);
begin
    assert not has_function_privilege('anon','postcard.postal_due()','EXECUTE');
    assert not has_function_privilege('authenticated','postcard.postal_result(text,text,text,bigint)','EXECUTE');
    assert not has_function_privilege('service_role','postcard.postal_faults()','EXECUTE');
    if to_regrole('postcard_backup_reader') is not null then
        assert has_table_privilege('postcard_backup_reader','postcard.postal_shipments','SELECT');
    end if;
    assert not exists(select from postal_due()) and postal_faults()='{}';
    assert (select stage='shipped' from admin_queue where orderid=legacy);
    assert pg_temp.action('ship',ship,legacy)->>'__error'='409';
    assert pg_temp.action('deliver',expected,legacy)->>'__error'='409';
    assert pg_temp.action('ship',ship,target,null)->>'__error'='401';
    assert pg_temp.action('ship','{}')->>'__error'='400';
    assert pg_temp.action('ship','{"trackingNumber":1234567890123}')->>'__error'='400';
    assert pg_temp.action('ship','{"trackingNumber":"123456789012 " }')->>'__error'='400';
    assert pg_temp.action('ship','{"trackingNumber":"01234567890123"}')->>'__error'='400';
    assert pg_temp.action('ship',ship||'{"addressRevision":1}'::jsonb)->>'__error'='409';
    assert not exists(select from sms_outbox);
    result := pg_temp.action('ship',ship);
    assert result#>>'{order,trackingNumber}'=first_num and result#>>'{order,fulfillmentStatus}'='shipped';
    assert result#>'{order,deliveredAt}'='null' and result#>'{order,lastTrackedAt}'='null';
    assert pg_temp.action('ship',ship)=result;
    assert pg_temp.action('ship',ship,second_id)->>'__error'='409';
    assert (select shippedat is null from addresses where orderid=second_id);
    assert pg_temp.action('ship','{"trackingNumber":"0000000000002"}')->>'__error'='409';
    assert (select count(*)=1 from postal_due() where orderid=target and trackingnumber=first_num);
    assert postal_result(target,first_num,'pending',null);
    assert not exists(select from postal_due());
    assert pg_temp.action('correct-tracking',ship)->>'__error'='400';
    result := pg_temp.action('correct-tracking',correction);
    assert result#>>'{order,trackingNumber}'=corrected and result::text not like '%corrections%';
    assert (select corrections#>>'{0,trackingNumber}'=first_num and
        (corrections#>>'{0,correctedAt}')::bigint>=shippedat from postal_shipments where orderid=target);
    assert pg_temp.action('correct-tracking',correction)->>'__error'='409';
    assert pg_temp.action('deliver',expected)->>'__error'='409';
    assert not postal_result(target,first_num,'delivered',now_ms());
    assert not postal_result(target,corrected,'delivered',1);
    assert not postal_result(target,corrected,'delivered',now_ms()+60000);
    assert not postal_result(target,corrected,'unknown',null);
    assert (select trackingnumber=corrected from postal_due());
    assert pg_temp.lookup('order',target)->>'trackingNumber'=corrected;
    assert pg_temp.lookup('order',target)::text not like '%correctedAt%';
    assert pg_temp.lookup('orders')#>>'{orders,0,trackingNumber}'=corrected;
    assert pg_temp.lookup('inquiry-orders')::text not like '%trackingNumber%';
    assert (select count(*)=1 from sms_outbox);
    select * into strict item from sms_outbox where kind='shipped';
    assert item.phone='01000000001' and item.body=E'[오렌지포스트카드] 엽서를 발송했습니다.\n우편함에 도착하면 다시 안내해 드리겠습니다.\n배송 확인하기\n'||order_sms_link(target);
    assert sms_stop(item,clock_timestamp()) is null;
    job := public.postcard_sms_pull(token);
    assert job->>'text'=item.body;
    assert postal_result(target,corrected,'problem',null);
    assert 'postal_problem'=any(postal_faults()) and not exists(select from postal_due());
    assert not postal_result(target,corrected,'delivered',now_ms());
    assert public.postcard_sms_confirm(token,item.id,(job->>'lease')::uuid)->>'send'='false';
    expected := jsonb_build_object('expectedTrackingNumber',corrected);
    result := pg_temp.action('deliver',expected);
    assert result#>>'{order,fulfillmentStatus}'='delivered' and result#>>'{order,deliveredAt}' like '%Z';
    assert pg_temp.action('deliver',expected)=result;
    assert pg_temp.action('correct-tracking',expected||ship)->>'__error'='409';
    assert postal_faults()='{}';
    assert pg_temp.lookup('order',target)->>'fulfillmentStatus'='delivered';
    assert (select stage='delivered' and not ('total'=any(ops_filters(stage,today))) from ops_orders where orderid=target);
    assert pg_temp.lookup('orders')#>>'{orders,0,deliveredAt}'=result#>>'{order,deliveredAt}';
    result := public.postcard_request('postal-bridge','POST','/api/admin/orders/search',
        jsonb_build_object('filter','delivered','search',corrected),null,'staff','fixture');
    assert result->>'total'='1' and result#>>'{orders,0,trackingNumber}'=corrected;
    assert result#>>'{orders,0,lastTrackedAt}' like '%Z' and result#>>'{counts,delivered}'='1';
    select * into strict item from sms_outbox where kind='arrival';
    assert item.phone='01000000001' and item.body=E'[오렌지포스트카드] 엽서가 받는 분의 우편함에 도착했습니다.\n내 엽서 확인하기\n'
        ||replace(order_sms_link(target),'#r=','?via=arrival#r=');
    perform manage_sms('{"action":"pause","kind":"arrival"}');
    assert sms_stop(item,clock_timestamp())='paused';
    perform manage_sms('{"action":"resume","kind":"arrival"}');
    assert sms_stop(item,clock_timestamp()) is null;
    assert pg_temp.action('incident',incident)#>>'{order,incidents,0,kind}'='lost';
    assert sms_stop(item,clock_timestamp())='superseded';
    assert 'postal_problem'=any(postal_faults());
    assert pg_temp.action('incident',reship)->>'__error'='400';
    reship := reship||jsonb_build_object('trackingNumber',resent);
    result := pg_temp.action('incident',reship);
    assert result#>>'{order,trackingNumber}'=resent and result#>>'{order,fulfillmentStatus}'='shipped';
    assert result#>'{order,deliveredAt}'='null' and result#>'{order,lastTrackedAt}'='null';
    assert pg_temp.action('incident',reship)=result;
    assert (select stage='shipped' from ops_orders where orderid=target);
    assert pg_temp.action('incident',reship||ship)->>'__error'='409';
    assert not postal_result(target,corrected,'delivered',now_ms());
    assert pg_temp.action('deliver',expected)->>'__error'='409';
    assert sms_stop(item,clock_timestamp())='superseded';
    assert (select trackingnumber=resent from postal_due());
    stamp := now_ms();
    assert postal_result(target,resent,'delivered',stamp);
    assert not postal_result(target,resent,'delivered',stamp);
    assert (select deliveredat=stamp from addresses where orderid=target);
    assert (select count(*)=2 from sms_outbox where kind='shipped');
    assert (select count(*)=2 and count(distinct id)=2 from sms_outbox where kind='arrival');
    job := public.postcard_sms_pull(token);
    select * into strict item from sms_outbox where id=job->>'id';
    assert item.kind='arrival' and item.shipment_no=2 and item.body=job->>'text';
    assert public.postcard_sms_confirm(token,item.id,(job->>'lease')::uuid)->>'send'='true';
end $$;

-- Reusing a corrected number on its rightful order does not redirect old replies.
do $$
declare
    target text := repeat('2',36);
    first_id text := repeat('1',36);
    num text := '0000000000001';
    old_stamp bigint := floor(extract(epoch from now())*1000)::bigint;
    returned jsonb := '{"kind":"returned","reason":"반송","followUp":"확인","requestId":"postal-return-001","expectedCount":0}';
begin
    assert pg_temp.action('ship',jsonb_build_object('trackingNumber',num),target)#>>'{order,trackingNumber}'=num;
    assert not postal_result(first_id,num,'delivered',now_ms());
    assert (select count(*)=1 from postal_due() where orderid=target);
    update postal_shipments set shippedat=old_stamp-86400000 where orderid=target;
    assert 'postal_missing'=any(postal_faults());
    for attempt in 1..3 loop
        assert postal_result(target,num,'unavailable',null);
    end loop;
    assert 'postal_outage'=any(postal_faults());
    assert postal_result(target,num,'pending',null);
    assert postal_faults()='{}';
    assert postal_result(target,num,'unavailable',null);
    assert postal_faults()='{}';
    update postal_shipments set lasttrackedat=old_stamp-3599000 where orderid=target;
    assert not exists(select from postal_due());
    update postal_shipments set lasttrackedat=old_stamp-3600000,shippedat=old_stamp-7*86400000 where orderid=target;
    assert (select trackingnumber=num from postal_due());
    assert postal_faults()=array['postal_late'];
    assert pg_temp.action('incident',returned,target)#>>'{order,incidents,0,kind}'='returned';
    assert not postal_result(target,num,'delivered',now_ms());
    assert pg_temp.action('deliver',jsonb_build_object('expectedTrackingNumber',num),target)->>'__error'='409';
    assert not exists(select from postal_due());
    assert postal_faults()=array['postal_problem'];
    assert not exists(select from sms_outbox where ref=target and kind='arrival');
end $$;
rollback;

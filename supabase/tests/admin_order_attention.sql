-- Synthetic local orders only. Use the existing authenticated operations RPC.
begin;
set local plpgsql.check_asserts=on;
insert into postcard.settings values ('bridge_sha256',postcard.customer_digest('fixture')),('admin_sha256',postcard.customer_digest('operator'));
insert into postcard.admin_sessions(digest,expiresat)
    values (postcard.customer_digest(repeat('c',64)),postcard.now_ms()+600000);
create function pg_temp.attention(body jsonb default null) returns jsonb language sql as $$
    select public.postcard_request('fixture',case when body is null then 'GET' else 'POST' end,
        '/api/admin/operations',coalesce(body,'{}'),null,repeat('c',64),'local')
$$;

insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,sendername,senderphone,amount,status,paymentprovider)
    select gen_random_uuid()::text,postcard.new_token(32),n::text,'private note','수신인','01011111111','발신인','01000000000',3900,
        case when n=29 then 'cancelled' when n>=30 then 'paid' else 'pending' end,
        case when n=28 then 'mock' else 'payapp' end
    from generate_series(1,34) n;
insert into postcard.payapp_attempts(orderid,amount,status,mul_no,pay_url,created_at)
    select orderid,amount,case when requestid='1' then 'issuing' else 'waiting' end,
        case when requestid<>'1' then '12345'||requestid end,'https://payapp.kr/private',
        now()-interval '15 minutes'+case requestid when '1' then interval '-1 minute'
            when '27' then interval '1 millisecond' else interval '0' end
    from postcard.orders where requestid::int<=30;
insert into postcard.payapp_attempts(orderid,amount,status,created_at)
    select orderid,amount,'failed',now()-interval '1 hour' from postcard.orders where requestid='27';
insert into postcard.address_links(orderid,sharetoken,heldat)
    select orderid,postcard.new_token(32),case when requestid='33' then postcard.now_ms() end
    from postcard.orders where status='paid';
insert into postcard.order_approvals(orderid,approvedat)
    select orderid,floor(extract(epoch from now())*1000)-172800000 from postcard.orders where status='paid';
insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat,shippedat)
    select orderid,'01234','private address','',approvedat,
        approvedat+86400000+case when requestid='32' then 1 else 0 end,
        case when requestid='34' then approvedat+86401000 end
    from postcard.orders join postcard.order_approvals using(orderid) where requestid::int>=31;

set local role anon;
do $$
declare
    result jsonb;
    page jsonb;
    next_page jsonb;
begin
    assert public.postcard_request('fixture','POST','/api/admin/operations',
        '{"filter":"payment_review","offset":0}',null,null,'local')->>'__error'='401';
    begin
        perform * from postcard.ops_order_attention;
        raise exception 'exposed payment review';
    exception when insufficient_privilege then null; end;
    result := pg_temp.attention();
    assert result->'counts' @> '{"payment_review":26,"ship_late":1,"total":4,"ship":2,"held":1,"amount":0}';
    assert result->'system' ? 'backupStatus';
    page := pg_temp.attention('{"filter":"payment_review","offset":0}')->'items';
    next_page := pg_temp.attention('{"filter":"payment_review","offset":25}')->'items';
    assert jsonb_array_length(page)=25 and jsonb_array_length(next_page)=1;
    assert page#>>'{0,stage}'='payment_issuing' and page#>>'{1,stage}'='payment_waiting';
    assert not (page @> next_page);
    assert not exists(select from jsonb_array_elements(page) item
        where item-array['id','type','amount','day','sequence','stage','createdAt'] <> '{}');
    assert pg_temp.attention('{"filter":"payment_review","offset":-1}')->>'__error'='400';
    assert pg_temp.attention('{"filter":"ship_late","offset":0,"extra":0}')->>'__error'='400';
    page := pg_temp.attention('{"filter":"ship_late","offset":0}')->'items';
    assert jsonb_array_length(page)=1 and page#>>'{0,stage}'='ship_late' and page::text not like '%private%';
    assert jsonb_array_length(pg_temp.attention('{"filter":"ship","offset":0}')->'items')=2;
end $$;
reset role;
update postcard.payapp_attempts set status='failed' where status='issuing';
update postcard.addresses set shippedat=producedat+1000
    where orderid=(select orderid from postcard.orders where requestid='31');
do $$
begin
    assert pg_temp.attention()->'counts' @> '{"payment_review":25,"ship_late":0,"ship":1}';
    assert pg_temp.attention('{"filter":"ship_late","offset":0}')='{"items":[]}'::jsonb;
end $$;
rollback;

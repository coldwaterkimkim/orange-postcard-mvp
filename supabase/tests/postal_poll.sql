begin;
-- Disposable DB only. All transport is local, even when the scheduler is enabled.
insert into postcard.settings values('sms_enabled','1');
create schema vault;
create view vault.decrypted_secrets as select 'postcard_epost_key' as name, 'fixture' as decrypted_secret;
create function extensions.urlencode(varchar) returns text language sql as $$select $1::text$$;
create function extensions.http_get(text,out status int,out content text) language plpgsql as $$
begin
    assert $1 like 'https://openapi.epost.go.kr/%?ServiceKey=fixture&rgist=1000000000003';
    status:=200;
    content:=current_setting('test.xml');
end $$;
do $$
declare
    num text := '1000000000003';
    dispatch bigint := postcard.now_ms()-90000000;
    day_str text:=to_char(to_timestamp(dispatch/1000) at time zone 'Asia/Seoul','YYYY.MM.DD');
    arrived timestamp := date_trunc('minute',now() at time zone 'Asia/Seoul') - interval '15 minutes';
    xml_body text:=format('<response><rgist>%s</rgist><dlvySttus>배달완료</dlvySttus>
      <row><dlvyDate>%s</dlvyDate><dlvyTime>%s</dlvyTime><processSttus>접수</processSttus></row>
      <row><dlvyDate>%s</dlvyDate><dlvyTime>%s</dlvyTime><processSttus>배달완료</processSttus></row></response>',
      num, day_str,to_char(to_timestamp(dispatch/1000) at time zone 'Asia/Seoul','HH24:MI'),
      to_char(arrived,'YYYY.MM.DD'),to_char(arrived,'HH24:MI'));
    invalid text;
begin
    assert not has_function_privilege('anon','postcard.poll_postal()','execute');
    foreach invalid in array array['<xml>',null,'<!DOCTYPE x>'||xml_body,replace(xml_body,num,'1000000000004'),
        replace(xml_body,'접수','배달준비'),replace(xml_body,'배달완료','미배달완료')] loop
        assert (postcard.read_postal(invalid,num,dispatch)).outcome='unavailable';
    end loop;
    assert (postcard.read_postal(replace(xml_body,'배달완료','반송완료'),num,dispatch)).outcome='problem';
    assert (postcard.read_postal(replace(xml_body,'배달완료','배달준비'),num,dispatch)).outcome='pending';
    assert (postcard.read_postal(xml_body,num,dispatch)).at_ms=extract(epoch from arrived at time zone 'Asia/Seoul')*1000;
    insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,
      sendername,senderphone,amount,status,paymentprovider)
      values('carrier',postcard.new_token(32),'carrier','test','R','01000000001','S','01000000002',3900,'paid','payapp');
    insert into postcard.address_links(orderid,sharetoken) values('carrier',postcard.new_token(32));
    insert into postcard.order_approvals(orderid,approvedat) values('carrier',dispatch-1000);
    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress,readyat,producedat,shippedat)
      values ('carrier','00000','test','',dispatch-200,dispatch-100,dispatch);
    insert into postcard.postal_shipments(orderid,shipment_no,trackingnumber,shippedat) values('carrier',1,num,dispatch);
    assert postcard.poll_postal()=0;
    insert into postcard.settings values ('sms_monitor_sha256',postcard.customer_digest(repeat('a',64)));
    assert not ((public.postcard_sms_monitor(repeat('a',64))->'faults') ?| array['postal_missing','postal_outage']);
    insert into postcard.settings(key,value) values('postal_poll_enabled','1') on conflict(key) do update set value='1';
    assert (public.postcard_sms_monitor(repeat('a',64))->'faults') ?& array['postal_missing','postal_outage'];
    perform set_config('test.xml',replace(xml_body,'배달완료','배달준비'),true);
    assert postcard.poll_postal()=1;
    assert postcard.poll_postal()=0;
    assert (select registered and deliveredat is null from postcard.postal_shipments where orderid='carrier');
    update postcard.postal_shipments set lasttrackedat=dispatch where orderid='carrier';
    perform set_config('test.xml',xml_body,true);
    assert postcard.poll_postal()=1;
    assert postcard.poll_postal()=0;
    assert (select deliveredat is not null from postcard.addresses where orderid='carrier');
    assert (select count(*)=1 from postcard.sms_outbox where kind='arrival' and ref='carrier');
end $$;
rollback;

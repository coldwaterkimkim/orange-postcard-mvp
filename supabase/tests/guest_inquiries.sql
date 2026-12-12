-- Isolated fixtures exercise the public bridge as the web role; no transport runs here.
begin;
set local plpgsql.check_asserts = on;
insert into postcard.settings values
    ('bridge_sha256',postcard.customer_digest('bridge')),('admin_sha256',postcard.customer_digest('admin')),('sms_enabled','1');
insert into postcard.lookup_sessions values
    (postcard.customer_digest(repeat('a',64)),'고객','01022222222',postcard.now_ms()+1800000),
    (postcard.customer_digest(repeat('b',64)),'고객','01033333333',postcard.now_ms()+1800000),
    (postcard.customer_digest(repeat('c',64)),'다른이','01022222222',postcard.now_ms()+1800000),
    (postcard.customer_digest(repeat('e',64)),'고객','01022222222',postcard.now_ms()-1);
insert into postcard.admin_sessions values (postcard.customer_digest(repeat('d',64)),postcard.now_ms()+1800000);

create function pg_temp.rpc(m text,r text,b jsonb default '{}',s text default null,peer text default 'peer1',bearer text default null)
returns jsonb language sql as $$ select public.postcard_request('bridge',m,'/api/' || r,b,bearer,s,peer) $$;
create temporary table guest_ids(label text primary key,id text);
grant select,insert on guest_ids to anon;

do $$ begin
    assert not has_table_privilege('anon','postcard.guest_inquiry_submissions','SELECT');
    assert not has_function_privilege('anon','postcard.submit_guest_inquiry(jsonb,text,text)','EXECUTE');
end $$;

set local role anon;
do $$
declare
    payload jsonb := '{"senderName":" 고객 ","senderPhone":"01022222222","body":"상품 질문","requestId":"guest-request-0001"}';
    saved jsonb;
    detail jsonb;
    id text;
    another text;
    authenticated text;
    owner text := repeat('a',64);
    admin text := repeat('d',64);
begin
    assert pg_temp.rpc('POST','inquiries',payload || '{"orderId":null}')->>'__error'='400', 'Guest cannot attach an order';
    assert pg_temp.rpc('POST','inquiries',payload || '{"replySmsEnabled":true}')->>'__error'='400', 'Cannot opt in while submitting';
    assert pg_temp.rpc('POST','inquiries',payload || '{"senderPhone":"010"}')->>'__error'='400';
    saved := pg_temp.rpc('POST','inquiries',payload);
    id := saved->>'id';
    assert id ~ '^[a-f0-9-]{36}$' and saved=jsonb_build_object('id',id), 'Receipt contains only opaque ID';
    assert pg_temp.rpc('POST','inquiries',payload)=saved, 'Guest retries are idempotent';
    assert pg_temp.rpc('POST','inquiries',payload || '{"body":"다른 문의"}')->>'__error'='409';
    another := pg_temp.rpc('POST','inquiries',payload || '{"requestId":"guest-request-0002"}')->>'id';
    authenticated := pg_temp.rpc('POST','lookup/inquiries','{"requestId":"verified-request-1","body":"기존 방식","orderId":null}',owner)->>'id';
    insert into guest_ids values ('guest',id),('another',another),('verified',authenticated);

    assert pg_temp.rpc('GET','lookup/inquiries')->>'__error'='401';
    assert pg_temp.rpc('GET','lookup/inquiries/' || id)->>'__error'='401';
    assert pg_temp.rpc('GET','lookup/inquiries/' || id,'{}',null,'peer1',repeat('1',64))->>'__error'='401', 'Bearer grants no guest read';
    assert pg_temp.rpc('GET','lookup/inquiries/' || id,'{}',repeat('b',64))->>'__error'='404';
    detail := pg_temp.rpc('GET','lookup/inquiries/' || id,'{}',owner)->'inquiry';
    assert detail->>'body'='상품 질문' and detail->'replySmsEnabled'='false'::jsonb and not (detail ? 'notificationStatus');
    assert pg_temp.rpc('GET','lookup/inquiries/' || authenticated,'{}',owner)#>'{inquiry,replySmsEnabled}'='true'::jsonb;
    assert pg_temp.rpc('GET','admin/inquiries/' || id,'{}',admin)#>>'{inquiry,notificationStatus}'='unverified';
    assert pg_temp.rpc('GET','admin/inquiries/' || authenticated,'{}',admin)#>'{inquiry,notificationStatus}'='null'::jsonb;
    assert exists(select from jsonb_array_elements(pg_temp.rpc('GET','admin/inquiries','{}',admin)->'inquiries') as x
                   where x->>'id'=id and x->>'notificationStatus'='unverified');
    detail := pg_temp.rpc('POST','admin/inquiries/' || id || '/answer','{"body":"안내 답변"}',admin)->'inquiry';
    assert detail->>'notificationStatus'='unverified' and detail#>>'{reply,body}'='안내 답변';
    assert pg_temp.rpc('POST','admin/inquiries/' || id || '/notify','{}',admin)#>>'{inquiry,notificationStatus}'='unverified';
    assert pg_temp.rpc('GET','lookup/inquiries/' || id,'{}',owner)#>>'{inquiry,reply,body}'='안내 답변';
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications')->>'__error'='401';
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications','{}',repeat('e',64))->>'__error'='401';
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications','{}',repeat('c',64))->>'__error'='404';
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications','{}',repeat('b',64))->>'__error'='404';
end $$;
reset role;
do $$ begin
    assert not exists(select from postcard.sms_outbox), 'Guest submission, reads, answers and retries sent a text';
    assert not exists(select from postcard.lookup_challenges), 'Submission issued an OTP';
    assert (select count(*) from postcard.guest_inquiry_submissions)=2, 'Only distinct guest submissions count';
end $$;

set local role anon;
do $$
declare
    id text := (select g.id from guest_ids g where label='guest');
    another text := (select g.id from guest_ids g where label='another');
    owner text := repeat('a',64);
    admin text := repeat('d',64);
begin
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications','{}',owner)='{"ok":true}'::jsonb;
    assert pg_temp.rpc('POST','lookup/inquiries/' || id || '/notifications','{}',owner)='{"ok":true}'::jsonb;
    assert pg_temp.rpc('GET','admin/inquiries/' || id,'{}',admin)#>>'{inquiry,notificationStatus}'='sent';
    assert pg_temp.rpc('GET','lookup/inquiries/' || another,'{}',owner)#>'{inquiry,replySmsEnabled}'='false'::jsonb,
        'Only the selected inquiry was enrolled';
    assert pg_temp.rpc('POST','lookup/inquiries/' || another || '/notifications','{}',owner)='{"ok":true}'::jsonb;
    assert pg_temp.rpc('POST','admin/inquiries/' || another || '/answer','{"body":"두 번째 답변"}',admin)#>>'{inquiry,notificationStatus}'='sent';
    assert pg_temp.rpc('POST','admin/inquiries/' || another || '/notify','{}',admin)#>>'{inquiry,notificationStatus}'='sent';
    assert pg_temp.rpc('POST','inquiries','{"senderName":"고객","senderPhone":"01022222222","body":"상품 질문","requestId":"guest-request-0001"}')=jsonb_build_object('id',id);
    assert pg_temp.rpc('GET','lookup/inquiries/' || id,'{}',owner)#>'{inquiry,replySmsEnabled}'='true'::jsonb, 'Retry preserved enrollment';
end $$;
reset role;
do $$ begin
    assert (select count(*) from postcard.sms_outbox)=2;
    assert not exists(select from postcard.sms_outbox q where q.kind<>'reply' or q.phone<>'01022222222'
        or q.body <> E'[오렌지포스트카드] 남겨주신 문의에 답변이 등록되었습니다.\n답변 확인하기 https://orangepostcard.vercel.app/inquiries/?via=sms#' || q.ref);
end $$;

set local role anon;
do $$
declare
    payload jsonb := '{"senderName":"질문자","senderPhone":"01010000000","body":"질문"}';
    numbered jsonb;
    first jsonb;
begin
    for i in 1..5 loop
        numbered := payload || jsonb_build_object('requestId','phone-cap-000000'||i);
        if i=1 then first := numbered; end if;
        assert pg_temp.rpc('POST','inquiries',numbered,null,'peer-a')->>'id' is not null;
    end loop;
    assert pg_temp.rpc('POST','inquiries',payload || '{"requestId":"phone-cap-000006"}',null,'peer-b')->>'__error'='429';
    assert pg_temp.rpc('POST','inquiries',first,null,'peer-a')->>'id' is not null, 'Retry at capacity';
    for i in 1..20 loop
        numbered := payload || jsonb_build_object('senderPhone','0102000'||lpad(i::text,4,'0'),'requestId','peer-cap-0000000'||i);
        assert pg_temp.rpc('POST','inquiries',numbered,null,'peer-c')->>'id' is not null;
    end loop;
    assert pg_temp.rpc('POST','inquiries',payload || '{"senderPhone":"01022220000","requestId":"peer-cap-00000021"}',null,'peer-c')->>'__error'='429';
    assert pg_temp.rpc('POST','inquiries',payload || '{"senderPhone":"01022220000","requestId":"peer-cap-00000021"}',null,'peer-d')->>'id' is not null;
end $$;
reset role;
rollback;

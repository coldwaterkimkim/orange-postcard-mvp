-- These tables and functions live in the private postcard schema. The Vercel
-- bridge calls the service-only dispatcher; neither sessions nor OTPs are public.
create table if not exists postcard.admin_sessions (
    digest text primary key, expiresat bigint not null
);
create table if not exists postcard.admin_login_limit (
    singleton boolean primary key default true check (singleton),
    since bigint not null, failures integer not null
);
alter table postcard.admin_sessions enable row level security;
alter table postcard.admin_login_limit enable row level security;

create or replace function postcard.customer_digest(value text) returns text
language sql immutable strict set search_path = pg_catalog as $$
    select encode(sha256(convert_to(value, 'UTF8')), 'hex')
$$;

create or replace function postcard.require_admin(session_token text) returns void
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
begin
    if not exists (select 1 from settings where key = 'admin_sha256' and value ~ '^[a-f0-9]{64}$') then
        raise exception '503:관리자 인증을 설정해 주세요.';
    end if;
    if not exists (
        select 1 from admin_sessions
        where digest = customer_digest(session_token) and expiresat > now_ms()
    ) then
        raise exception '401:관리자 로그인이 필요해요.';
    end if;
end
$$;

create or replace function postcard.customer_fields(body jsonb, allowed text[]) returns void
language plpgsql set search_path = pg_catalog as $$
begin
    if jsonb_typeof(body) is distinct from 'object' or (body - allowed) <> '{}'::jsonb then
        raise exception '400:요청 항목을 확인해 주세요.';
    end if;
end
$$;

-- Preserve paragraph breaks, trim outside whitespace, and reject control
-- characters (including isolated carriage returns) in the original input.
create or replace function postcard.customer_message(input jsonb) returns text
language plpgsql set search_path = pg_catalog as $$
declare
    normalized text := replace(input #>> '{}', E'\r\n', E'\n');
    clean text := regexp_replace(normalized, '^[[:space:]]+|[[:space:]]+$', '', 'g');
begin
    if jsonb_typeof(input) is distinct from 'string' or clean = ''
       or replace(normalized, E'\n', '') ~ U&'[[:cntrl:]\2028\2029]' then
        raise exception '400:입력한 내용을 확인해 주세요.';
    end if;
    return clean;
end
$$;

create or replace function postcard.inquiry_preview(body text) returns text
language plpgsql immutable strict set search_path = pg_catalog as $$
declare
    first_line text := split_part(body, E'\n', 1);
    ending text[];
begin
    -- Ignore decimal points. Include punctuation and closing quotes in the
    -- first sentence even when it is longer than the no-punctuation fallback.
    ending := regexp_match(first_line, $re$^((?:[0-9]+\.[0-9]+|[^.!?。！？…])*[.!?。！？…]+[)”’」』】〉》"']*)$re$);
    return coalesce(ending[1], left(first_line, 80));
end
$$;

create or replace function postcard.customer_login(payload jsonb, old_token text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    current_ms bigint := now_ms();
    expected text;
    budget admin_login_limit%rowtype;
    new_session text;
begin
    perform customer_fields(payload, array['password']);
    select value into expected from settings where key = 'admin_sha256';
    if expected is null or expected !~ '^[a-f0-9]{64}$' then
        raise exception '503:관리자 인증을 설정해 주세요.';
    end if;
    insert into admin_login_limit(singleton, since, failures) values (true, current_ms, 0)
        on conflict (singleton) do nothing;
    select * into strict budget from admin_login_limit where singleton for update;
    if budget.since <= current_ms - 300000 then
        update admin_login_limit set since = current_ms, failures = 0 where singleton;
        budget.failures := 0;
    end if;
    if budget.failures >= 10 then
        raise exception '429:잠시 뒤 다시 시도해 주세요.';
    end if;
    if jsonb_typeof(payload->'password') is distinct from 'string'
        or customer_digest(payload->>'password') is distinct from expected then
        update admin_login_limit set failures = failures + 1 where singleton;
        -- The count must commit on an invalid password.
        return jsonb_build_object('__error', 401, 'message', '관리자 비밀번호를 확인해 주세요.');
    end if;
    update admin_login_limit set failures = 0 where singleton;
    delete from admin_sessions where expiresat <= current_ms or digest = customer_digest(old_token);
    new_session := new_token(32);
    insert into admin_sessions(digest,expiresat) values (customer_digest(new_session), current_ms + 3600000);
    return jsonb_build_object('ok', true, '__session', new_session);
end
$$;

create or replace function postcard.lookup_start(payload jsonb, request_peer text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    current_ms bigint := now_ms();
    sender_name text := btrim(payload->>'senderName');
    phone text := payload->>'senderPhone';
    allowed_phone text := (select value from settings where key = 'test_phone');
    challenge_id text := new_token(24);
    random_value integer;
begin
    perform customer_fields(payload, array['senderName', 'senderPhone']);
    if jsonb_typeof(payload->'senderName') is distinct from 'string' or sender_name = ''
        or length(payload->>'senderName') > 80 or sender_name collate "C" !~ '^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z ]+$' then
        raise exception '400:이름을 확인해 주세요.';
    end if;
    if jsonb_typeof(payload->'senderPhone') is distinct from 'string' or phone !~ '^010[0-9]{8}$' then
        raise exception '400:연락처를 확인해 주세요.';
    end if;
    if allowed_phone is null or phone <> allowed_phone then
        raise exception '403:리허설용 전화번호를 확인해 주세요.';
    end if;
    -- Serialize admission per phone and peer, so simultaneous starts cannot
    -- bypass either limit or leave two usable codes.
    perform pg_advisory_xact_lock(35019, hashtext(phone));
    perform pg_advisory_xact_lock(35020, hashtext(request_peer));
    if exists (select 1 from lookup_challenges where senderphone = phone and issuedat > current_ms - 60000)
       or (select count(*) from lookup_challenges where senderphone = phone and issuedat > current_ms - 3600000) >= 5
       or (select count(*) from lookup_challenges where peer = request_peer and issuedat > current_ms - 3600000) >= 30 then
        raise exception '429:요청이 많아요. 잠시 뒤 다시 시도해 주세요.';
    end if;
    delete from lookup_challenges where issuedat <= current_ms - 3600000;
    delete from lookup_sessions where expiresat <= current_ms;
    update lookup_challenges set remaining = 0 where senderphone = phone and remaining > 0;
    -- Rejection sampling from 24 random bits gives each six-digit code equal probability.
    loop
        random_value := ('x' || new_token(3))::bit(24)::integer;
        exit when random_value < 16000000;
    end loop;
    insert into lookup_challenges(id,sendername,senderphone,peer,issuedat,remaining,code,fromphone)
        values (challenge_id,sender_name,phone,request_peer,current_ms,5,
                lpad((random_value % 1000000)::text,6,'0'),allowed_phone);
    return jsonb_build_object('challengeId', challenge_id);
end
$$;

create or replace function postcard.lookup_verify(payload jsonb, request_peer text, old_token text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    current_ms bigint := now_ms();
    challenge lookup_challenges%rowtype;
    new_session text;
begin
    perform customer_fields(payload, array['challengeId','code']);
    if jsonb_typeof(payload->'challengeId') is distinct from 'string' or payload->>'challengeId' !~ '^[a-f0-9]{48}$'
        or jsonb_typeof(payload->'code') is distinct from 'string' or payload->>'code' !~ '^[0-9]{6}$' then
        raise exception '400:인증번호를 확인해 주세요.';
    end if;
    delete from lookup_verify_limits where since <= current_ms - 600000;
    insert into lookup_verify_limits(peer,since,attempts) values (request_peer,current_ms,1)
        on conflict (peer) do update set attempts = lookup_verify_limits.attempts + 1
        where lookup_verify_limits.attempts < 30;
    if not found then raise exception '429:요청이 많아요. 잠시 뒤 다시 시도해 주세요.'; end if;
    select * into challenge from lookup_challenges
        where id = payload->>'challengeId' and remaining > 0 and issuedat > current_ms - 180000
          and senderphone = (select value from settings where key = 'test_phone') for update;
    if not found or customer_digest(challenge.code) is distinct from customer_digest(payload->>'code') then
        update lookup_challenges set remaining = remaining - 1 where id = challenge.id;
        return jsonb_build_object('__error', 401, 'message', '인증번호가 다르거나 만료됐어요.');
    end if;
    update lookup_challenges set remaining = 0 where id = challenge.id;
    delete from lookup_sessions where digest = customer_digest(old_token);
    new_session := new_token(32);
    insert into lookup_sessions(digest,sendername,senderphone,expiresat)
        values (customer_digest(new_session),challenge.sendername,challenge.senderphone,current_ms + 1800000);
    return jsonb_build_object('ok', true, '__session', new_session);
end
$$;

create or replace view postcard.customer_orders with (security_invoker=true) as
    select o.orderid, o.orderordinal, o.status, o.sendername, o.senderphone, o.ownertoken,
           a.orderid is not null as registered, p.day, p.sequence,
           approval.approvedat, approval.id as approvalid,
           postcard.fulfillment_status(o.status, a.orderid is not null, a.producedat, a.shippedat) as fulfillment,
           jsonb_build_object('orderId',o.orderid,'receiverName',o.receivername) ||
               case when p.day is null then '{}'::jsonb else jsonb_build_object(
                   'postcardNumber',jsonb_build_object('day',p.day,'sequence',p.sequence)) end as summary
    from postcard.orders o
    left join postcard.addresses a on a.orderid = o.orderid
    left join postcard.order_approvals approval on approval.orderid = o.orderid
    left join postcard.postcard_numbers p on p.orderid = o.orderid;

create or replace function postcard.inquiry_detail(inquiry_id text, actor_name text, actor_phone text, as_admin boolean)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    row_inquiry inquiries%rowtype;
    row_reply inquiry_replies%rowtype;
    linked jsonb;
    result jsonb;
begin
    select * into row_inquiry from inquiries
        where id = inquiry_id and (as_admin or (sendername = actor_name and senderphone = actor_phone));
    if not found then raise exception '404:문의를 찾을 수 없어요.'; end if;
    if row_inquiry.orderid is not null then
        perform settle_due();
        select summary || jsonb_build_object('status',status,'fulfillmentStatus',fulfillment)
            into linked from customer_orders
            where orderid = row_inquiry.orderid and senderphone = row_inquiry.senderphone
                and sendername = row_inquiry.sendername;
    end if;
    select * into row_reply from inquiry_replies where inquiryid = inquiry_id;
    result := jsonb_build_object('id',inquiry_id,'status',row_inquiry.status,'body',row_inquiry.body,
             'createdAt',iso_ms(row_inquiry.createdat),'relatedOrder',linked,
             'reply',case when row_reply.inquiryid is not null then
                jsonb_build_object('body',row_reply.body,'createdAt',iso_ms(row_reply.createdat)) end);
    if as_admin then
        result := result || jsonb_build_object('senderName',row_inquiry.sendername,'senderPhone',row_inquiry.senderphone,
            'notificationStatus',row_reply.notificationstatus);
    end if;
    return jsonb_build_object('inquiry',result);
end
$$;

create or replace function postcard.create_inquiry(payload jsonb, actor_name text, actor_phone text, request_origin text)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    message text;
    request_id text := payload->>'requestId';
    order_id text := lower(payload->>'orderId');
    new_id text;
    prior inquiries%rowtype;
begin
    perform customer_fields(payload, array['requestId','orderId','body']);
    if jsonb_typeof(payload->'requestId') is distinct from 'string' or request_id !~ '^[A-Za-z0-9_-]{16,128}$' then
        raise exception '400:문의 요청 번호를 확인해 주세요.';
    end if;
    if not (payload ? 'orderId') or (payload->'orderId' <> 'null'::jsonb and
        (jsonb_typeof(payload->'orderId') <> 'string' or order_id !~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$')) then
        raise exception '400:관련 주문을 확인해 주세요.';
    end if;
    message := customer_message(payload->'body');
    if order_id is not null and not exists (
        select 1 from orders where orderid = order_id and sendername = actor_name and senderphone = actor_phone
    ) then raise exception '404:연결할 주문을 찾을 수 없어요.'; end if;

    insert into inquiries(id,requestid,senderphone,sendername,body,orderid,createdat,origin)
        values (gen_random_uuid()::text,request_id,actor_phone,actor_name,message,order_id,now_ms(),request_origin)
        on conflict (requestid) do nothing returning id into new_id;
    if not found then
        select * into strict prior from inquiries where requestid = request_id;
        if prior.senderphone <> actor_phone or prior.sendername <> actor_name
            or prior.body <> message or prior.orderid is distinct from order_id then
            raise exception '409:이미 사용한 문의 요청 번호예요.';
        end if;
        new_id := prior.id;
    end if;
    return jsonb_build_object('id',new_id);
end
$$;

create or replace function postcard.answer_inquiry(inquiry_id text, action text, payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    item inquiries%rowtype;
    reply inquiry_replies%rowtype;
    message text;
begin
    if action = 'answer' then
        perform customer_fields(payload,array['body']);
        message := customer_message(payload->'body');
    else
        perform customer_fields(payload,array[]::text[]);
    end if;
    -- A single row lock orders answer/answer, answer/notify and notify/notify.
    select * into item from inquiries where id = inquiry_id for update;
    if not found then raise exception '404:문의를 찾을 수 없어요.'; end if;
    select * into reply from inquiry_replies where inquiryid = inquiry_id;
    if not found then
        if action <> 'answer' then raise exception '409:답변을 먼저 등록해 주세요.'; end if;
        insert into inquiry_replies(inquiryid,body,createdat) values (inquiry_id,message,now_ms()) returning * into reply;
        update inquiries set status = 'answered' where id = inquiry_id;
    elsif action = 'answer' and reply.body <> message then
        raise exception '409:이미 다른 답변이 등록됐어요.';
    end if;
    if reply.notificationstatus = 'pending' or (action = 'notify' and reply.notificationstatus = 'failed') then
        begin
            insert into inquiry_answer_messages(inquiryid,phone,fromphone,createdat)
                values (inquiry_id,item.senderphone,(select value from settings where key='test_phone'),now_ms())
                on conflict (inquiryid) do nothing;
            -- This status means a durable SMS event was recorded. The outbox
            -- tracks the iMac transport and delivery separately.
            update inquiry_replies set notificationstatus = 'sent' where inquiryid = inquiry_id;
        exception when others then
            update inquiry_replies set notificationstatus = 'failed' where inquiryid = inquiry_id;
        end;
    end if;
    return inquiry_detail(inquiry_id,null,null,true);
end
$$;

create or replace function postcard.customer_request(method text, route text, payload jsonb, session_token text, peer text, origin text)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    actor lookup_sessions%rowtype;
    items jsonb;
    match text[];
begin
    if method = 'POST' and route = '/api/admin/login' then return customer_login(payload,session_token); end if;
    if route like '/api/admin/%' then
        perform require_admin(session_token);
        if method = 'POST' and route = '/api/admin/logout' then
            perform customer_fields(payload,array[]::text[]);
            delete from admin_sessions where digest = customer_digest(session_token);
            return jsonb_build_object('ok', true, '__session', null);
        elsif method = 'GET' and route = '/api/admin/inquiries' then
            select jsonb_agg(jsonb_build_object('id',i.id,'status',i.status,'preview',inquiry_preview(i.body),
                    'createdAt',iso_ms(i.createdat),'senderName',i.sendername,'notificationStatus',r.notificationstatus)
                order by (i.status = 'pending') desc,
                    case when i.status = 'pending' then i.createdat end asc,
                    r.createdat desc nulls last, i.inquiryordinal asc) into items
            from inquiries i left join inquiry_replies r on r.inquiryid = i.id;
            return jsonb_build_object('inquiries',coalesce(items,'[]'::jsonb));
        end if;
        match := regexp_match(route,'^/api/admin/inquiries/([a-f0-9-]{36})(?:/(answer|notify))?$');
        if match is not null then
            if method = 'GET' and match[2] is null then return inquiry_detail(match[1],null,null,true); end if;
            if method = 'POST' and match[2] is not null then return answer_inquiry(match[1],match[2],payload); end if;
        end if;
        raise exception '404:요청 경로를 확인해 주세요.';
    end if;
    if method = 'POST' then
        case route
        when '/api/lookup/start' then return lookup_start(payload,peer);
        when '/api/lookup/verify' then return lookup_verify(payload,peer,session_token);
        when '/api/lookup/logout' then
            perform customer_fields(payload,array[]::text[]);
            delete from lookup_sessions where digest = customer_digest(session_token);
            return jsonb_build_object('ok', true, '__session', null);
        else null;
        end case;
    end if;
    select * into actor from lookup_sessions where digest = customer_digest(session_token) and expiresat > now_ms();
    if not found then raise exception '401:휴대전화 인증이 필요해요.'; end if;
    if method = 'GET' and route in ('/api/lookup/orders', '/api/lookup/inquiry-orders') then
        perform settle_due();
        if route = '/api/lookup/orders' then
            select jsonb_agg(c.summary || jsonb_build_object('ownerToken',c.ownertoken,'addressRegistered',c.registered,
                    'fulfillmentStatus',c.fulfillment)
                order by coalesce(c.day, to_char(to_timestamp(c.approvedat / 1000.0) at time zone 'Asia/Seoul','YYYY-MM-DD')) desc nulls last,
                    c.approvedat desc nulls last, c.approvalid desc nulls last, c.sequence desc nulls last, c.orderordinal desc) into items
            from customer_orders c where c.status = 'paid' and c.senderphone = actor.senderphone and c.sendername = actor.sendername;
        else
            select jsonb_agg(c.summary || jsonb_build_object('status',c.status) order by c.orderordinal desc) into items
            from customer_orders c where c.senderphone = actor.senderphone and c.sendername = actor.sendername;
        end if;
        return jsonb_build_object('orders',coalesce(items,'[]'::jsonb));
    end if;
    if route = '/api/lookup/inquiries' then
        if method = 'POST' then return create_inquiry(payload,actor.sendername,actor.senderphone,origin); end if;
        if method = 'GET' then
            select jsonb_agg(jsonb_build_object('id',i.id,'status',i.status,'preview',inquiry_preview(i.body),
                'createdAt',iso_ms(i.createdat)) order by i.createdat desc,i.inquiryordinal desc)
                into items from inquiries i where i.senderphone = actor.senderphone and i.sendername = actor.sendername;
            return jsonb_build_object('inquiries',coalesce(items,'[]'::jsonb));
        end if;
    end if;
    match := regexp_match(route,'^/api/lookup/inquiries/([a-f0-9-]{36})$');
    if method = 'GET' and match is not null then return inquiry_detail(match[1],actor.sendername,actor.senderphone,false); end if;
    raise exception '404:요청 경로를 확인해 주세요.';
end
$$;

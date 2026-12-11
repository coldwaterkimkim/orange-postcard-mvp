-- Every earlier inquiry was submitted from an OTP-verified session.
alter table postcard.inquiries add column replysmsenabled boolean not null default true;
create table postcard.guest_inquiry_submissions(
    phone text not null, peerhash text not null, submittedat bigint not null
);
create index guest_inquiry_phone on postcard.guest_inquiry_submissions(phone,submittedat);
create index guest_inquiry_peer on postcard.guest_inquiry_submissions(peerhash,submittedat);
create index guest_inquiry_time on postcard.guest_inquiry_submissions(submittedat);
alter table postcard.guest_inquiry_submissions enable row level security;
revoke all on postcard.guest_inquiry_submissions from public,anon,authenticated,service_role;

create function postcard.submit_inquiry(payload jsonb, actor_name text, actor_phone text,
    request_origin text, guest_peer text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    message text;
    request_id text := payload->>'requestId';
    order_id text := lower(payload->>'orderId');
    prior inquiries%rowtype;
    new_id text;
    stamp bigint;
    peer_hash text;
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
    if order_id is not null and (guest_peer is not null or not exists (
        select from orders where orderid=order_id and sendername=actor_name and senderphone=actor_phone
    )) then raise exception '404:연결할 주문을 찾을 수 없어요.'; end if;

    -- Retries share a request lock across guest and authenticated entrances.
    perform pg_advisory_xact_lock(35201,hashtext(request_id));
    select * into prior from inquiries where requestid=request_id;
    if found then
        if (prior.sendername,prior.senderphone,prior.body,prior.orderid) is distinct from
            (actor_name,actor_phone,message,order_id) then raise exception '409:이미 사용한 문의 요청 번호예요.'; end if;
        return jsonb_build_object('id',prior.id);
    end if;
    if guest_peer is not null then
        peer_hash := customer_digest(guest_peer);
        perform pg_advisory_xact_lock(35202,hashtext(actor_phone));
        perform pg_advisory_xact_lock(35203,hashtext(peer_hash));
        stamp := now_ms();
        delete from guest_inquiry_submissions where submittedat<=stamp-3600000;
        if (select count(*) from guest_inquiry_submissions where phone=actor_phone)>=5 or
           (select count(*) from guest_inquiry_submissions where peerhash=peer_hash)>=20 then
            raise exception '429:요청이 많아요. 잠시 뒤 다시 시도해 주세요.';
        end if;
        insert into guest_inquiry_submissions values(actor_phone,peer_hash,stamp);
    end if;
    insert into inquiries(id,requestid,senderphone,sendername,body,orderid,createdat,origin,replysmsenabled)
        values(gen_random_uuid()::text,request_id,actor_phone,actor_name,message,order_id,now_ms(),request_origin,guest_peer is null)
        returning id into new_id;
    return jsonb_build_object('id',new_id);
end $$;

create or replace function postcard.create_inquiry(payload jsonb, actor_name text, actor_phone text, request_origin text)
returns jsonb language sql set search_path = '' as $$
    select postcard.submit_inquiry(payload,actor_name,actor_phone,request_origin,null)
$$;

create function postcard.submit_guest_inquiry(payload jsonb, request_origin text, peer text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    sender_name text := btrim(payload->>'senderName');
    phone text := payload->>'senderPhone';
begin
    perform customer_fields(payload,array['requestId','senderName','senderPhone','body']);
    if jsonb_typeof(payload->'senderName') is distinct from 'string' or sender_name='' or length(payload->>'senderName')>80
        or sender_name collate "C" !~ '^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z ]+$' then raise exception '400:이름을 확인해 주세요.'; end if;
    if jsonb_typeof(payload->'senderPhone') is distinct from 'string' or phone !~ '^010[0-9]{8}$' then
        raise exception '400:연락처를 확인해 주세요.';
    end if;
    return submit_inquiry(jsonb_build_object('requestId',payload->'requestId','body',payload->'body','orderId',null),
        sender_name,phone,request_origin,coalesce(nullif(peer,''),'unknown'));
end $$;

-- All callers hold the inquiry lock. The unique message per inquiry also protects retries.
create function postcard.record_reply_notification(item postcard.inquiries, retry_failed boolean) returns void
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    current_status text;
begin
    if not item.replysmsenabled then return; end if;
    select notificationstatus into current_status from inquiry_replies where inquiryid=item.id;
    if not found or current_status='sent' or (current_status='failed' and not retry_failed) then return; end if;
    begin
        insert into inquiry_answer_messages(inquiryid,phone,fromphone,createdat)
            values (item.id,item.senderphone,(select value from settings where key='sms_from'),now_ms())
            on conflict (inquiryid) do nothing;
        update inquiry_replies set notificationstatus='sent' where inquiryid=item.id;
    exception when others then
        update inquiry_replies set notificationstatus='failed' where inquiryid=item.id;
    end;
end $$;

create function postcard.enable_inquiry_sms(inquiry_id text, actor_name text, actor_phone text, payload jsonb) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare item inquiries%rowtype;
begin
    perform customer_fields(payload,array[]::text[]);
    select * into item from inquiries where id=inquiry_id and sendername=actor_name and senderphone=actor_phone for update;
    if not found then raise exception '404:문의를 찾을 수 없어요.'; end if;
    if not item.replysmsenabled then
        update inquiries set replysmsenabled=true where id=inquiry_id returning * into item;
    end if;
    perform record_reply_notification(item,true);
    return '{"ok":true}'::jsonb;
end $$;

revoke all on function postcard.submit_inquiry(jsonb,text,text,text,text), postcard.submit_guest_inquiry(jsonb,text,text),
    postcard.record_reply_notification(postcard.inquiries,boolean), postcard.enable_inquiry_sms(text,text,text,jsonb)
    from public,anon,authenticated,service_role;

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
             'createdAt',iso_ms(row_inquiry.createdat),'relatedOrder',linked,'replySmsEnabled',row_inquiry.replysmsenabled,
             'reply',case when row_reply.inquiryid is not null then
                jsonb_build_object('body',row_reply.body,'createdAt',iso_ms(row_reply.createdat)) end);
    if as_admin then
        result := result || jsonb_build_object('senderName',row_inquiry.sendername,'senderPhone',row_inquiry.senderphone,
            'notificationStatus',case when row_inquiry.replysmsenabled then row_reply.notificationstatus else 'unverified' end);
    end if;
    return jsonb_build_object('inquiry',result);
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
    perform record_reply_notification(item,action='notify');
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
    if method = 'POST' and route = '/api/inquiries' then return submit_guest_inquiry(payload,origin,peer); end if;
    if method = 'POST' and route = '/api/admin/login' then return customer_login(payload,session_token); end if;
    if route like '/api/admin/%' then
        perform require_admin(session_token);
        if method = 'POST' and route = '/api/admin/logout' then
            perform customer_fields(payload,array[]::text[]);
            delete from admin_sessions where digest = customer_digest(session_token);
            return jsonb_build_object('ok', true, '__session', null);
        elsif method = 'GET' and route = '/api/admin/inquiries' then
            select jsonb_agg(jsonb_build_object('id',i.id,'status',i.status,'preview',inquiry_preview(i.body),
                    'createdAt',iso_ms(i.createdat),'senderName',i.sendername,'notificationStatus',
                        case when i.replysmsenabled then r.notificationstatus else 'unverified' end)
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
    match := regexp_match(route,'^/api/lookup/inquiries/([a-f0-9-]{36})/notifications$');
    if method = 'POST' and match is not null then
        return enable_inquiry_sms(match[1],actor.sendername,actor.senderphone,payload);
    end if;
    match := regexp_match(route,'^/api/lookup/inquiries/([a-f0-9-]{36})$');
    if method = 'GET' and match is not null then return inquiry_detail(match[1],actor.sendername,actor.senderphone,false); end if;
    raise exception '404:요청 경로를 확인해 주세요.';
end
$$;

create or replace function public.postcard_request(p_bridge text, p_method text, p_route text, p_payload jsonb,
  p_bearer text, p_session text, p_peer text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  expected text; output jsonb;
  order_name text; order_phone text;
begin
  select value into expected from postcard.settings where key='bridge_sha256';
  if expected is null or p_bridge is null or length(p_bridge) > 512 or
      encode(extensions.digest(p_bridge,'sha256'),'hex') <> expected then
    return jsonb_build_object('__error',403,'message','접근할 수 없어요.');
  end if;
  if p_method='POST' and p_route in ('/api/orders','/api/mock-payment') then
    if p_route='/api/orders' then
      order_name := btrim(p_payload->>'senderName');
      order_phone := p_payload->>'senderPhone';
    else
      select sendername,senderphone into order_name,order_phone
        from postcard.orders where ownertoken=p_bearer;
      if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    end if;
    if not exists (
      select from postcard.lookup_sessions
      where digest=postcard.customer_digest(p_session) and expiresat>postcard.now_ms()
        and sendername=order_name and senderphone=order_phone
    ) then raise exception '401:보내는 분의 이름과 휴대전화 번호로 인증해 주세요.'; end if;
  end if;
  if p_route like '/api/lookup/%' or p_route in ('/api/inquiries','/api/admin/login','/api/admin/logout')
     or p_route like '/api/admin/inquiries%' then
    output := postcard.customer_request(p_method,p_route,p_payload,p_session,p_peer,'https://orangepostcard.vercel.app');
  else
    if p_route like '/api/admin/%' then perform postcard.require_admin(p_session); end if;
    output := postcard.order_request(p_method,p_route,p_payload,p_bearer);
  end if;
  return output;
exception when sqlstate 'P0001' then
  if sqlerrm ~ '^(400|401|403|404|409|429|503):' then
    return jsonb_build_object('__error',left(sqlerrm,3)::int,'message',substring(sqlerrm from 5));
  end if;
  raise;
end;
$$;

-- The rehearsal stored the operator's own number for both sender metadata and destination checks.
-- Keep the metadata separate. The iMac supplies the registered SOLAPI sender for delivery.
insert into postcard.settings(key,value)
    select 'sms_from',value from postcard.settings where key='test_phone' and value ~ '^010[0-9]{8}$'
    on conflict (key) do nothing;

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
  if p_route like '/api/lookup/%' or p_route in ('/api/admin/login','/api/admin/logout')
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

create or replace function postcard.lookup_start(payload jsonb, request_peer text) returns jsonb
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    current_ms bigint := now_ms();
    sender_name text := btrim(payload->>'senderName');
    phone text := payload->>'senderPhone';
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
                lpad((random_value % 1000000)::text,6,'0'),(select value from settings where key='sms_from'));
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
        where id = payload->>'challengeId' and remaining > 0 and issuedat > current_ms - 180000 for update;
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
                values (inquiry_id,item.senderphone,(select value from settings where key='sms_from'),now_ms())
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

create or replace function postcard.enqueue_sms() returns trigger
language plpgsql set search_path = '' as $$
declare
    event_kind text := tg_argv[0];
    event_ref text;
    target_phone text;
    owner_token text;
    order_amount integer;
    content text;
begin
    if (select value from postcard.settings where key='sms_enabled') is distinct from '1' then
        return new;
    end if;

    if event_kind = 'otp' then
        event_ref := new.id;
        target_phone := new.senderphone;
        content := '인증번호는 ' || new.code || '입니다. 3분 안에 입력해 주세요.';
    elsif event_kind = 'reply' then
        event_ref := new.inquiryid;
        target_phone := new.phone;
        content := '남겨주신 문의에 답변이 등록되었습니다.' || chr(10)
            || '답변 확인하기 https://orangepostcard.vercel.app/inquiries/#' || event_ref;
    else
        event_ref := new.orderid;
        select senderphone, ownertoken, amount into target_phone, owner_token, order_amount
            from postcard.orders where orderid = event_ref;
        content := case event_kind
            when 'paid' then '엽서 1장(' || to_char(order_amount, 'FM9,999,999,990') || '원) 결제가 완료되었습니다.' || chr(10)
                || '내 주문에서 주소를 입력하거나, 받는 분께 보낼 주소 입력 링크를 복사해 주세요.'
            when 'address' then '받는 분의 주소가 등록되었습니다.'
            when 'shipped' then '엽서를 우편으로 발송했습니다.'
        end || chr(10) || '내 주문 보기 https://orangepostcard.vercel.app/complete/#' || owner_token;
    end if;

    if target_phone ~ '^010[0-9]{8}$' then
        insert into postcard.sms_outbox(id,kind,ref,phone,body)
        values (encode(extensions.digest(event_kind || chr(10) || event_ref, 'sha256'), 'hex'),
            event_kind,event_ref,target_phone,'[오렌지포스트카드] ' || content)
        on conflict (kind,ref) do nothing;
    end if;
    return new;
end $$;

create or replace function public.postcard_sms_pull(p_token text, p_probe boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    enabled boolean;
    job postcard.sms_outbox;
    claim uuid;
begin
    perform postcard.require_sms_worker(p_token);
    select coalesce((select value from postcard.settings where key='sms_enabled')='1',false)
        into enabled;
    if p_probe then return jsonb_build_object('ok',true,'enabled',enabled); end if;
    if not enabled then return null; end if;
    -- Offline iMacs may return to expired or superseded OTPs. Never send those codes.
    update postcard.sms_outbox q set state='expired', body=null, next_attempt=null,
        lease_until=null where q.kind='otp' and q.state='queued' and
        (q.lease_until is null or q.lease_until <= now()) and not exists (
            select 1 from postcard.lookup_challenges c where c.id=q.ref and c.remaining>0
              and c.issuedat > postcard.now_ms()-180000);
    select q.* into job from postcard.sms_outbox q
        where q.next_attempt <= now()
        and (q.lease_until is null or q.lease_until <= now())
        order by (q.kind='otp' and q.state='queued') desc, (q.state='queued') desc,
            q.next_attempt, q.created_at, q.id
        limit 1 for update skip locked;
    if not found then return null; end if;
    claim := gen_random_uuid();
    update postcard.sms_outbox set lease=claim, lease_until=now()+interval '60 seconds' where id=job.id;
    if job.state='accepted' then
        return jsonb_build_object('action','receipt','id',job.id,'lease',claim,'messageId',job.message_id);
    end if;
    return jsonb_build_object('action','send','id',job.id,'lease',claim,'to',job.phone,'text',job.body);
end $$;

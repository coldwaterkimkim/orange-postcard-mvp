-- Only business events written after cutover may enter this queue.
create table if not exists postcard.sms_outbox (
    id text primary key,
    kind text not null check (kind in ('otp','paid','address','shipped','reply')),
    ref text not null,
    phone text not null,
    body text,
    state text not null default 'queued' check (state in
        ('queued','accepted','unknown','failed','expired','delivered')),
    created_at timestamptz not null default now(),
    next_attempt timestamptz default now(),
    lease uuid,
    lease_until timestamptz,
    message_id text,
    provider_status text,
    reported_at timestamptz,
    unique (kind, ref)
);
alter table postcard.sms_outbox enable row level security;
revoke all on postcard.sms_outbox from public, anon, authenticated;
create index if not exists sms_outbox_ready on postcard.sms_outbox(next_attempt)
    where next_attempt is not null;

create or replace function postcard.enqueue_sms() returns trigger
language plpgsql set search_path = '' as $$
declare
    event_kind text := tg_argv[0];
    event_ref text;
    target_phone text;
    owner_token text;
    content text;
    test_phone text;
begin
    if (select value from postcard.settings where key='sms_enabled') is distinct from '1' then
        return new;
    end if;
    select value into test_phone from postcard.settings where key='test_phone';
    if test_phone is null or test_phone !~ '^010[0-9]{8}$' then
        return new;
    end if;
    if event_kind = 'otp' then
        event_ref := new.id;
        target_phone := new.senderphone;
        content := '내 엽서 확인 인증번호는 ' || new.code || '입니다. 발급 후 3분 안에 입력해 주세요.';
    elsif event_kind = 'reply' then
        event_ref := new.inquiryid;
        target_phone := new.phone;
        content := '남겨주신 문의에 답변이 도착했어요.' || chr(10) ||
            'https://orangepostcard.vercel.app/inquiries/#' || event_ref;
    else
        event_ref := new.orderid;
        select senderphone, ownertoken into target_phone, owner_token
            from postcard.orders where orderid = event_ref;
        content := case event_kind
            when 'paid' then '테스트 결제가 완료됐어요. 실제 청구 금액은 0원이에요. 주문 링크에서 받는 분 주소를 등록해 주세요.'
            when 'address' then '받는 분 주소가 등록됐어요.'
            when 'shipped' then '관리자가 테스트 엽서를 발송 처리했어요.'
        end || chr(10) || 'https://orangepostcard.vercel.app/complete/#' || owner_token;
    end if;
    if target_phone = test_phone then
        -- Same durable ID as the existing iMac sender journal, including through a cutover.
        insert into postcard.sms_outbox(id,kind,ref,phone,body)
        values (encode(extensions.digest(event_kind || chr(10) || event_ref, 'sha256'), 'hex'),
            event_kind,event_ref,target_phone,'[오렌지포스트카드 리허설] ' || content)
        on conflict (kind,ref) do nothing;
    end if;
    return new;
end $$;
revoke all on function postcard.enqueue_sms() from public, anon, authenticated;

create or replace trigger queue_paid after insert on postcard.order_approvals
    for each row execute function postcard.enqueue_sms('paid');
create or replace trigger queue_address after insert on postcard.addresses
    for each row execute function postcard.enqueue_sms('address');
create or replace trigger queue_shipped after update of shippedat on postcard.addresses
    for each row when (old.shippedat is null and new.shippedat is not null)
    execute function postcard.enqueue_sms('shipped');
create or replace trigger queue_otp after insert on postcard.lookup_challenges
    for each row execute function postcard.enqueue_sms('otp');
create or replace trigger queue_reply after insert on postcard.inquiry_answer_messages
    for each row execute function postcard.enqueue_sms('reply');

create or replace function postcard.require_sms_worker(token text) returns void
language plpgsql set search_path = '' as $$
begin
    if token is null or token !~ '^[0-9a-f]{64}$' or not exists (
        select 1 from postcard.settings where key = 'worker_sha256'
        and value = encode(extensions.digest(token, 'sha256'), 'hex')
    ) then
        raise exception using errcode = '42501', message = 'Worker authentication required';
    end if;
end $$;
revoke all on function postcard.require_sms_worker(text) from public, anon, authenticated;

create or replace function public.postcard_sms_pull(p_token text, p_probe boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    enabled boolean;
    target_phone text;
    job postcard.sms_outbox;
    claim uuid;
begin
    perform postcard.require_sms_worker(p_token);
    select coalesce((select value from postcard.settings where key='sms_enabled')='1',false)
        into enabled;
    if p_probe then return jsonb_build_object('ok',true,'enabled',enabled); end if;
    if not enabled then return null; end if;
    select value into target_phone from postcard.settings where key='test_phone';
    -- Offline iMacs may return to expired or superseded OTPs. Never send those codes.
    update postcard.sms_outbox q set state='expired', body=null, next_attempt=null,
        lease_until=null where q.kind='otp' and q.state='queued' and
        (q.lease_until is null or q.lease_until <= now()) and not exists (
            select 1 from postcard.lookup_challenges c where c.id=q.ref and c.remaining>0
              and c.issuedat > postcard.now_ms()-180000);
    select q.* into job from postcard.sms_outbox q
        where q.phone=target_phone and q.next_attempt <= now()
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
revoke all on function public.postcard_sms_pull(text, boolean) from public, anon, authenticated;
grant execute on function public.postcard_sms_pull(text, boolean) to anon;

create or replace function public.postcard_sms_ack(p_token text, p_id text, p_lease uuid,
        p_state text, p_message_id text default null, p_status_code text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    job postcard.sms_outbox;
    recheck timestamptz;
begin
    perform postcard.require_sms_worker(p_token);
    select * into job from postcard.sms_outbox where id=p_id and lease=p_lease for update;
    if not found then return jsonb_build_object('ok',false); end if;
    if job.lease_until is null then return jsonb_build_object('ok',true); end if;
    if p_state is null or p_state not in ('accepted','unknown','failed','delivered') or
       (p_message_id is not null and p_message_id !~ '^M[A-Za-z0-9_-]{8,95}$') or
       (p_status_code is not null and p_status_code !~ '^[0-9]{4}$') or
       (job.state='queued' and p_state='delivered') or
       (job.state='accepted' and (p_state='unknown' or p_message_id is distinct from job.message_id)) or
       (p_state in ('accepted','delivered') and p_message_id is null) or
       (p_state='delivered' and p_status_code is distinct from '4000') then
        raise exception using errcode='22023',message='Invalid delivery update';
    end if;
    if p_state='accepted' then
        recheck := case
            when job.state='queued' then now()+interval '8 seconds'
            when job.created_at > now()-interval '5 minutes' then now()+interval '20 seconds'
            when job.created_at > now()-interval '2 days' then now()+interval '15 minutes'
            else null
        end;
    end if;
    update postcard.sms_outbox set state=p_state, body=null, lease_until=null,
        message_id=p_message_id, provider_status=coalesce(p_status_code,provider_status),
        reported_at=now(), next_attempt=recheck where id=p_id;
    return jsonb_build_object('ok',true);
end $$;
revoke all on function public.postcard_sms_ack(text,text,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.postcard_sms_ack(text,text,uuid,text,text,text) to anon;

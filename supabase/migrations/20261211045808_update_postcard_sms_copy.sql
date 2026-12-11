-- Existing triggers and queued deliveries keep their original event IDs and bodies.
create or replace function postcard.enqueue_sms() returns trigger
language plpgsql set search_path = '' as $$
declare
    event_kind text := tg_argv[0];
    event_ref text;
    target_phone text;
    test_phone text;
    owner_token text;
    order_amount integer;
    content text;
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

    if target_phone = test_phone then
        insert into postcard.sms_outbox(id,kind,ref,phone,body)
        values (encode(extensions.digest(event_kind || chr(10) || event_ref, 'sha256'), 'hex'),
            event_kind,event_ref,target_phone,'[오렌지포스트카드] ' || content)
        on conflict (kind,ref) do nothing;
    end if;
    return new;
end $$;

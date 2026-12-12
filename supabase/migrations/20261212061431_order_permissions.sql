-- A mailed reference never confers access. Existing owner URLs become lookup
-- references only, including rows without a usable creation timestamp.
alter table postcard.orders
    add column locator text not null default postcard.new_token(32) unique,
    add column ownerexpiresat bigint;
alter table postcard.orders alter column ownerexpiresat set default (postcard.now_ms() + 86400000);

create function postcard.limit_paid_access() returns trigger language plpgsql set search_path = '' as $$
begin
    if old.ownerexpiresat is not null then new.ownerexpiresat := postcard.now_ms() + 1800000; end if;
    return new;
end $$;
create trigger limit_paid_access before update of status on postcard.orders
    for each row when (new.status='paid' and old.status<>'paid') execute function postcard.limit_paid_access();

create function postcard.order_sms_link(p_orderid text) returns text
language sql stable strict set search_path = '' as $$
    select 'https://orangepostcard.vercel.app/my-postcards/#r=' || locator
    from postcard.orders where orderid=p_orderid
$$;

-- Preserve upstream delivery gates, event identity, leases and OTP/reply copy.
-- Convert queued legacy templates as well as new events from the old producer.
create function postcard.order_sms_text(event_kind text, p_orderid text) returns text
language sql stable strict set search_path = '' as $$
    select '[오렌지포스트카드] ' || case event_kind
        when 'paid' then '엽서 1장(' || to_char(amount, 'FM9,999,999,990') || E'원) 결제가 완료되었습니다.\n받는 분의 주소를 입력하거나 주소 입력 링크를 공유해 주세요.'
        when 'address' then '받는 분의 주소가 등록되었습니다.'
        when 'shipped' then '엽서를 우편으로 발송했습니다.'
        when 'reminder24' then '결제하신 엽서의 주소가 아직 등록되지 않았습니다.'
        when 'reminder72' then '엽서 제작을 위해 받는 분의 주소를 등록해 주세요.'
    end || E'\n내 엽서 확인하기\n' || postcard.order_sms_link(p_orderid)
    from postcard.orders where orderid=p_orderid
$$;

create function postcard.replace_owner_sms() returns trigger language plpgsql set search_path = '' as $$
begin
    new.body := postcard.order_sms_text(new.kind,new.ref);
    return new;
end $$;
create trigger replace_owner_sms before insert on postcard.sms_outbox for each row
    when (new.kind in ('paid','address','shipped') and new.body like '%/complete/#%')
    execute function postcard.replace_owner_sms();
update postcard.sms_outbox q set body=postcard.order_sms_text(kind,ref)
    where kind in ('paid','address','shipped') and state='queued' and body like '%/complete/#%'
      and exists (select from postcard.orders o where o.orderid=q.ref);

create function postcard.purge_expired_auth() returns void language plpgsql set search_path = '' as $$
declare stamp bigint := postcard.now_ms();
begin
    delete from postcard.lookup_sessions where expiresat<=stamp;
    delete from postcard.admin_sessions where expiresat<=stamp;
    delete from postcard.lookup_verify_limits where since<=stamp-600000;
    -- Retain the phone/peer rate-limit window without storing expired codes.
    delete from postcard.lookup_challenges where issuedat<=stamp-3600000;
    update postcard.lookup_challenges set code='',sendername='',remaining=0
        where issuedat<=stamp-180000 and code<>'';
    update postcard.sms_outbox q set state='expired',body=null,next_attempt=null,lease_until=null
        where kind='otp' and state in ('queued','held') and lease is null
          and not exists (select from postcard.lookup_challenges c where c.id=q.ref and c.remaining>0
                          and c.issuedat>stamp-180000);
    -- Retire the secret even when a lost acknowledgement still needs reconciliation.
    update postcard.sms_outbox q set body=null
        where kind='otp' and lease is not null and body is not null
          and not exists (select from postcard.lookup_challenges c where c.id=q.ref and c.remaining>0
                          and c.issuedat>stamp-180000);
end $$;
select cron.schedule('orangepostcard-auth-expiry','* * * * *','select postcard.purge_expired_auth()');

create function postcard.bridge_valid(secret text) returns boolean language sql stable set search_path = '' as $$
    select exists(select from postcard.settings where key='bridge_sha256' and length(secret)<=512
        and value=encode(extensions.digest(secret,'sha256'),'hex'))
$$;

-- Preserve other dispatch branches without making the previous entry point callable.
alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_access;
alter function public.request_before_access(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_access(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text, p_method text, p_route text, p_payload jsonb,
    p_bearer text, p_session text, p_peer text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    actor postcard.lookup_sessions;
    internal_token text;
    response jsonb;
begin
    if not postcard.bridge_valid(p_bridge) then raise exception '403:접근할 수 없어요.'; end if;

    if p_route in ('/api/lookup/order','/api/lookup/address','/api/lookup/order/gift-message',
                   '/api/lookup/order/save-link','/api/lookup/order/recipient-link-copied') then
        select * into actor from postcard.lookup_sessions
        where digest=postcard.customer_digest(p_session) and expiresat>postcard.now_ms();
        if not found then raise exception '401:휴대전화 인증이 필요해요.'; end if;
        select ownertoken into internal_token from postcard.orders
        where sendername=actor.sendername and senderphone=actor.senderphone and status='paid'
          and (orderid=p_bearer or locator=p_bearer or (ownerexpiresat is null and ownertoken=p_bearer));
        if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
        return postcard.order_request(p_method,replace(p_route,'/lookup/','/'),p_payload,internal_token);
    end if;

    if (p_route in ('/api/order','/api/address','/api/mock-payment') or p_route like '/api/order/%')
       and exists(select from postcard.orders where ownertoken=p_bearer
                  and (ownerexpiresat is null or ownerexpiresat<=postcard.now_ms())) then
        raise exception '404:주문을 찾을 수 없어요.';
    end if;
    response := postcard.request_before_access(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
    if p_route='/api/lookup/orders' and response ? 'orders' then
        select jsonb_build_object('orders',coalesce(jsonb_agg(item-'ownerToken' order by ord),'[]'::jsonb))
            into response from jsonb_array_elements(response->'orders') with ordinality as rows(item,ord);
    elsif p_route='/api/orders' and response ? 'ownerToken' then
        if not exists(select from postcard.orders where ownertoken=response->>'ownerToken'
                      and ownerexpiresat>postcard.now_ms()) then
            raise exception '409:주문 권한이 만료됐어요. 내 엽서에서 확인해 주세요.';
        end if;
        response := response || jsonb_build_object('checkoutUrl',case when response->>'status'='paid' then '/complete/' else '/pay/' end);
    end if;
    return response;
exception when sqlstate 'P0001' then
    if sqlerrm ~ '^(400|401|403|404|409|429|503):' then
        return jsonb_build_object('__error',left(sqlerrm,3)::int,'message',substring(sqlerrm from 5));
    end if;
    raise;
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;
notify pgrst, 'reload schema';

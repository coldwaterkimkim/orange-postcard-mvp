-- Keep the existing dispatcher and session checks. Attach a non-reusable trace to
-- this transaction only, after the private admin session has been verified.
create table postcard.admin_phone_audit (
    id bigint generated always as identity primary key,
    orderid text not null references postcard.orders,
    party text not null check (party in ('sender','receiver')),
    viewedat bigint not null, actor text not null
);
alter table postcard.admin_phone_audit enable row level security;
revoke all on postcard.admin_phone_audit from public, anon, authenticated, service_role;

alter function postcard.require_admin(text) rename to require_admin_before_contacts;
create function postcard.require_admin(session_token text) returns void
language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
begin
    perform require_admin_before_contacts(session_token);
    perform set_config('postcard.admin_trace',left(customer_digest('audit:' || session_token),16),true);
end
$$;

create function postcard.mask_phone(phone text) returns text language sql immutable
set search_path = pg_catalog as $$
    select case when phone ~ '^0[0-9]{8,10}$' then
        left(phone,n) || '-' || repeat('*',length(phone)-n-4) || '-' || right(phone,4)
        else '번호 미확인' end
    from (select case when phone like '02%' then 2 else 3 end n) area
$$;

alter function postcard.admin_order_request(text,text,jsonb) rename to admin_order_before_contacts;
create function postcard.admin_order_request(method text, route text, payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp as $$
declare
    target text := split_part(route,'/',5);
    party_name text := payload->>'party';
    selected_phone text;
    result jsonb;
    masked jsonb;
begin
    if method='POST' and route ~ '^/api/admin/orders/[a-f0-9-]{36}/contact$' then
        perform customer_fields(payload,array['party']);
        if party_name is null or party_name not in ('sender','receiver') then
            raise exception '400:조회할 연락처를 선택해 주세요.';
        end if;
        select case when party_name='sender' then senderphone else receiverphone end
            into selected_phone from orders where orderid=target;
        if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
        insert into admin_phone_audit(orderid,party,viewedat,actor)
            values (target,party_name,now_ms(),nullif(current_setting('postcard.admin_trace',true),''));
        return jsonb_build_object('phone',selected_phone);
    end if;
    result := admin_order_before_contacts(method,route,payload);
    if result ? 'order' then
        select jsonb_build_object('senderPhone',mask_phone(senderphone),'receiverPhone',mask_phone(receiverphone))
            into strict masked from orders where orderid=target;
        result := jsonb_set(result,'{order}',(result->'order') || masked);
    end if;
    return result;
end
$$;
revoke all on function postcard.require_admin(text), postcard.mask_phone(text),
    postcard.admin_order_request(text,text,jsonb) from public,anon,authenticated,service_role;

-- Only the isolated database may opt into simulated orders. A lookup session
-- is never a checkout credential and this branch never issues a cookie.
alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_guest_checkout;
alter function public.request_before_guest_checkout(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_guest_checkout(text,text,text,jsonb,text,text,text)
    from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text, p_method text, p_route text, p_payload jsonb,
    p_bearer text, p_session text, p_peer text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    response jsonb;
begin
    if p_method='POST' and p_route in ('/api/orders','/api/mock-payment') then
        if not postcard.bridge_valid(p_bridge) then raise exception '403:접근할 수 없어요.'; end if;
        perform from postcard.settings where key='mock_checkout_enabled' and value='1' for share;
        if not found then raise exception '503:현재 결제를 이용할 수 없어요.'; end if;
        if p_route='/api/orders' then
            response := postcard.order_request(p_method,p_route,p_payload,null);
            -- An idempotency key must not resurrect a retired grant or return
            -- a checkout capability for an order created by a live provider.
            if not exists(select from postcard.orders where orderid=response->>'orderId' and paymentprovider='mock'
                          and ownerexpiresat>postcard.now_ms()) then
                raise exception '409:주문 권한이 만료됐어요. 내 엽서에서 확인해 주세요.';
            end if;
            return response || jsonb_build_object('checkoutUrl',
                case when response->>'status'='paid' then '/complete/' else '/pay/' end);
        end if;
        perform pg_advisory_xact_lock(480116,1);
        perform from postcard.orders where ownertoken=p_bearer and paymentprovider='mock'
            and ownerexpiresat>postcard.now_ms() for update;
        if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
        return postcard.order_request(p_method,p_route,p_payload,p_bearer);
    end if;
    return postcard.request_before_guest_checkout(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
exception when sqlstate 'P0001' then
    if sqlerrm ~ '^(400|401|403|404|409|429|503):' then
        return jsonb_build_object('__error',left(sqlerrm,3)::int,'message',substring(sqlerrm from 5));
    end if;
    raise;
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;

-- Reads and the delayed-approval timer can also reach this function.
create or replace function postcard.settle_due()
returns void language plpgsql set search_path = '' as $$
declare
    deadline bigint := postcard.now_ms();
    target text;
begin
    if not exists (select from postcard.orders where dueat<=deadline and paymentprovider='mock') then return; end if;
    perform from postcard.settings where key='mock_checkout_enabled' and value='1' for share;
    if not found then return; end if;
    perform pg_advisory_xact_lock(480116,1);
    for target in select orderid from postcard.orders
        where dueat<=deadline and paymentprovider='mock' order by dueat,orderordinal for update loop
        perform postcard.mark_paid(target);
    end loop;
end $$;
notify pgrst, 'reload schema';

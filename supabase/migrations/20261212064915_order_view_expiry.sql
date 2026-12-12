-- Return only the remaining lifetime of the grant used for this read.
-- The bridge moves it to a private response header, outside the order snapshot.
alter function public.postcard_request(text,text,text,jsonb,text,text,text) rename to request_before_view_expiry;
alter function public.request_before_view_expiry(text,text,text,jsonb,text,text,text) set schema postcard;
revoke all on function postcard.request_before_view_expiry(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;

create function public.postcard_request(p_bridge text,p_method text,p_route text,p_payload jsonb,
    p_bearer text,p_session text,p_peer text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    expiry bigint;
begin
    result := postcard.request_before_view_expiry(p_bridge,p_method,p_route,p_payload,p_bearer,p_session,p_peer);
    if p_method <> 'GET' or result ? '__error' then return result; end if;
    if p_route in ('/api/lookup/orders','/api/lookup/order') then
        select expiresat into expiry from postcard.lookup_sessions where digest=postcard.customer_digest(p_session);
    elsif p_route='/api/order' then
        select ownerexpiresat into expiry from postcard.orders where ownertoken=p_bearer;
    else
        return result;
    end if;
    return result || jsonb_build_object('__accessMs',greatest(0,expiry-postcard.now_ms()));
end $$;
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;
notify pgrst,'reload schema';

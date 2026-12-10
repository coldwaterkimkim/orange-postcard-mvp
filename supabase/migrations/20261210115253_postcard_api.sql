-- Published to the Vercel server under a separate shared secret. Individual
-- order links and customer/admin sessions are checked again by domain functions.
create function public.postcard_request(p_bridge text, p_method text, p_route text, p_payload jsonb,
  p_bearer text, p_session text, p_peer text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  expected text; output jsonb;
begin
  select value into expected from postcard.settings where key='bridge_sha256';
  if expected is null or p_bridge is null or length(p_bridge) > 512 or
      encode(extensions.digest(p_bridge,'sha256'),'hex') <> expected then
    return jsonb_build_object('__error',403,'message','접근할 수 없어요.');
  end if;
  if p_route in ('/api/orders','/api/lookup/start') and p_method='POST' and
    (p_payload->>'senderPhone') is distinct from (select value from postcard.settings where key='test_phone') then
    return jsonb_build_object('__error',403,'message','리허설용 전화번호를 확인해 주세요.');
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
revoke all on function public.postcard_request(text,text,text,jsonb,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.postcard_request(text,text,text,jsonb,text,text,text) to anon;
notify pgrst, 'reload schema';

-- The mobile checkout's two-second delayed outcome also settles when the browser closes.
-- The short-lived cron job exists only while an order still has a deadline.
create extension if not exists pg_cron;
create function postcard.finish_delayed() returns void language plpgsql
set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(480116,1);
  perform postcard.settle_due();
  if not exists (select from postcard.orders where dueat is not null)
    and exists (select from cron.job where jobname='orangepostcard-mock-due' and username=current_user) then
    perform cron.unschedule('orangepostcard-mock-due');
  end if;
end;
$$;
create function postcard.schedule_delayed() returns trigger language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(480116,1);
  if not exists (select from cron.job where jobname='orangepostcard-mock-due' and username=current_user) then
    perform cron.schedule('orangepostcard-mock-due','5 seconds','select postcard.finish_delayed()');
  end if;
  return new;
end;
$$;
create trigger schedule_delayed after update of dueat on postcard.orders
for each row when (new.dueat is not null and old.dueat is distinct from new.dueat)
execute function postcard.schedule_delayed();

-- Private schemas are not exposed. Enable RLS there as a second boundary against
-- accidentally granting a client role access to the tables later.
do $security$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname='postcard' loop
    execute format('alter table postcard.%I enable row level security',t.tablename);
  end loop;
end;
$security$;
revoke all on all tables in schema postcard from public,anon,authenticated,service_role;
revoke all on all sequences in schema postcard from public,anon,authenticated,service_role;
revoke all on all functions in schema postcard from public,anon,authenticated,service_role;

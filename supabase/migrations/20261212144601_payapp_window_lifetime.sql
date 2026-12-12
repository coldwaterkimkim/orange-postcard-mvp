-- Only a pending checkout needs a reusable redirect. A signed receipt can
-- arrive before the API returns the window, so also guard late URL writes.
create function postcard.payapp_window_lifetime() returns trigger
language plpgsql set search_path = '' as $$
begin
    if new.status <> 'waiting' then
        new.pay_url := null;
    end if;
    return new;
end
$$;
revoke all on function postcard.payapp_window_lifetime() from public, anon, authenticated, service_role;

create trigger payapp_window_lifetime
before insert or update of status, pay_url on postcard.payapp_attempts
for each row execute function postcard.payapp_window_lifetime();

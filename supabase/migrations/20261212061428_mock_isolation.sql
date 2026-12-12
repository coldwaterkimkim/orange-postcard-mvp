-- The existing approvals (including the imported rows) predate real checkout.
-- Only a separate test database may explicitly opt in to mock checkout.
insert into postcard.settings(key,value) values ('mock_checkout_enabled','0');
alter table postcard.orders add column paymentprovider text not null default 'mock';

-- Apply the same rule to event triggers, future reminders and worker claims.
-- A missing order is never permission to send. OTPs and replies have independent refs.
create function postcard.order_sms_allowed(p_orderid text) returns boolean
language sql stable set search_path = '' as $$
    select exists (
        select from postcard.orders where orderid=p_orderid
            and lower(btrim(paymentprovider)) not in ('', 'mock')
    )
$$;
revoke all on function postcard.order_sms_allowed(text) from public,anon,authenticated,service_role;

create function postcard.filter_order_sms() returns trigger
language plpgsql set search_path = '' as $$
begin
    if not postcard.order_sms_allowed(new.ref) then return null; end if;
    return new;
end $$;
revoke all on function postcard.filter_order_sms() from public,anon,authenticated,service_role;
create trigger exclude_mock_order_sms before insert or update of kind,ref,state on postcard.sms_outbox
    for each row when (new.kind not in ('otp','reply') and new.state='queued')
    execute function postcard.filter_order_sms();

-- Do not rewrite or delete the pre-cutover queue. Never hand a historical mock
-- send to the worker, but allow receipts for messages the provider already accepted.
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
        and (q.state='accepted' or q.kind in ('otp','reply') or postcard.order_sms_allowed(q.ref))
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

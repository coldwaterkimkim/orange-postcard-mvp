-- These are additional filters, not work stages. An unpaid attempt must never
-- contribute to paid totals, and delayed mail still belongs in the ship queue.
create index payapp_open_since on postcard.payapp_attempts(created_at,orderid)
    where status in ('issuing','waiting');
create index unshipped_since on postcard.addresses(producedat,orderid)
    where producedat is not null and shippedat is null;

-- Only project the fields required to open the existing authenticated detail.
-- The unique open-attempt index limits this to one active attempt per order.
create view postcard.ops_order_attention with (security_invoker=true) as
    select 'payment_review'::text as category,o.orderid,o.amount,
        case a.status when 'issuing' then 'payment_issuing' else 'payment_waiting' end as stage,
        a.created_at as since,null::text as day,null::integer as sequence
    from postcard.payapp_attempts a join postcard.orders o using(orderid)
    where o.paymentprovider='payapp' and o.status='pending' and a.status in ('issuing','waiting')
        and a.created_at<=now()-interval '15 minutes'
    union all
    select 'ship_late',w.orderid,w.amount,'ship_late',to_timestamp(w.producedat/1000.0),w.day,w.sequence
    from postcard.ops_orders w
    where w.stage='ship' and w.shippedat is null and w.producedat<=w.ms-86400000;
revoke all on postcard.ops_order_attention from public,anon,authenticated,service_role;

-- Preserve backup health and all other counts, including the simulated-sales exclusion.
alter function postcard.ops_summary() rename to ops_summary_before_order_attention;
create function postcard.ops_summary() returns jsonb
language sql stable set search_path='' as $$
    with previous as materialized (select postcard.ops_summary_before_order_attention() as data),
    extra as (
        select jsonb_build_object(
            'payment_review',count(*) filter(where category='payment_review'),
            'ship_late',count(*) filter(where category='ship_late')
        ) as counts from postcard.ops_order_attention
    )
    select jsonb_set(data,'{counts}',(data->'counts') || counts) from previous,extra
$$;

alter function postcard.ops_list(jsonb) rename to ops_list_before_order_attention;
create function postcard.ops_list(payload jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
    choice text := payload->>'filter';
    result jsonb;
begin
    if choice is null or choice not in ('payment_review','ship_late') then
        return postcard.ops_list_before_order_attention(payload);
    end if;
    perform postcard.customer_fields(payload,array['filter','offset']);
    if jsonb_typeof(payload->'offset') is distinct from 'number' or payload->>'offset' !~ '^[0-9]{1,7}$'
        then raise exception '400:목록 위치를 확인해 주세요.'; end if;
    select jsonb_agg(jsonb_build_object('id',orderid,'type','order','stage',stage,'amount',amount,
        'day',day,'sequence',sequence,'createdAt',since) order by since,orderid)
    into result from (
        select * from postcard.ops_order_attention where category=choice
        order by since,orderid limit 25 offset (payload->>'offset')::integer
    ) page;
    return jsonb_build_object('items',coalesce(result,'[]'::jsonb));
end $$;
revoke all on function postcard.ops_summary(),postcard.ops_summary_before_order_attention(),
    postcard.ops_list(jsonb),postcard.ops_list_before_order_attention(jsonb)
    from public,anon,authenticated,service_role;

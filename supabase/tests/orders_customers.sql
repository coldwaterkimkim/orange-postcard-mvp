-- Isolated empty database with base.sql, orders.sql, customers.sql and api.sql.
-- An installed outbox is fine: sms_enabled is disabled throughout. This fixture
-- deliberately requires unused settings keys and leaves no rows on completion.
begin;
set local plpgsql.check_asserts = on;

insert into postcard.settings(key,value) values
    ('bridge_sha256', postcard.customer_digest('fixture-bridge')),
    ('admin_sha256', postcard.customer_digest('fixture-operator')),
    ('sms_from', '01099999999'), ('sms_enabled','0');

-- Control the code for a single timed fixture without reading it as the client.
insert into postcard.lookup_challenges(id,sendername,senderphone,peer,issuedat,remaining,code,fromphone)
values (repeat('a',48),'보내는이','01000000000','fixture',postcard.now_ms()-65000,5,'042365','01099999999'),
       (repeat('d',48),'보내는이','01022222222','fixture',postcard.now_ms()-65000,5,'052365','01099999999');
insert into postcard.lookup_sessions(digest,sendername,senderphone,expiresat) values
    (postcard.customer_digest(repeat('b',64)), '다른고객', '01000000000', postcard.now_ms()+1800000),
    (postcard.customer_digest(repeat('c',64)), '보내는이', '01000000000', postcard.now_ms()-1);

create function pg_temp.rpc(method text, route text, body jsonb default '{}'::jsonb,
                            bearer text default null, session_token text default null)
returns jsonb language sql as $$
    select public.postcard_request('fixture-bridge',method,'/api/' || route,body,bearer,session_token,'fixture')
$$;

set local role anon;
do $$
declare
    draft jsonb := '{"requestId":"isolated-request-0001","receiverName":"받는이","receiverPhone":"01011111111",
                      "senderName":"보내는이","senderPhone":"01000000000","message":"시험용 엽서"}';
    inquiry_draft jsonb := '{"requestId":"isolated-inquiry-0001","orderId":null,"body":"“3.9일 걸리나요?” 두 번째 문장."}';
    state jsonb;
    token text;
    share text;
    order_id text;
    inquiry_id text;
    admin text;
    customer text;
    other_customer text := repeat('b',64);
    other_phone_session text;
    other_order jsonb;
    customer_path text;
    admin_path text;
begin
    begin
        perform 1 from postcard.orders;
        raise exception 'Web role can read private order data';
    exception when insufficient_privilege then null; end;
    assert public.postcard_request('wrong','GET','/api/order','{}',null,null,'fixture')->>'__error'='403', 'Bridge secret';
    assert pg_temp.rpc('POST','orders',draft)->>'__error'='401', 'Order requires OTP verification';
    assert pg_temp.rpc('POST','orders',draft,null,repeat('c',64))->>'__error'='401', 'Expired session cannot create an order';
    assert pg_temp.rpc('POST','orders',draft,null,other_customer)->>'__error'='401', 'Verified name must match';

    -- No orders are needed to authenticate or ask a question.
    assert pg_temp.rpc('GET','lookup/inquiries')->>'__error'='401', 'Hide private previews';
    state := pg_temp.rpc('POST','lookup/verify',jsonb_build_object('challengeId',repeat('a',48),'code','042364'));
    assert state->>'__error'='401', 'Wrong OTP';
    customer := pg_temp.rpc('POST','lookup/verify',jsonb_build_object('challengeId',repeat('a',48),'code','042365'))->>'__session';
    assert customer ~ '^[0-9a-f]{64}$', 'Valid single-use session';
    assert pg_temp.rpc('POST','lookup/verify',jsonb_build_object('challengeId',repeat('a',48),'code','042365'))->>'__error'='401', 'OTP replay';
    other_phone_session := pg_temp.rpc('POST','lookup/verify',jsonb_build_object('challengeId',repeat('d',48),'code','052365'))->>'__session';
    assert other_phone_session ~ '^[a-f0-9]{64}$', 'Independent OTP for second phone';
    state := pg_temp.rpc('POST','lookup/start','{"senderName":"보내는이","senderPhone":"01022222222"}');
    assert state->>'challengeId' ~ '^[0-9a-f]{48}$' and not (state ? 'code'), 'Independent OTP request for second phone';
    assert pg_temp.rpc('POST','orders',draft,null,other_phone_session)->>'__error'='401', 'Verified phone must match';
    other_order := pg_temp.rpc('POST','orders',draft || '{"senderPhone":"01022222222","requestId":"isolated-request-0002"}'::jsonb,null,other_phone_session);
    assert other_order->>'ownerToken' ~ '^[0-9a-f]{64}$', 'Second verified customer can order';
    assert pg_temp.rpc('GET','lookup/orders','{}',null,customer)='{"orders":[]}'::jsonb, 'No-order lookup';
    inquiry_id := pg_temp.rpc('POST','lookup/inquiries',inquiry_draft,null,customer)->>'id';
    assert inquiry_id is not null, 'No-order inquiry';
    assert pg_temp.rpc('POST','lookup/inquiries',inquiry_draft,null,customer)->>'id'=inquiry_id, 'Idempotent inquiry';
    customer_path := 'lookup/inquiries/' || inquiry_id;
    admin_path := 'admin/inquiries/' || inquiry_id;
    assert pg_temp.rpc('GET','lookup/inquiries','{}',null,customer)#>>'{inquiries,0,preview}'='“3.9일 걸리나요?”', 'Inquiry preview';
    assert pg_temp.rpc('GET',customer_path,'{}',null,other_customer)->>'__error'='404', 'Hide another identity’s inquiry';
    state := pg_temp.rpc('POST','lookup/start','{"senderName":"보내는이","senderPhone":"01000000000"}');
    assert state->>'challengeId' ~ '^[0-9a-f]{48}$' and not (state ? 'code'), 'Challenge response';
    assert pg_temp.rpc('POST','lookup/start','{"senderName":"보내는이","senderPhone":"01000000000"}')->>'__error'='429', 'Resend limit';

    state := pg_temp.rpc('POST','orders',draft,null,customer);
    token := state->>'ownerToken';
    order_id := state->>'orderId';
    assert token ~ '^[0-9a-f]{64}$' and order_id is not null and state->>'amount'='3900', 'New order';
    assert pg_temp.rpc('POST','orders',draft,null,customer)->>'ownerToken'=token, 'Idempotent order';
    assert pg_temp.rpc('POST','orders',draft || '{"message":"변경"}'::jsonb,null,customer)->>'__error'='409', 'Order request conflict';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',token)->>'__error'='401', 'Bearer alone cannot trigger a payment SMS';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',token,other_customer)->>'__error'='401', 'Different name cannot authorise payment';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',token,other_phone_session)->>'__error'='401', 'Different phone cannot authorise payment';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',other_order->>'ownerToken',customer)->>'__error'='401', 'Session cannot be reused for someone else’s order';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"fail"}',token,customer)->>'status'='failed', 'Failed payment';
    state := pg_temp.rpc('GET','lookup/inquiry-orders','{}',null,customer);
    assert state #>> '{orders,0,status}'='failed', 'Failed orders eligible for inquiry';
    inquiry_draft := inquiry_draft || jsonb_build_object('requestId','isolated-inquiry-0002','orderId',order_id);
    assert pg_temp.rpc('POST','lookup/inquiries',inquiry_draft,null,other_customer)->>'__error'='404', 'Reject foreign order';
    assert pg_temp.rpc('POST','lookup/inquiries',inquiry_draft,null,customer)->>'id' is not null, 'Eligible owner';

    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',token,customer)->>'status'='paid', 'Approve after failure';
    assert pg_temp.rpc('POST','mock-payment','{"outcome":"approve"}',token,customer)->>'status'='paid', 'Duplicate approval';
    state := pg_temp.rpc('GET','order','{}',token);
    share := state->>'shareToken';
    assert share ~ '^[0-9a-f]{64}$' and share <> token and state->>'fulfillmentStatus'='awaiting_address', 'Separate tokens';
    assert pg_temp.rpc('GET','order','{}',share)->>'__error'='404', 'Address link cannot read order';
    assert pg_temp.rpc('GET',customer_path,'{}',share)->>'__error'='401', 'Address link cannot read inquiry';
    assert pg_temp.rpc('POST','address','{"postcode":"00000","baseAddress":"시험로","detailAddress":""}',share)
        ='{"registered":true}'::jsonb, 'Register using recipient link';
    assert pg_temp.rpc('GET','address','{}',share)='{"registered":true}'::jsonb, 'No address exposure on revisit';
    assert pg_temp.rpc('GET','lookup/orders','{}',null,customer)#>>'{orders,0,fulfillmentStatus}'='ready_to_produce', 'Customer order list';

    assert pg_temp.rpc('GET','admin/orders','{}',null,customer)->>'__error'='401', 'Check admin session';
    assert pg_temp.rpc('POST','admin/login','{"password":"wrong"}')->>'__error'='401', 'Wrong operator password';
    admin := pg_temp.rpc('POST','admin/login','{"password":"fixture-operator"}')->>'__session';
    assert admin ~ '^[0-9a-f]{64}$', 'Operator session';
    assert pg_temp.rpc('POST','admin/orders/' || order_id || '/ship','{}',null,admin)->>'__error'='409', 'Order of fulfillment';
    perform pg_temp.rpc('POST','admin/orders/' || order_id || '/produce','{}',null,admin);
    assert pg_temp.rpc('GET','order','{}',token)->>'fulfillmentStatus'='ready_to_ship', 'Production status';
    perform pg_temp.rpc('POST','admin/orders/' || order_id || '/ship','{}',null,admin);
    assert pg_temp.rpc('GET','lookup/orders','{}',null,customer)#>>'{orders,0,fulfillmentStatus}'='shipped', 'Shared shipment status';

    state := pg_temp.rpc('POST',admin_path || '/answer','{"body":"시험 답변"}',null,admin);
    assert state#>>'{inquiry,notificationStatus}'='sent', 'Answer registers durable message';
    perform pg_temp.rpc('POST',admin_path || '/notify','{}',null,admin);
    assert pg_temp.rpc('POST',admin_path || '/answer','{"body":"다른 답변"}',null,admin)->>'__error'='409', 'Immutable answer';
    assert pg_temp.rpc('GET',customer_path,'{}',null,customer)#>>'{inquiry,reply,body}'='시험 답변', 'Customer can revisit answer';
    perform pg_temp.rpc('POST','lookup/logout','{}',null,customer);
    assert pg_temp.rpc('GET',customer_path,'{}',null,customer)->>'__error'='401', 'Customer logout';
    perform pg_temp.rpc('POST','admin/logout','{}',null,admin);
    assert pg_temp.rpc('GET','admin/orders','{}',null,admin)->>'__error'='401', 'Operator logout';
end
$$;
reset role;
do $$
begin
    assert (select count(*) from postcard.order_approvals)=1, 'Exactly one approval';
    assert (select count(*) from postcard.inquiry_answer_messages)=1, 'Exactly one answer event';
end
$$;
rollback;

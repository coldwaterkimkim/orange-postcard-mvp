// Called by test-postgres.sh only. Exercise the real bridge + SQL across sessions
// without a network or an external message provider. pg_cron is a job registry here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import bridge from '../api/bridge.mjs';
import { runAnalytics } from './analytics-worker.mjs';

const socket = process.argv[2];
assert.match(socket, /^\/tmp\/postcard-pg\.[a-zA-Z0-9]+$/);
function sql(input) {
    return execFileSync('psql', ['-XAtq', '-h', socket, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
        { input, encoding: 'utf8' }).trim();
}
assert.equal(sql('show listen_addresses;'), '');
assert.equal(sql("select count(*) from postcard.orders;"), '0');
const origin = 'https://orangepostcard.vercel.app';
Object.assign(process.env, { POSTCARD_BRIDGE_TOKEN: 'fixture-bridge', POSTCARD_SUPABASE_URL: 'https://db.invalid',
    POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'fixture' });
sql(`insert into postcard.settings values
    ('bridge_sha256',postcard.customer_digest('fixture-bridge')),
    ('admin_sha256',postcard.customer_digest('fixture-operator')), ('sms_enabled','1');`);
globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://db.invalid/rest/v1/rpc/postcard_request');
    const rpc = JSON.parse(options.body);
    const args = Object.entries(rpc).map(([key,value]) => {
        assert.match(key, /^p_[a-z_]+$/);
        const raw = typeof value === 'object' ? JSON.stringify(value) : value;
        return key + ' => ' + (value == null ? 'null' : "'" + raw.replaceAll("'", "''") + "'");
    });
    return Response.json(JSON.parse(sql('set role anon; select public.postcard_request(' + args.join(',') + ');')));
};
async function request(route, { body, cookie, token } = {}, expected = 200) {
    const headers = { host: new URL(origin).hostname, origin, 'content-type': 'application/json',
        ...(cookie && {cookie}), ...(token && {authorization:'Bearer ' + token}) };
    const res = { setHeader(key, value) { if(key.toLowerCase() === 'set-cookie') this.cookie = value.split(';')[0]; },
        status(code) { this.code = code; return this; }, json(payload) { this.data = payload; } };
    await bridge({method:body ? 'POST' : 'GET',query:{route},body,headers}, res);
    assert.ok([expected].flat().includes(res.code), route + ' unexpected ' + res.code + ' ' + (res.data?.error ?? ''));
    return res;
}
const identity = {senderPhone:'01000000000',senderName:'보내는이'};
const context = () => ({distinct_id:randomUUID(), journey_id:randomUUID(), visit_id:randomUUID()});
const buyer = context(), recipient = context();
const body = {...identity, analytics:buyer, requestId:randomUUID(),message:'연동 점검',receiverName:'받는이',receiverPhone:'0211112222'};
await request('orders',{body},[403,404,503]);
sql("update postcard.settings set value='1' where key='mock_checkout_enabled';");
const order = await request('orders',{body});
assert.equal(order.cookie, undefined);
const {ownerToken:token,orderId} = order.data;
assert.equal(order.data.amount,3900);
assert.equal((await request('orders',{body:{...body,analytics:context()}})).data.orderId, orderId);
for (let attempt=0; attempt<2; attempt++) {
    const approval = await request('mock-payment',{token,body:{outcome:'approve'}});
    assert.equal(approval.data.status, 'paid');
    assert.equal(approval.cookie, undefined);
}
assert.equal(sql('select count(*) from postcard.order_approvals;'), '1');
await request('lookup/orders',{},401);
const {shareToken,analyticsKey,shareKey} = (await request('order',{token})).data;
assert.ok(shareToken);
const link = new URL(sql('select postcard.order_sms_link(orderid) from postcard.orders;'));
assert.equal(link.pathname,'/my-postcards/');
assert.ok(!link.href.includes(token) && !link.href.includes(shareToken));
const reference = new URLSearchParams(link.hash.slice(1)).get('r');
assert.ok(reference);
await request('lookup/order',{token:reference},[401,403]);
await request('lookup/order',{token:shareToken},[401,403]);
assert.ok(analyticsKey && shareKey && analyticsKey !== orderId && shareKey !== shareToken);
const linkData = (await request('gift-address',{token:shareToken})).data;
assert.equal(linkData.shareKey,shareKey);
assert.equal(linkData.analyticsKey,analyticsKey);
const form = {submissionId:randomUUID(), analytics:{...recipient,method:'manual',share_mode:'gift'},postcode:'00000',baseAddress:'테스트로 1',detailAddress:''};
for (let i=0; i<2; i++) await request('address',{token:shareToken,body:form});
assert.equal((await request('order',{token})).data.fulfillmentStatus,'ready_to_produce');
const adminRoute = 'admin/orders/' + orderId;
await request(adminRoute + '/contact',{body:{party:'sender'}},401);
const {cookie} = await request('admin/login',{body:{password:'fixture-operator'}});
const detail = (await request(adminRoute,{cookie})).data.order;
assert.match(detail.senderPhone,/\*/);
assert.match(detail.receiverPhone,/\*/);
assert.equal((await request(adminRoute+'/contact',{cookie,body:{party:'receiver'}})).data.phone,body.receiverPhone);
await request(adminRoute+'/produce',{cookie,body:{}});
const trackingNumber = '1000000000001';
await request(adminRoute+'/ship',{cookie,body:{}},400);
await request(adminRoute+'/ship',{cookie,body:{trackingNumber}});
assert.equal((await request('order',{token})).data.trackingNumber,trackingNumber);
assert.equal((await request('order',{token})).data.fulfillmentStatus,'shipped');
// The public site keeps the mock payment provider, but normal fulfillment and
// messaging apply to new public checkouts. No worker connects to this cluster.
const notices = JSON.parse(sql(`select json_agg(json_build_object(
    'kind',kind,'state',state,'phone',phone,'ref',ref,'body',body) order by kind)
    from postcard.sms_outbox;`));
assert.deepEqual(notices.map(row => row.kind), ['address','paid','shipped']);
for (const notice of notices) {
    assert.equal(notice.phone,identity.senderPhone);
    assert.equal(notice.ref,orderId);
    assert.equal(notice.state,'queued');
    assert.ok(notice.body.includes(link.href));
    assert.ok(!notice.body.includes(token) && !notice.body.includes(shareToken));
}
assert.equal(sql("select count(*) from postcard.orders where public_checkout and paymentprovider='mock';"),'1');
const outcomes = JSON.parse(sql(`select json_agg(json_build_object('id',distinct_id,'event',event,'data',properties))
    from postcard.analytics_outbox where event in ('payment_succeeded','address_registered','shipment_registered');`));
assert.equal(outcomes.length,3);
assert.equal(new Set(outcomes.map(x=>x.event)).size,3);
assert.ok(outcomes.every(x=>x.data.order_key === analyticsKey));
assert.equal(outcomes.find(x=>x.event==='payment_succeeded').id,buyer.distinct_id);
const registration = outcomes.find(x=>x.event==='address_registered');
assert.equal(registration.id,recipient.distinct_id);
assert.equal(registration.data.share_key,shareKey);
assert.equal(registration.data.share_mode,'gift');
assert.equal(registration.data.method,'manual');
assert.equal(sql('select count(*) from postcard.analytics_outbox where production;'),'0');
const {challengeId} = (await request('lookup/start',{body:identity})).data;
const code = sql('select code from postcard.lookup_challenges;');
const customer = (await request('lookup/verify',{body:{challengeId,code}})).cookie;
const list = (await request('lookup/orders',{cookie:customer})).data.orders;
assert.equal(list.length,1);
assert.ok(!JSON.stringify(list).includes(token));
assert.equal(list[0].fulfillmentStatus,'shipped');
assert.equal((await request('lookup/order',{cookie:customer,token:reference})).data.orderId,orderId);
const corrected = '1000000000002';
await request(adminRoute+'/correct-tracking',{cookie,body:{trackingNumber:corrected,expectedTrackingNumber:trackingNumber}});
await request(adminRoute+'/deliver',{cookie,body:{expectedTrackingNumber:trackingNumber}},409);
for (let i=0;i<2;i++) await request(adminRoute+'/deliver',{cookie,body:{expectedTrackingNumber:corrected}});
assert.equal((await request('lookup/order',{cookie:customer,token:reference})).data.fulfillmentStatus,'delivered');
assert.equal(sql("select count(*) from postcard.sms_outbox where kind='arrival';"),'1');
await request('lookup/logout',{cookie:customer,body:{}});
await request('lookup/order',{cookie:customer,token:reference},401);
console.log('Guest checkout → registered address → shipment → authenticated return passed.');

// Both fetch destinations stay in-process. Exercise the public HTTP contract
// through the real RPC, including a payment that settles after checkout closes.
Object.assign(process.env, {
    VERCEL_ENV:'production', POSTCARD_PAYMENT_PROVIDER:'payapp', POSTCARD_POLICY_APPROVED:'1',
    PAYAPP_USERID:'fixture', PAYAPP_LINKKEY:'key', PAYAPP_LINKVAL:'val', PAYAPP_REQUESTKEY:'secret',
    POSTCARD_SELLER_COMPANY:'fixture', POSTCARD_SELLER_ADDRESS:'fixture', POSTCARD_SELLER_REPORT:'fixture',
    POSTCARD_SELLER_REGISTRATION:'fixture', POSTCARD_SELLER_PHONE:'fixture', POSTCARD_SELLER_EMAIL:'fixture',
});
await request('mock-payment',{body:{outcome:'approve'},token},503);
await request('payapp/notify',{body:{}},404);
await request('payapp/start',{body:{}},401);
sql(`update postcard.settings set value='0' where key='mock_checkout_enabled';
    update postcard.settings set value='1' where key='payapp_checkout_enabled';
    insert into postcard.settings values ('analytics_environment','production') on conflict(key) do update set value='production';`);
const dbOnly = globalThis.fetch;
let pgCalls = 0, attempt;
globalThis.fetch = async (url, options) => {
    if (String(url)!=='https://api.payapp.kr/oapi/v2') return dbOnly(url,options);
    pgCalls++;
    const form = new URLSearchParams(options.body);
    assert.equal(form.get('cmd'),'payrequest');
    assert.equal(form.get('price'),'3900');
    assert.equal(form.get('recvphone'),identity.senderPhone);
    assert.equal(form.get('feedbackurl'),origin+'/api/payapp/feedback');
    assert.equal(form.get('returnurl'),origin+'/api/payapp/return');
    assert.equal(form.get('smsuse'),'n');
    attempt = form.get('var1');
    return new Response(new URLSearchParams({state:'1',mul_no:'42001',payurl:'https://payapp.kr/L/42001'}));
};
const paidBody = {...body,requestId:randomUUID(),analytics:context()};
const purchase = (await request('orders',{body:paidBody})).data;
assert.equal(purchase.checkoutUrl, origin + '/pay/');
assert.equal((await request('orders',{body:paidBody})).data.orderId,purchase.orderId);
const checkout = {body:{},token:purchase.ownerToken};
for (let i=0;i<2;i++) {
    assert.deepEqual((await request('payapp/start',checkout)).data,{status:'ready',payUrl:'https://payapp.kr/L/42001'});
}
assert.equal(pgCalls,1);
const status = async () => (await request('order',{token:purchase.ownerToken})).data.status;
assert.equal(await status(),'pending');
const signed = {userid:'fixture',linkkey:'key',linkval:'val',responsedate:'20261212093000',
    hash:createHash('sha256').update('fixture20261212093000secret').digest('hex'),
    price:'3900',pay_state:'4',var1:attempt,mul_no:'42001'};
async function notify(overrides={}, expected=200) {
    const headers = {host:new URL(origin).hostname,'content-type':'application/x-www-form-urlencoded; charset=UTF-8'};
    const res = {setHeader(){},status(code){this.code=code;return this;},end(body){this.body=body;}};
    await bridge({method:'POST',query:{route:'payapp/feedback'},headers,body:new URLSearchParams({...signed,...overrides}).toString()},res);
    assert.equal(res.code,expected);
    assert.equal(res.body,expected===200?'SUCCESS':'FAIL');
}
await notify({price:'3901'},400);
await notify({hash:'bad'},400);
await notify({mul_no:'42002'},409);
assert.equal(await status(),'pending');
await notify();
await notify();
assert.equal(await status(),'paid');
assert.equal(sql("select count(*) from postcard.order_approvals where orderid='"+purchase.orderId+"';"),'1');
assert.equal(sql("select count(*) from postcard.sms_outbox where kind='paid' and ref='"+purchase.orderId+"';"),'1');
assert.equal(sql("select count(*) from postcard.analytics_outbox where production and event='payment_succeeded' and properties->>'provider'='payapp';"),'1');
sql("update postcard.settings set value='0' where key='payapp_checkout_enabled';");
await notify({pay_state:'9'});
await notify();
assert.equal(await status(),'cancelled');
assert.equal((await request('order',{token:purchase.ownerToken})).data.paymentReversed,true);
assert.equal(pgCalls,1);
console.log('Offline PayApp HTTP → RPC → approval, SMS, analytics and reversal passed.');

// Drain those exact rows, rather than baking copies of the event schema into
// the test. Intercept both sides, including the same US receipt as production.
const settings = {
    POSTCARD_SUPABASE_URL:'https://offline.supabase.co',POSTCARD_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',
    POSTCARD_ANALYTICS_WORKER_TOKEN:'b'.repeat(64),POSTCARD_ANALYTICS_ENABLED:'1',
    POSTCARD_ANALYTICS_ENV:'production',POSTCARD_POSTHOG_KEY:'phc_offline',
};
sql("insert into postcard.settings values ('analytics_worker_sha256',postcard.customer_digest(repeat('b',64)));");
const captures = [];
const transport = async (url, options) => {
    const data = JSON.parse(options.body);
    if (String(url) === 'https://us.i.posthog.com/i/v0/e/') {
        captures.push(data);
        return Response.json({status:'Ok'});
    }
    assert.equal(String(url),settings.POSTCARD_SUPABASE_URL+'/rest/v1/rpc/postcard_analytics_worker');
    const values = [data.p_token,data.p_action,data.p_uuid,data.p_lease].map(value => {
        if (value === undefined) return 'null';
        assert.match(value,/^[a-z0-9-]+$/);
        return "'" + value + "'";
    });
    const result = sql('set role anon; select public.postcard_analytics_worker('+values.join(',')+');');
    return Response.json(JSON.parse(result));
};
const drained = await runAnalytics(settings,transport);
assert.deepEqual(drained,{sent:captures.length,rejected:0,stale:0,retry:0});
for (const event of ['payment_succeeded','payment_cancelled']) {
    const matches = captures.filter(item => item.event === event);
    assert.equal(matches.length,1);
    assert.equal(matches[0].properties.provider,'payapp');
    assert.equal(matches[0].distinct_id,paidBody.analytics.distinct_id);
}
for (const denied of [identity.senderName,identity.senderPhone,body.message,purchase.ownerToken,purchase.orderId,attempt]) {
    assert.ok(!JSON.stringify(captures).includes(denied));
}
assert.equal((await runAnalytics(settings,transport)).sent,0);
console.log('PostgreSQL → analytics worker → synthetic PostHog receipt passed.');

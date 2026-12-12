// Called by test-postgres.sh only. Exercise the real bridge + SQL across sessions
// without a network or an external message provider. pg_cron is a job registry here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import bridge from '../api/bridge.mjs';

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
for (const op of ['produce','ship']) await request(adminRoute+'/'+op,{cookie,body:{}});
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
await request('lookup/logout',{cookie:customer,body:{}});
await request('lookup/order',{cookie:customer,token:reference},401);
console.log('Guest checkout → registered address → shipment → authenticated return passed.');

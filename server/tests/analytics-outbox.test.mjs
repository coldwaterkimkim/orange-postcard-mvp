import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { adminLogin, authenticate, draft, fixture } from './helpers.mjs';
import { drainAnalytics, sqliteQueue } from '../analytics-queue.mjs';
import { openAnalytics } from '../analytics-store.mjs';
import { openStore } from '../orders.mjs';
import { runAnalytics } from '../../scripts/analytics-worker.mjs';

const ids = () => ({ journey_id: randomUUID(), visit_id: randomUUID(), distinct_id: randomUUID() });
const registration = { postcode: '12345', baseAddress: '가상시 합성로', detailAddress: '상세합성주소' };
const all = db => db.prepare('SELECT * FROM analytics_outbox ORDER BY rowid').all()
    .map(row => ({ ...row, properties: JSON.parse(row.properties) }));

test('idempotent checkout, approval, recipient, production and shipping share only the anonymous order key', async t => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const app = await fixture(t, { clock: () => now, adminPassword: 'local-operator' });
    const headers = await adminLogin(app, 'local-operator');
    const analytics = ids();
    const input = draft({ analytics });
    const buyer = await app.create(input);
    assert.deepEqual(await app.create({ ...input, analytics: ids() }), buyer);
    assert.equal((await app.call('/api/orders', { body: draft({ analytics: { ...ids(), order_key: randomUUID() } }) })).status, 400);
    for (const outcome of ['fail', 'fail', 'cancel', 'approve', 'approve']) await app.pay(buyer.ownerToken, outcome);
    const owner = async () => (await app.call('/api/order', { token: buyer.ownerToken })).body;
    const { analyticsKey, shareKey, shareToken } = await owner();
    assert.notEqual(analyticsKey, buyer.orderId);
    assert.notEqual(shareKey, shareToken);
    for (let i = 0; i < 5; i++) assert.equal((await owner()).analyticsKey, analyticsKey);
    for (const key of [analyticsKey, shareKey]) {
        assert.ok((await app.call('/api/order', { token: key })).status >= 400);
        assert.ok((await app.call('/api/address', { token: key })).status >= 400);
    }
    const recipient = (await app.call('/api/gift-address', { token: shareToken })).body;
    assert.equal(recipient.analyticsKey, analyticsKey);
    assert.equal(recipient.shareKey, shareKey);
    now += 9000;
    const visitor = ids();
    const body = { ...registration, analytics: { ...visitor, method: 'manual', share_mode: 'gift' } };
    const register = () => app.call('/api/address', { token: shareToken, body });
    assert.equal((await register()).status, 200);
    assert.equal((await register()).status, 200);
    for (const action of ['produce', 'produce', 'ship', 'ship']) {
        now += 1000;
        const response = await app.call('/api/admin/orders/' + buyer.orderId + '/' + action, {
            headers, body: action === 'ship' ? { trackingNumber: '0123456789012' } : {} });
        assert.equal(response.status, 200);
    }
    await app.stop();
    await app.boot();
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const events = all(db);
    const one = event => {
        const rows = events.filter(row => row.event === event);
        assert.equal(rows.length, 1, event);
        return rows[0];
    };
    for (const name of ['order_created', 'payment_failed', 'payment_cancelled', 'payment_succeeded', 'address_registered',
        'production_ready', 'production_completed', 'shipment_registered']) assert.equal(one(name).properties.order_key, analyticsKey);
    assert.equal(one('payment_succeeded').distinctId, analytics.distinct_id);
    assert.equal(one('payment_succeeded').properties.journey_id, analytics.journey_id);
    const address = one('address_registered');
    assert.equal(address.distinctId, visitor.distinct_id);
    assert.deepEqual(address.properties, { actor: 'recipient_link', method: 'manual', version: 1, share_mode: 'gift',
        order_key: analyticsKey, share_key: shareKey, elapsed: 9, visit_id: visitor.visit_id, journey_id: visitor.journey_id });
    for (const raw of [...Object.values(registration), ...Object.values(input).filter(v => typeof v === 'string'),
        buyer.orderId, buyer.ownerToken, shareToken]) assert.ok(!JSON.stringify(events).includes(raw), raw);
    assert.equal(events.filter(row => row.event === 'sms_delivered').length, 0);
});

test('verification and guest reply emit results once without counting inbox simulation as delivery', async t => {
    const app = await fixture(t, { adminPassword: 'local-operator' });
    const identity = { senderName: '시험발신인', senderPhone: '01099990000' };
    const guest = { ...identity, requestId: randomUUID(), body: '가상문의 원문' };
    const { id } = (await app.call('/api/inquiries', { body: guest })).body;
    await app.call('/api/inquiries', { body: guest });
    await app.call('/api/lookup/verify', { body: { challengeId: 'a'.repeat(48), code: '123456' } });
    const customer = await authenticate(app, identity);
    const admin = await adminLogin(app, 'local-operator');
    const path = '/api/lookup/inquiries/' + id;
    for (let i = 0; i < 2; i++) {
        await app.call(path + '/notifications', { headers: customer, body: {} });
        await app.call('/api/admin/inquiries/' + id + '/answer', { headers: admin, body: { body: '가상답변 원문' } });
    }
    const key = (await app.call(path, { headers: customer })).body.inquiry.analyticsKey;
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const events = all(db);
    for (const name of ['verification_failed', 'verification_succeeded', 'inquiry_submitted',
        'reply_notification_enabled', 'inquiry_answered']) {
        const rows = events.filter(row => row.event === name);
        assert.equal(rows.length, 1, name);
        if (!name.startsWith('verification')) assert.equal(rows[0].properties.inquiry_key, key);
    }
    assert.ok(!events.some(row => row.event === 'reply_sms_delivered'));
    assert.doesNotMatch(JSON.stringify(events), /시험발신인|01099990000|가상문의|가상답변/);
    assert.ok(!JSON.stringify(events).includes(id));
});

test('transaction rollback, lost ack, stale worker, retry, and rejection all preserve event integrity', () => {
    let now = Date.now();
    const db = new DatabaseSync(':memory:');
    try {
        db.exec(`CREATE TABLE orders(orderId TEXT PRIMARY KEY,status TEXT,amount INTEGER,createdAt INTEGER,paymentUpdatedAt INTEGER);
            CREATE TABLE order_approvals(orderId TEXT,approvedAt INTEGER);
            CREATE TABLE addresses(orderId TEXT,readyAt INTEGER,producedAt INTEGER,shippedAt INTEGER);
            CREATE TABLE inquiries(id TEXT PRIMARY KEY,orderId TEXT,createdAt INTEGER,replySmsEnabled INTEGER);
            CREATE TABLE inquiry_replies(inquiryId TEXT,createdAt INTEGER);
            CREATE TABLE lookup_challenges(id TEXT);
            CREATE TABLE inbox_messages(orderId TEXT,type TEXT);
            CREATE TABLE inquiry_answer_messages(inquiryId TEXT,createdAt INTEGER);
            CREATE TABLE address_events(orderId TEXT,kind TEXT,at INTEGER);
            CREATE TABLE fulfillment_incidents(orderId TEXT,kind TEXT,at INTEGER);
            CREATE TABLE local_sms_events(kind TEXT,ref TEXT,state TEXT,createdAt INTEGER);`);
        const analytics = openAnalytics(db, () => now);
        const create = () => db.prepare("INSERT INTO orders VALUES ('synthetic','pending',3900,?,NULL)").run(now);
        db.exec('BEGIN');
        create();
        assert.equal(all(db).length, 1);
        db.exec('ROLLBACK');
        assert.equal(all(db).length, 0);
        create();
        const queue = sqliteQueue(db, () => now);
        const first = queue.claim();
        assert.equal(queue.claim(), null);
        now += 60001;
        const second = queue.claim();
        assert.equal(first.uuid, second.uuid);
        assert.equal(first.timestamp, second.timestamp);
        assert.equal(queue.finish(first.uuid, first.lease, 'sent'), false);
        assert.equal(queue.finish(second.uuid, second.lease, 'retry'), true);
        assert.equal(queue.claim(), null);
        now += 10001;
        const third = queue.claim();
        assert.equal(third.uuid, first.uuid);
        assert.equal(queue.finish(third.uuid, third.lease, 'sent'), true);
        assert.equal(queue.claim(), null);
        const keys = analytics.keys('synthetic');
        db.exec(`INSERT INTO address_events VALUES ('synthetic','hold',1000),('synthetic','reissue',2000);
            INSERT INTO fulfillment_incidents VALUES ('synthetic','returned',3000),('synthetic','reshipped',4000);
            INSERT INTO inquiries VALUES ('support',NULL,1000,0);
            INSERT INTO local_sms_events(kind,ref,state,createdAt) VALUES ('reply','support','accepted',3000);
            UPDATE local_sms_events SET state='failed';
            UPDATE local_sms_events SET state='delivered';
            UPDATE local_sms_events SET state='delivered';`);
        const messageKeys = all(db).filter(item => item.event.includes('sms_')).map(item => item.properties.message_key);
        assert.equal(new Set(messageKeys).size, 1);
        assert.match(messageKeys[0], /^[0-9a-f-]{36}$/);
        assert.equal(analytics.keys('synthetic').analyticsKey, keys.analyticsKey);
        assert.notEqual(analytics.keys('synthetic').shareKey, keys.shareKey);
        assert.deepEqual(all(db).map(row => row.event), ['order_created', 'order_held', 'address_correction_requested',
            'shipment_returned', 'shipment_resent', 'inquiry_submitted', 'sms_queued', 'sms_failed', 'reply_sms_delivered', 'sms_delivered']);
    } finally { db.close(); }
});

test('PostHog outage affects only delivery, and a corrupt payload never leaves the worker', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const store = openStore(app.filename, () => now);
    t.after(() => store.close());
    const { ownerToken } = store.create(draft());
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const queue = sqliteQueue(db, () => now);
    let failed;
    const outage = await drainAnalytics(queue, async item => { failed = item; throw Error('timeout'); });
    assert.equal(outage.retry, 1);
    store.applyPaymentResult(ownerToken, { status: 'paid' });
    assert.equal(store.order(ownerToken).status, 'paid');
    db.exec(`UPDATE analytics_outbox SET properties='{"body":"private"}' WHERE event='sms_queued'`);
    now += 5001;
    const delivered = [];
    const resumed = await drainAnalytics(queue, async item => delivered.push(item));
    assert.equal(resumed.sent, 2);
    assert.equal(resumed.rejected, 1);
    const retried = delivered.find(item => item.uuid === failed.uuid);
    assert.equal(retried.distinct_id, failed.distinct_id);
    assert.equal(retried.timestamp, failed.timestamp);
    assert.equal(queue.claim(), null);
});

test('worker opt-in, restricted RPC and capture targets never share secrets or leases', async () => {
    const env = { POSTCARD_ANALYTICS_WORKER_TOKEN: 'a'.repeat(64), POSTCARD_ANALYTICS_ENV: 'production',
        POSTCARD_SUPABASE_URL: 'https://fixture.supabase.co', POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
        POSTCARD_POSTHOG_KEY: 'phc_fixture' };
    const calls = [];
    const item = { event: 'payment_succeeded', properties: { provider: 'other', amount: 3900, order_key: randomUUID() },
        distinct_id: randomUUID(), uuid: randomUUID(), lease: randomUUID(), timestamp: new Date().toISOString(), production: true };
    const send = async (url, options) => {
        calls.push({ url: String(url), ...options });
        return Response.json([item, 1, true, null][calls.length - 1]);
    };
    assert.deepEqual(await runAnalytics(env, send), { enabled: false });
    assert.equal(calls.length, 0);
    assert.equal((await runAnalytics({ ...env, POSTCARD_ANALYTICS_ENABLED: '1' }, send)).sent, 1);
    assert.equal(calls.length, 4);
    assert.ok(!JSON.stringify(calls[1]).includes(item.lease));
    assert.ok(!JSON.stringify(calls[1]).includes(env.POSTCARD_ANALYTICS_WORKER_TOKEN));
    assert.equal(JSON.parse(calls[2].body).p_lease, item.lease);
    assert.equal(JSON.parse(calls[2].body).p_action, 'sent');
    assert.equal(JSON.parse(calls[1].body).uuid, item.uuid);
    assert.ok(!JSON.stringify(calls[0]).includes(env.POSTCARD_POSTHOG_KEY));
});

test('verification uses the purpose saved at issuance and never trusts a replacement on verify', async t => {
    const app = await fixture(t);
    const identity = { senderName: '모의사용자', senderPhone: '01077778888' };
    const start = purpose => app.call('/api/lookup/start', { body: { ...identity, purpose } });
    assert.equal((await start('private text')).status, 400);
    const { challengeId } = (await start('reply_notification')).body;
    await app.stop();
    await app.boot();
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const { code } = db.prepare('SELECT code FROM lookup_challenges WHERE id=?').get(challengeId);
    const verify = body => app.call('/api/lookup/verify', { body: { challengeId, code, ...body } });
    assert.equal((await verify({ purpose: 'lookup' })).status, 400);
    assert.equal((await verify({ code: code === '111111' ? '222222' : '111111' })).status, 401);
    assert.equal((await verify({})).status, 200);
    const events = all(db);
    assert.deepEqual(events.filter(row => row.event.startsWith('verification_')).map(row => row.properties.purpose),
        ['reply_notification', 'reply_notification']);
    assert.ok(!JSON.stringify(events).includes(challengeId));
    assert.ok(!JSON.stringify(events).includes(db.prepare("SELECT id FROM local_sms_events WHERE kind='otp'").get().id));
});

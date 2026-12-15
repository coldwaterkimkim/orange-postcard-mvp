import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { draft, fixture } from './helpers.mjs';

const sender = { senderName: '보낸분', senderPhone: '01000000000' };
const smsFrom = '01000001111';
const minute = 60_000;
const startCode = (app, body = sender, origin) => app.call('/api/lookup/start', { body, origin });
const list = (app, cookie, origin) => app.call('/api/lookup/orders', { headers: cookie ? { Cookie: cookie } : {}, origin });

async function getCode(app, body = sender, origin) {
    const { status, body: result } = await startCode(app, body, origin);
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(result), ['challengeId']);
    const sms = (await app.call('/api/inbox')).body.messages.find(m => m.type === 'lookup-code' && m.phone === body.senderPhone);
    assert.deepEqual(Object.keys(sms).sort(), ['createdAt', 'fromPhone', 'id', 'phone', 'text', 'type']);
    assert.equal(sms.fromPhone, smsFrom);
    assert.ok(Number.isFinite(Date.parse(sms.createdAt)));
    return { ...result, code: sms.text.match(/\b[0-9]{6}\b/)[0] };
}

async function verify(app, credentials, origin = app.origin, cookie) {
    const response = await fetch(origin + '/api/lookup/verify', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
        body: JSON.stringify(credentials),
    });
    const header = response.headers.get('set-cookie');
    if (response.ok) {
        assert.match(header, /; HttpOnly(;|$)/i);
        assert.match(header, /; SameSite=Strict(;|$)/i);
        assert.match(header, /; Path=\/api\/lookup(;|$)/);
        assert.doesNotMatch(header, /Domain=/i);
        assert.deepEqual(await response.json(), { ok: true });
    } else {
        assert.equal(header, null);
        assert.deepEqual(Object.keys(await response.json()), ['error']);
    }
    return { status: response.status, cookie: header?.split(';')[0] };
}

test('localhost delivers the mock code; the lookup session lists only this sender’s paid orders in approval order', async t => {
    let now = Date.now();
    const app = await fixture(t, { host: '0.0.0.0', smsFrom, clock: () => now });
    const origin = app.lan || app.origin;
    const recent = await app.create({ receiverName: '최근' });
    const first = await app.create({ receiverName: '먼저' });
    await app.create();
    for (const outcome of ['cancel', 'fail']) await app.pay((await app.create()).ownerToken, outcome);
    for (const other of [{ senderName: '다른분' }, { senderPhone: '01000002222' }]) {
        await app.pay((await app.create(other)).ownerToken, 'approve');
    }
    assert.equal((await list(app, undefined, origin)).status, 401);
    const challenge = await getCode(app, sender, origin);
    if (app.lan) assert.equal((await app.call('/api/inbox', { origin })).status, 403);
    assert.equal((await list(app, 'postcard_lookup=' + recent.ownerToken, origin)).status, 401);
    const verified = await verify(app, challenge, origin);
    assert.equal(verified.status, 200);
    const cookie = verified.cookie;
    assert.equal((await verify(app, challenge, origin)).status, 401);
    assert.deepEqual((await list(app, cookie, origin)).body, { orders: [] });

    await app.pay(first.ownerToken, 'approve');
    await app.pay(recent.ownerToken, 'approve');  // Same millisecond; actual approvals reverse creation order.
    const { shareToken } = (await app.call('/api/order', { token: first.ownerToken })).body;
    await app.call('/api/address', { token: shareToken, body: { postcode: '00000', baseAddress: '합성로', detailAddress: '모의동' } });
    await app.call('/api/inbox/preview', { body: { orderId: first.orderId, type: 'shipped' } });
    const { orders } = (await list(app, cookie, origin)).body;
    assert.deepEqual(orders.map(o => o.orderId), [recent.orderId, first.orderId]);
    for (const [i, order] of orders.entries()) {
        const expected = i === 0 ? recent : first;
        assert.deepEqual(order, {
            orderId: expected.orderId, receiverName: i === 0 ? '최근' : '먼저',
            addressRegistered: i !== 0, fulfillmentStatus: i === 0 ? 'awaiting_address' : 'ready_to_produce',
            postcardNumber: (await app.call('/api/order', { token: expected.ownerToken })).body.postcardNumber,
        });
    }
    assert.equal((await app.call('/api/lookup/orders', { token: shareToken })).status, 401);
    assert.equal((await app.call('/api/lookup/orders', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-site' } })).status, 403);
    assert.equal((await app.call('/api/lookup/logout', { body: {}, headers: { Cookie: cookie, Origin: 'https://unrelated.invalid' } })).status, 403);
    await app.stop();
    await app.boot();
    assert.deepEqual((await list(app, cookie)).body, { orders });
    now += minute;
    const other = await verify(app, await getCode(app, { ...sender, senderName: '다른이름' }), app.origin, cookie);
    assert.equal(other.status, 200);
    assert.equal((await list(app, cookie)).status, 401);
    assert.deepEqual((await list(app, other.cookie)).body, { orders: [] });
    const logout = await fetch(app.origin + '/api/lookup/logout', { method: 'POST', headers: { Cookie: other.cookie, Origin: app.origin } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await list(app, other.cookie)).status, 401);
});

test('authenticated sender lookup follows actual production and shipment without exposing operator details', async t => {
    const password = 'synthetic-operator-password';
    const app = await fixture(t, { smsFrom, adminPassword: password });
    const buyer = await app.create();
    await app.pay(buyer.ownerToken, 'approve');
    await app.call('/api/address', { token: buyer.ownerToken, body: { postcode: '00000', baseAddress: '시험로', detailAddress: '' } });
    const { cookie } = await verify(app, await getCode(app));
    const login = await fetch(app.origin + '/api/admin/login', { method: 'POST',
        headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
    const path = '/api/admin/orders/' + buyer.orderId;
    assert.equal((await app.call(path, { headers: { Cookie: cookie } })).status, 401);
    const before = (await list(app, cookie)).body.orders[0];
    assert.equal(before.fulfillmentStatus, 'ready_to_produce');
    for (const [action, fulfillmentStatus] of [['produce', 'ready_to_ship'], ['ship', 'shipped']]) {
        const body = action === 'ship' ? { trackingNumber: '0123456789012' } : {};
        assert.equal((await app.call(path + '/' + action, { headers, body })).status, 200);
        assert.deepEqual((await list(app, cookie)).body, { orders: [{ ...before, fulfillmentStatus,
            ...(action === 'ship' && { ...body, deliveredAt: null, lastTrackedAt: null }) }] });
    }
});

test('resend and guessing limits survive restarts; expiry and consumption use the server clock', async t => {
    let now = Date.now();
    const app = await fixture(t, { smsFrom, clock: () => now });
    const initial = await getCode(app);
    assert.equal((await startCode(app, { ...sender, senderName: '다른이름' })).status, 429);
    now += minute;
    const second = await getCode(app);
    assert.equal((await verify(app, initial)).status, 401);
    const wrong = { ...second, code: second.code === '000000' ? '000001' : '000000' };
    for (let i = 0; i < 4; i++) assert.equal((await verify(app, wrong)).status, 401);
    await app.stop();
    await app.boot();
    assert.equal((await verify(app, wrong)).status, 401);
    assert.equal((await verify(app, second)).status, 401);
    now += minute;
    const expired = await getCode(app);
    now += 3 * minute;
    assert.equal((await verify(app, expired)).status, 401);
    assert.ok(!(await app.call('/api/inbox')).body.messages.some(m => m.type === 'lookup-code'));
    const fresh = await getCode(app);
    const attempts = await Promise.all([verify(app, fresh), verify(app, fresh)]);
    assert.deepEqual(attempts.map(a => a.status).sort(), [200, 401]);
    const session = attempts.find(a => a.status === 200).cookie;
    now += minute;
    await getCode(app);
    now += minute;
    assert.equal((await startCode(app)).status, 429);
    now += 28 * minute;
    assert.equal((await list(app, session)).status, 401);
    now += 30 * minute;
    assert.equal((await startCode(app)).status, 200);
});

test('per-peer budgets apply across phone numbers and challenge IDs, including non-matching identities', async t => {
    let now = Date.now();
    const app = await fixture(t, { smsFrom, clock: () => now });
    const first = await getCode(app);
    for (let i = 1; i < 30; i++) {
        const senderPhone = '010' + String(i).padStart(8, '0');
        assert.equal((await startCode(app, { ...sender, senderPhone })).status, 200);
    }
    assert.equal((await startCode(app, { ...sender, senderPhone: '01000009999' })).status, 429);
    const unknown = { challengeId: '0'.repeat(48), code: '000000' };
    for (let i = 0; i < 30; i++) assert.equal((await verify(app, unknown)).status, 401);
    assert.equal((await verify(app, first)).status, 429);
    now += 10 * minute;
    assert.equal((await verify(app, first)).status, 401);
});

test('legacy unnamed order retry and owner link survive; history without reliable dates falls back after known approvals', async t => {
    const app = await fixture(t, { smsFrom });
    const unnamed = draft();
    const old = (await app.call('/api/orders', { body: unnamed })).body;
    const unknown = await app.create();
    const known = await app.create();
    for (const order of [old, unknown, known]) await app.pay(order.ownerToken, 'approve');
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        db.exec('DROP TABLE order_approvals');
        db.prepare('DELETE FROM postcard_numbers WHERE orderId=?').run(unknown.orderId);
        db.prepare("UPDATE orders SET senderName='' WHERE orderId=?").run(old.orderId);
    } finally { db.close(); }
    await app.boot();
    for (const senderName of ['', undefined]) {
        assert.equal((await app.call('/api/orders', { body: draft({ senderName }) })).status, 400);
        const retry = await app.call('/api/orders', { body: { ...unnamed, senderName } });
        assert.equal(retry.status, 200);
        assert.equal(retry.body.ownerToken, old.ownerToken);
        assert.equal((await startCode(app, { ...sender, senderName })).status, 400);
    }
    assert.equal((await app.call('/api/order', { token: old.ownerToken })).body.status, 'paid');
    const latest = await app.create();
    await app.pay(latest.ownerToken, 'approve');
    const { cookie } = await verify(app, await getCode(app));
    const orders = (await list(app, cookie)).body.orders;
    assert.deepEqual(orders.map(o => o.orderId), [latest.orderId, known.orderId, unknown.orderId]);
    assert.ok(orders[1].postcardNumber);
    assert.ok(!Object.hasOwn(orders[2], 'postcardNumber'));
});

test('my-postcards is a served build page with a canonical URL and same-origin policy', async t => {
    const app = await fixture(t);
    await mkdir(join(app.dist, 'my-postcards'));
    await writeFile(join(app.dist, 'my-postcards/index.html'), '<html><head></head><body>내 엽서</body></html>');
    const page = await fetch(app.origin + '/my-postcards');
    assert.equal(page.url, app.origin + '/my-postcards/');
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.match(await page.text(), /내 엽서/);
});

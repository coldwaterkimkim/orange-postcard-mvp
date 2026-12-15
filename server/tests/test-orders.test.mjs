import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import bridge from '../../api/bridge.mjs';
import { adminLogin, authenticate, draft, fixture } from './helpers.mjs';

const password = randomUUID();
const controls = '/api/admin/test-orders';
const prefix = '/api/admin/sandbox/';
const sender = { senderName: '테스트발신', senderPhone: '01000000000' };

test('only a local administrator can open, seed, exercise or reset the isolated shop', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const customer = await authenticate(app, sender);
    const headers = await adminLogin(app, password);
    for (const [route, body] of [['/open', {}], ['', { stage: 'shipped' }], ['/reset', {}]]) {
        for (const unauthorized of [undefined, customer]) {
            assert.equal((await app.call(controls + route, { headers: unauthorized, body })).status, 401);
        }
        assert.equal((await app.call(controls + route, { headers: { ...headers, Origin: 'https://unrelated.invalid' }, body })).status, 403);
        assert.equal((await app.call(controls + route, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
        const response = { setHeader() {}, status(code) { this.code = code; return this; }, json() {} };
        await bridge({ method: 'POST', query: { route: 'admin/test-orders' + route }, headers, body }, response);
        assert.equal(response.code, 404);
    }
    for (const body of [{}, { stage: 'unknown' }, { stage: 'shipped', senderPhone: '01000000000' }]) {
        assert.equal((await app.call(controls, { headers, body })).status, 400);
    }
    const { origin } = (await app.call(controls + '/open', { headers, body: {} })).body;
    assert.notEqual(app.origin, origin);
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    assert.equal((await app.call('/api/orders', { headers, origin, body: draft() })).status, 404);
    assert.equal((await app.call(prefix + 'orders', { origin, body: draft() })).status, 401);
    assert.equal((await app.call(prefix + 'inbox', { origin, headers: customer })).status, 401);
    assert.equal((await app.call(prefix + 'orders', { headers, body: draft() })).status, 404);
    assert.equal((await app.call(prefix + 'orders', { headers, origin, body: draft() })).status, 200);
    assert.equal((await app.call('/api/admin/logout', { headers, body: {} })).status, 200);
    assert.equal((await app.call(prefix + 'inbox', { origin, headers })).status, 401);
    const renewed = await adminLogin(app, password);
    now += 60 * 60_000;
    assert.equal((await app.call(controls + '/reset', { headers: renewed, body: {} })).status, 401);
    assert.equal((await app.call(prefix + 'orders', { origin, headers: renewed, body: draft() })).status, 401);
});

test('seven reproducible stages, links, numbers, inbox and lookup stay inside a disposable SQLite shop', async t => {
    const app = await fixture(t, { adminPassword: password });
    const headers = await adminLogin(app, password);
    const regular = await app.create(sender);
    await app.pay(regular.ownerToken, 'approve');
    const customer = await authenticate(app, sender);
    const normalInbox = await app.call('/api/inbox');
    const normalQueue = await app.call('/api/admin/orders', { headers });
    const normalLookup = await app.call('/api/lookup/orders', { headers: customer });
    const open = () => app.call(controls + '/open', { headers, body: {} });
    const [first, second] = await Promise.all([open(), open()]);
    assert.deepEqual(first, second);
    const { origin } = first.body;
    const call = (path, options) => app.call(prefix + path, { origin, headers, ...options });
    const create = stage => app.call(controls, { headers, body: { stage } });
    const stages = ['awaiting_address', 'ready_to_produce', 'ready_to_ship', 'shipped', 'delivered', 'failed', 'cancelled'];
    let initial;
    for (const stage of stages) {
        const { status, body: seeded } = await create(stage);
        assert.equal(status, 200);
        assert.equal(seeded.stage, stage);
        assert.equal(seeded.origin, origin);
        assert.equal(seeded.ownerToken, undefined);
        const accessPath = 'test-orders/' + seeded.orderId;
        assert.equal((await call(accessPath, { headers: {} })).status, 401);
        assert.equal((await app.call(prefix + accessPath, { headers })).status, 404);
        const { ownerToken } = (await call(accessPath)).body;
        const { body: order } = await call('order', { token: ownerToken });
        assert.equal(order.orderId, seeded.orderId);
        assert.equal(order.fulfillmentStatus ?? order.status, stage);
        if (stage === 'shipped' || stage === 'delivered') {
            assert.match(order.trackingNumber, /^[0-9]{13}$/);
            assert.equal(!!order.deliveredAt, stage === 'delivered');
        }
        assert.equal((await app.call('/api/order', { token: ownerToken })).status, 404);
        assert.equal((await app.call('/api/admin/orders/' + seeded.orderId, { headers })).status, 404);
        if (order.status === 'paid') {
            assert.equal(order.postcardNumber.sequence, stages.indexOf(stage) + 1);
            assert.equal(order.shareToken, seeded.shareToken);
            for (const path of ['address', 'gift-address']) {
                assert.equal((await call(path, { token: seeded.shareToken })).body.registered, stage !== 'awaiting_address');
            }
            assert.equal((await call('order', { token: seeded.shareToken })).status, 404);
        } else {
            assert.equal(seeded.shareToken, undefined);
            assert.equal(order.postcardNumber, undefined);
        }
        initial ??= { ...seeded, ownerToken };
    }
    assert.equal((await call('order', { token: regular.ownerToken })).status, 404);
    assert.equal((await app.call('/api/admin/orders', { origin, headers })).body.orders.length, 7);
    const messages = (await call('inbox')).body.messages;
    assert.equal(messages.filter(m => m.type === 'paid').length, 5);
    assert.equal(messages.filter(m => m.type === 'address').length, 4);
    assert.equal(messages.filter(m => m.type === 'shipped').length, 2);
    assert.equal(messages.filter(m => m.type === 'arrival').length, 1);
    assert.ok(messages.every(m => m.orderId !== regular.orderId));
    const { challengeId } = (await call('lookup/start', { body: sender })).body;
    const code = (await call('inbox')).body.messages.find(m => m.type === 'lookup-code').text.match(/\b\d{6}\b/)[0];
    const verified = await fetch(origin + prefix + 'lookup/verify', {
        method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, code }),
    });
    assert.equal(verified.status, 200);
    const cookie = verified.headers.get('set-cookie');
    assert.match(cookie, /Path=\/api\/admin\/sandbox\/lookup;/);
    const sandboxSession = { Cookie: headers.Cookie + '; ' + cookie.split(';')[0] };
    assert.equal((await call('lookup/orders', { headers: sandboxSession })).body.orders.length, 5);
    assert.equal((await app.call('/api/lookup/orders', { headers: sandboxSession })).status, 401);
    assert.equal((await app.call(controls + '/reset', { headers, body: {} })).status, 200);
    const fresh = (await open()).body.origin;
    assert.equal((await app.call('/api/admin/orders', { headers, origin: fresh })).body.orders.length, 0);
    assert.equal((await call('test-orders/' + initial.orderId, { origin: fresh })).status, 404);
    assert.equal((await call('order', { origin: fresh, token: initial.ownerToken })).status, 404);
    assert.equal((await call('address', { origin: fresh, token: initial.shareToken })).status, 404);
    assert.equal((await call('lookup/orders', { origin: fresh, headers: sandboxSession })).status, 401);
    assert.deepEqual((await call('inbox', { origin: fresh })).body.messages, []);
    const next = (await create('awaiting_address')).body;
    const nextAccess = (await call('test-orders/' + next.orderId, { origin: fresh })).body;
    assert.equal((await call('order', { origin: fresh, token: nextAccess.ownerToken })).body.postcardNumber.sequence, 1);
    assert.deepEqual(await app.call('/api/inbox'), normalInbox);
    assert.deepEqual(await app.call('/api/admin/orders', { headers }), normalQueue);
    assert.deepEqual(await app.call('/api/lookup/orders', { headers: customer }), normalLookup);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { request } from 'node:http';
import { symlink } from 'node:fs/promises';
import { draft, fixture } from './helpers.mjs';

test('concurrent checkout retries share one durable order and the server owns price', async t => {
    const app = await fixture(t);
    const body = draft();
    const results = await Promise.all(Array.from({ length: 6 }, () => app.call('/api/orders', { body })));
    for (const result of results) assert.deepEqual(result, results[0]);
    const order = results[0].body;
    assert.deepEqual(Object.keys(order).sort(), ['amount', 'checkoutUrl', 'orderId', 'ownerToken', 'status']);
    assert.equal(order.amount, 3900);
    assert.equal(order.checkoutUrl, '/pay/');
    assert.equal(order.status, 'pending');
    assert.match(order.ownerToken, /^[0-9a-f]{64}$/);
    await app.stop();
    await app.boot();
    assert.deepEqual((await app.call('/api/orders', { body })).body, order);
    assert.equal((await app.call('/api/orders', { body: { ...body, message: '다른 내용' } })).status, 409);
    assert.equal((await app.call('/api/orders', { body: draft({ amount: 1 }) })).status, 400);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1); } finally { db.close(); }
    const { analyticsKey, ...state } = (await app.call('/api/order', { token: order.ownerToken })).body;
    assert.match(analyticsKey, /^[a-f0-9-]{36}$/);
    assert.deepEqual(state,
        { orderId: order.orderId, status: 'pending', amount: 3900, addressRegistered: false, fulfillmentStatus: null });
});

test('validates handwriting, contacts, body size, request ID and owner before payment', async t => {
    const app = await fixture(t);
    for (const invalid of [{ message: ' ' }, { message: '가'.repeat(151) }, { message: '🍊' },
        { message: '가\n'.repeat(5) }, { receiverName: ' ' }, { senderPhone: '021230000' },
        { receiverPhone: '012' }, { requestId: '' }]) {
        assert.equal((await app.call('/api/orders', { body: draft(invalid) })).status, 400);
    }
    assert.equal((await app.call('/api/orders', { body: draft({ message: '가'.repeat(9000) }) })).status, 413);
    const order = await app.create({ receiverPhone: '07000000000' });
    assert.equal((await app.call('/api/order')).status, 401);
    assert.equal((await app.pay('a'.repeat(64), 'approve')).status, 404);
    assert.equal((await app.pay(order.ownerToken, 'paid')).status, 400);
    for (const [outcome, status] of [['fail', 'failed'], ['cancel', 'cancelled'], ['approve', 'paid'],
        ['cancel', 'paid'], ['fail', 'paid'], ['delay', 'paid'], ['approve', 'paid']]) {
        assert.deepEqual((await app.pay(order.ownerToken, outcome)).body, { status });
    }
});

test('a delayed approval survives shutdown, settles on startup and stays paid', async t => {
    const app = await fixture(t);
    const { ownerToken } = await app.create();
    assert.deepEqual((await app.pay(ownerToken, 'delay')).body, { status: 'processing' });
    assert.deepEqual((await app.pay(ownerToken, 'cancel')).body, { status: 'processing' });
    await app.stop();
    await wait(2100);
    await app.boot();
    assert.equal((await app.call('/api/order', { token: ownerToken })).body.status, 'paid');
    assert.deepEqual((await app.pay(ownerToken, 'cancel')).body, { status: 'paid' });
});

test('HTML gets local flags before the app, static serving stays inside the build', async t => {
    const app = await fixture(t);
    const response = await fetch(app.origin + '/write/index.html');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const page = await response.text();
    assert.match(page, /<head><script nonce="[^"]+">window\.__POSTCARD_MOCK__=true;/);
    assert.ok(page.includes(JSON.stringify(app.origin)));
    await symlink(app.filename, join(app.dist, 'main.js'));
    for (const path of ['/main.js', '/.git/config', '/server/dev.mjs', '/package.json', '/db.sqlite']) {
        assert.equal((await fetch(app.origin + path)).status, 404);
    }
});

test('rejects foreign origins, hosts, cross-site browser requests and non-JSON writes', async t => {
    const app = await fixture(t);
    assert.equal((await app.call('/api/orders', { body: draft(), headers: { origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await app.call('/api/orders', { body: draft(), headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await app.call('/api/orders', { body: draft(), headers: { 'content-type': 'text/plain' } })).status, 415);
    const badHost = await new Promise((resolve, reject) => {
        request(app.origin + '/write/', { headers: { Host: 'example.invalid', 'X-Forwarded-Host': 'localhost' } }, res => {
            res.resume(); resolve(res.statusCode);
        }).on('error', reject).end();
    });
    assert.equal(badHost, 403);
    assert.equal((await app.call('/api/order?token=x')).status, 400);
});

test('a second CLI exits with a concise occupied-port error', async t => {
    const app = await fixture(t);
    const child = spawnSync(process.execPath, ['server/dev.mjs'], {
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(app.port), POSTCARD_DB: join(app.root, 'second.sqlite'),
            POSTCARD_ADMIN_PASSWORD: 'synthetic-test-password' },
        encoding: 'utf8', timeout: 3000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /port is already in use/);
    assert.ok(!child.stderr.includes('01000000000'));
});

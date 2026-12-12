import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { authenticate, draft, fixture } from './helpers.mjs';

const sender = { senderName: '보낸분', senderPhone: '01000000000' };
const address = { postcode: '01234', baseAddress: '예시로', detailAddress: '합성동' };
const gift = { title: '선물', description: '받을 주소를 적어 주세요.' };
const operations = [['order'], ['address'], ['address', address], ['order/gift-message', gift],
    ['order/recipient-link-copied', {}], ['order/save-link', {}]];

test('SMS references need a live matching session on every read and mutation, independent of checkout', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const otherName = await authenticate(app, { ...sender, senderName: '다른이름' });
    const otherPhone = await authenticate(app, { ...sender, senderPhone: '01022222222' });
    now += 61_000;
    const request = draft();
    const order = (await app.call('/api/orders', { body: request, headers: otherName })).body;
    const token = order.ownerToken;
    await app.pay(token, 'approve');
    const { shareToken } = (await app.call('/api/order', { token })).body;
    const messages = (await app.call('/api/inbox')).body.messages;
    const { link } = messages.find(m => m.type === 'paid');
    const locator = link.split('#r=')[1];
    assert.match(locator, /^[a-f0-9]{64}$/);
    assert.equal(new Set([locator, shareToken, token]).size, 3);
    assert.equal((await app.call('/api/lookup/orders')).status, 401);
    assert.deepEqual((await app.call('/api/lookup/orders', { headers: otherName })).body, { orders: [] });
    const owner = await authenticate(app, sender);
    for (const [path, body] of operations) {
        const lookup = (ref, headers) => app.call('/api/lookup/' + path, { token: ref, body, headers });
        assert.equal((await app.call('/api/' + path, { token: locator, body, headers: owner })).status, 404);
        assert.equal((await lookup(locator)).status, 401);
        for (const headers of [otherName, otherPhone]) {
            for (const ref of [order.orderId, locator]) assert.equal((await lookup(ref, headers)).status, 404);
        }
        assert.equal((await lookup(shareToken, owner)).status, 404);
    }
    assert.equal((await app.pay(locator, 'approve')).status, 404);
    assert.equal((await app.call('/api/lookup/order', { token: locator, headers: owner })).body.orderId, order.orderId);
    assert.equal((await app.call('/api/lookup/order/gift-message', { token: order.orderId, headers: owner, body: gift })).status, 200);
    assert.equal((await app.call('/api/lookup/order/recipient-link-copied', { token: locator, headers: owner, body: {} })).status, 200);
    assert.deepEqual((await app.call('/api/lookup/address', { token: locator, headers: owner, body: address })).body, { registered: true });
    now += 1_800_000;
    for (const [path, body] of operations) {
        assert.equal((await app.call('/api/' + path, { token, body })).status, 404);
        assert.equal((await app.call('/api/lookup/' + path, { token: locator, headers: owner, body })).status, 401);
    }
    assert.equal((await app.call('/api/orders', { body: request })).status, 409);
    const refreshed = await authenticate(app, sender);
    assert.equal((await app.call('/api/lookup/order', { token: locator, headers: refreshed })).body.addressRegistered, true);
});

test('schema upgrade retires previously mailed control links without rotating recipient links', async t => {
    const app = await fixture(t);
    const order = await app.create();
    const token = order.ownerToken;
    await app.pay(token, 'approve');
    const { shareToken } = (await app.call('/api/order', { token })).body;
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        db.exec('DROP INDEX orders_locator; ALTER TABLE orders DROP COLUMN ownerExpiresAt; ALTER TABLE orders DROP COLUMN locator');
    } finally { db.close(); }
    await app.boot();
    for (const [path, body] of operations) assert.equal((await app.call('/api/' + path, { token, body })).status, 404);
    assert.equal((await app.pay(token, 'approve')).status, 404);
    const headers = await authenticate(app, sender);
    const detail = (await app.call('/api/lookup/order', { headers, token })).body;
    assert.equal(detail.orderId, order.orderId);
    assert.equal(detail.shareToken, shareToken);
    assert.equal(detail.ownerToken, undefined);
    assert.equal((await app.call('/api/address', { token: shareToken, body: address })).status, 200);
    assert.deepEqual((await app.call('/api/address', { token: shareToken })).body, { registered: true, analyticsKey: detail.analyticsKey, shareKey: detail.shareKey });
    await app.call('/api/lookup/logout', { headers, body: {} });
    assert.equal((await app.call('/api/lookup/order', { headers, token })).status, 401);
});

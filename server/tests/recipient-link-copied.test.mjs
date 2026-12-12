import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';

const copyPath = '/api/order/recipient-link-copied';
const copy = (app, token, body = {}) => app.call(copyPath, { token, body });
const order = async (app, token) => (await app.call('/api/order', { token })).body;
const copied = { status: 200, body: { recipientLinkCopied: true } };
const address = { postcode: '00000', baseAddress: '모의시 합성로', detailAddress: '시험동' };

test('only the paid owner can acknowledge a copy; retries change just that order’s owner view', async t => {
    const now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const unpaid = await app.create();
    assert.equal((await copy(app)).status, 401);
    assert.equal((await copy(app, '0'.repeat(64))).status, 404);
    assert.equal((await copy(app, unpaid.ownerToken)).status, 409);
    for (const outcome of ['fail', 'cancel', 'delay']) {
        await app.pay(unpaid.ownerToken, outcome);
        assert.equal((await copy(app, unpaid.ownerToken)).status, 409);
    }
    const buyer = await app.create();
    const other = await app.create();
    for (const existing of [buyer, other]) await app.pay(existing.ownerToken, 'approve');
    const before = await order(app, buyer.ownerToken);
    const otherBefore = await order(app, other.ownerToken);
    const inboxBefore = await app.call('/api/inbox');
    assert.ok(!Object.hasOwn(before, 'recipientLinkCopied'));
    assert.equal((await copy(app, before.shareToken)).status, 404);
    for (const body of [null, [], { orderId: other.orderId }, { recipientLinkCopied: false }]) {
        assert.equal((await copy(app, buyer.ownerToken, body)).status, 400);
    }
    assert.deepEqual(await order(app, buyer.ownerToken), before);
    assert.deepEqual(await Promise.all([copy(app, buyer.ownerToken), copy(app, buyer.ownerToken)]), [copied, copied]);
    assert.deepEqual(await order(app, buyer.ownerToken), { ...before, recipientLinkCopied: true });
    assert.deepEqual(await order(app, other.ownerToken), otherBefore);
    for (const path of ['/api/address', '/api/gift-address']) {
        assert.deepEqual(await app.call(path, { token: before.shareToken }), { status: 200, body: { registered: false, senderName: '보낸분', analyticsKey: before.analyticsKey, shareKey: before.shareKey } });
    }
    assert.deepEqual(await app.call('/api/inbox'), inboxBefore);
    await app.stop();
    await app.boot();
    assert.deepEqual(await order(app, buyer.ownerToken), { ...before, recipientLinkCopied: true });
    assert.deepEqual(await copy(app, buyer.ownerToken), copied);
    assert.deepEqual(await app.call('/api/inbox'), inboxBefore);
});

test('legacy links retain their data; copies before or after address registration create no additional notification', async t => {
    const app = await fixture(t);
    const buyer = await app.create();
    await app.pay(buyer.ownerToken, 'approve');
    const giftMessage = { title: '합성 제목', description: '기존 주문의 설명' };
    await app.call('/api/order/gift-message', { token: buyer.ownerToken, body: giftMessage });
    const before = await order(app, buyer.ownerToken);
    const inboxBefore = (await app.call('/api/inbox')).body.messages;
    await app.stop();
    // Recreate only the previous link-table layout in this disposable database.
    const legacy = new DatabaseSync(app.filename);
    try { legacy.exec('ALTER TABLE address_links DROP COLUMN recipientLinkCopied'); } finally { legacy.close(); }
    await app.boot();
    assert.deepEqual(await order(app, buyer.ownerToken), before);
    assert.deepEqual((await app.call('/api/inbox')).body.messages, inboxBefore);
    const [registered, acknowledged] = await Promise.all([
        app.call('/api/address', { token: before.shareToken, body: address }),
        copy(app, buyer.ownerToken),
    ]);
    assert.deepEqual(registered, { status: 200, body: { registered: true } });
    assert.deepEqual(acknowledged, copied);
    assert.deepEqual(await copy(app, buyer.ownerToken), copied);
    assert.deepEqual(await order(app, buyer.ownerToken), { ...before, addressRegistered: true,
        fulfillmentStatus: 'ready_to_produce', recipientLinkCopied: true });
    for (const path of ['/api/address', '/api/gift-address']) {
        assert.deepEqual(await app.call(path, { token: before.shareToken }),
            { status: 200, body: { registered: true, analyticsKey: before.analyticsKey, shareKey: before.shareKey } });
    }
    const [addressMessage, ...previous] = (await app.call('/api/inbox')).body.messages;
    assert.equal(addressMessage.type, 'address');
    assert.equal(addressMessage.orderId, buyer.orderId);
    assert.deepEqual(previous, inboxBefore);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const saved = db.prepare('SELECT postcode,baseAddress,detailAddress FROM addresses WHERE orderId=?').get(buyer.orderId);
        assert.deepEqual({ ...saved }, address);
    } finally { db.close(); }
});

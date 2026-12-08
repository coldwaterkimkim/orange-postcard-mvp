import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';

const save = (app, token, body = {}, origin) => app.call('/api/order/save-link', { token, body, origin });
const messages = async app => (await app.call('/api/inbox')).body.messages;
const address = { postcode: '00000', baseAddress: '가상시 모의로 10', detailAddress: '' };

test('only the paid owner can request a saved link, using the destination already on the order', async t => {
    const app = await fixture(t, { host: '0.0.0.0', smsFrom: '01000001111' });
    const order = await app.create({ senderPhone: '01011110000', receiverPhone: '01022220000' });
    assert.equal((await save(app)).status, 401);
    assert.equal((await save(app, '0'.repeat(64))).status, 404);
    assert.equal((await save(app, order.ownerToken)).status, 409);
    for (const outcome of ['fail', 'cancel']) {
        await app.pay(order.ownerToken, outcome);
        assert.equal((await save(app, order.ownerToken)).status, 409);
    }
    const delayed = await app.create();
    await app.pay(delayed.ownerToken, 'delay');
    assert.equal((await save(app, delayed.ownerToken)).status, 409);

    await app.pay(order.ownerToken, 'approve');
    const { shareToken } = (await app.call('/api/order', { token: order.ownerToken })).body;
    assert.equal((await save(app, shareToken)).status, 404);
    for (const body of [null, [], { orderId: order.orderId }, { phone: '01022220000' }]) {
        assert.equal((await save(app, order.ownerToken, body)).status, 400);
    }
    assert.equal((await app.call('/api/inbox/preview', { body: { orderId: order.orderId, type: 'saved' } })).status, 400);
    assert.equal((await app.call('/api/order/save-link', {
        token: order.ownerToken, body: {}, headers: { Origin: 'http://unrelated.invalid' },
    })).status, 403);
    assert.ok(!(await messages(app)).some(row => row.type === 'saved'));

    const replies = await Promise.all([save(app, order.ownerToken, {}, app.lan), save(app, order.ownerToken)]);
    if (app.lan) assert.equal((await app.call('/api/inbox', { origin: app.lan, token: order.ownerToken })).status, 403);
    for (const reply of replies) assert.equal(reply.status, 200);
    assert.deepEqual(replies.map(reply => reply.body).sort((a, b) => Number(b.created) - Number(a.created)),
        [{ created: true }, { created: false }]);
    const saved = (await messages(app)).filter(row => row.type === 'saved');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].orderId, order.orderId);
    assert.equal(saved[0].ownerToken, order.ownerToken);
    assert.equal(saved[0].phone, '01011110000');
    assert.equal(saved[0].fromPhone, '01000001111');
    assert.match(saved[0].text, /나중에 주소를 입력/);
    await app.stop();
    await app.boot();
    assert.deepEqual(await save(app, order.ownerToken), { status: 200, body: { created: false } });
    assert.deepEqual((await messages(app)).filter(row => row.type === 'saved'), saved);
    await app.call('/api/address', { token: shareToken, body: address });
    assert.deepEqual(await save(app, order.ownerToken), { status: 200, body: { registered: true } });
    assert.deepEqual((await messages(app)).filter(row => row.type === 'saved'), saved);
});

test('saved mock SMS retains its configured sender; previous rows use the local display setting', async t => {
    const options = { smsFrom: '01000001111' };
    const app = await fixture(t, options);
    const first = await app.create();
    const legacy = await app.create();
    for (const order of [first, legacy]) {
        await app.pay(order.ownerToken, 'approve');
        await save(app, order.ownerToken);
    }
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        db.prepare("UPDATE inbox_messages SET fromPhone=NULL WHERE type='saved' AND orderId=?").run(legacy.orderId);
    } finally { db.close(); }
    options.smsFrom = '01000002222';
    await app.boot();
    const saved = (await messages(app)).filter(row => row.type === 'saved');
    assert.equal(saved.find(m => m.orderId === first.orderId).fromPhone, '01000001111');
    assert.equal(saved.find(m => m.orderId === legacy.orderId).fromPhone, '01000002222');
});

test('a recipient registering first suppresses the saved message, and racing writes agree with the inbox order', async t => {
    const app = await fixture(t);
    for (const race of [false, true]) {
        const { orderId, ownerToken } = await app.create();
        await app.pay(ownerToken, 'approve');
        const { shareToken } = (await app.call('/api/order', { token: ownerToken })).body;
        const register = () => app.call('/api/address', { token: shareToken, body: address });
        const [registered, saved] = race
            ? await Promise.all([register(), save(app, ownerToken)])
            : [await register(), await save(app, ownerToken)];
        assert.deepEqual(registered, { status: 200, body: { registered: true } });
        assert.equal(saved.status, 200);
        const rows = (await messages(app)).filter(row => row.orderId === orderId).map(row => row.type);
        if (race && saved.body.created === true) {
            assert.deepEqual(rows, ['address', 'saved', 'paid']);
        } else {
            assert.deepEqual(saved.body, { registered: true });
            assert.deepEqual(rows, ['address', 'paid']);
        }
        assert.deepEqual(await save(app, ownerToken), { status: 200, body: { registered: true } });
    }
});

test('upgrading the five-type inbox preserves event IDs, dates and triggers, then accepts saved rows', async t => {
    const app = await fixture(t);
    const old = await app.create();
    const pending = await app.create();
    await app.pay(old.ownerToken, 'approve');
    await app.call('/api/inbox/preview', { body: { orderId: old.orderId, type: 'reminder' } });
    await app.call('/api/address', { token: old.ownerToken, body: address });
    const legacyDate = '2026-12-03T01:02:03.000Z';
    const before = (await messages(app)).map(row => ({ ...row, id: row.id * 10, createdAt: legacyDate }));
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        // Recreate the deployed constraint. Leave the two triggers referring to inbox_messages.
        db.exec(`
            PRAGMA legacy_alter_table=ON;
            BEGIN;
            ALTER TABLE inbox_messages RENAME TO fixture_messages;
            CREATE TABLE inbox_messages (
                id INTEGER PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(orderId),
                type TEXT NOT NULL CHECK(type IN ('paid','address','reminder','resend','shipped')),
                createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
                UNIQUE(orderId,type)
            ) STRICT;
            INSERT INTO inbox_messages(id,orderId,type,createdAt)
                SELECT id * 10,orderId,type,'${legacyDate}' FROM fixture_messages;
            DROP TABLE fixture_messages;
            COMMIT;
        `);
        assert.throws(() => db.prepare("INSERT INTO inbox_messages(orderId,type) VALUES (?,'saved')").run(old.orderId),
            /CHECK constraint failed/);
    } finally { db.close(); }
    await app.boot();
    assert.deepEqual(await messages(app), before);
    await app.pay(pending.ownerToken, 'approve');
    assert.deepEqual(await save(app, pending.ownerToken), { status: 200, body: { created: true } });
    await app.call('/api/address', { token: pending.ownerToken, body: address });
    const after = await messages(app);
    assert.deepEqual(after.filter(row => row.orderId === pending.orderId).map(row => row.type), ['address', 'saved', 'paid']);
    assert.deepEqual(after.filter(row => row.orderId === old.orderId), before);
    await app.stop();
    await app.boot();
    assert.deepEqual(await messages(app), after);
});

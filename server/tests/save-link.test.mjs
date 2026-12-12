import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';

const save = (app, token, body = {}, origin) => app.call('/api/order/save-link', { token, body, origin });
const messages = async app => (await app.call('/api/inbox')).body.messages;
const address = { postcode: '00000', baseAddress: '가상시 모의로 10', detailAddress: '' };

test('the legacy save-link API checks ownership and acknowledges the existing payment SMS without sending another', async t => {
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
    const orderMessages = async () => (await messages(app)).filter(m => m.orderId === order.orderId);
    const original = await orderMessages();
    assert.deepEqual(original.map(m => m.type), ['paid']);

    const replies = await Promise.all([save(app, order.ownerToken, {}, app.lan), save(app, order.ownerToken)]);
    if (app.lan) assert.equal((await app.call('/api/inbox', { origin: app.lan, token: order.ownerToken })).status, 403);
    for (const reply of replies) assert.deepEqual(reply, { status: 200, body: { created: false } });
    assert.deepEqual(await orderMessages(), original);
    await app.stop();
    await app.boot();
    assert.deepEqual(await save(app, order.ownerToken), { status: 200, body: { created: false } });
    assert.deepEqual(await orderMessages(), original);
    await app.call('/api/address', { token: shareToken, body: address });
    assert.deepEqual(await save(app, order.ownerToken), { status: 200, body: { registered: true } });
    assert.deepEqual((await orderMessages()).map(m => m.type), ['address', 'paid']);
});

test('existing paid and saved history retains dates, numbers and owner links when the SMS setting changes', async t => {
    const options = { smsFrom: '01000001111' };
    const app = await fixture(t, options);
    const first = await app.create();
    const legacy = await app.create();
    for (const order of [first, legacy]) {
        await app.pay(order.ownerToken, 'approve');
    }
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        // Pre-change paid rows had no sender snapshot. Saved rows may or may not have one.
        db.prepare("UPDATE inbox_messages SET fromPhone=NULL WHERE type='paid'").run();
        const insert = db.prepare("INSERT INTO inbox_messages(orderId,type,fromPhone,createdAt) VALUES (?,'saved',?,?)");
        for (const order of [first, legacy]) {
            insert.run(order.orderId, order === first ? options.smsFrom : null, '2026-12-03T01:02:03.000Z');
        }
    } finally { db.close(); }
    options.smsFrom = '01000002222';
    await app.boot();
    const before = await messages(app);
    const saved = before.filter(row => row.type === 'saved');
    assert.equal(saved.length, 2);
    assert.ok(before.filter(row => row.type === 'paid').every(row => !Object.hasOwn(row, 'fromPhone')));
    assert.equal(saved.find(m => m.orderId === first.orderId).fromPhone, '01000001111');
    assert.equal(saved.find(m => m.orderId === legacy.orderId).fromPhone, '01000002222');
    for (const order of [first, legacy]) {
        const sms = saved.find(row => row.orderId === order.orderId);
        assert.equal(sms.createdAt, '2026-12-03T01:02:03.000Z');
        assert.equal(sms.phone, '01000000000');
        assert.match(sms.link, /^\/my-postcards\/#r=[a-f0-9]{64}$/);
        assert.ok(!sms.link.includes(order.ownerToken));
        assert.deepEqual(await save(app, order.ownerToken), { status: 200, body: { created: false } });
        await app.pay(order.ownerToken, 'approve');
    }
    await app.stop();
    await app.boot();
    assert.deepEqual(await messages(app), before);
});

test('a legacy save-link request racing with address registration never generates a saved message', async t => {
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
        assert.deepEqual(rows, ['address', 'paid']);
        if (race && saved.body.created === false) assert.deepEqual(saved.body, { created: false });
        else assert.deepEqual(saved.body, { registered: true });
        assert.deepEqual(await save(app, ownerToken), { status: 200, body: { registered: true } });
    }
});

test('upgrading the five-type inbox preserves event IDs, dates and triggers, then sends one payment SMS', async t => {
    const options = { smsFrom: null };
    const app = await fixture(t, options);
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
    options.smsFrom = '01000001111';
    await app.boot();
    assert.deepEqual(await messages(app), before);
    await app.pay(pending.ownerToken, 'approve');
    assert.deepEqual(await save(app, pending.ownerToken), { status: 200, body: { created: false } });
    await app.call('/api/address', { token: pending.ownerToken, body: address });
    const after = await messages(app);
    const newMessages = after.filter(row => row.orderId === pending.orderId);
    assert.deepEqual(newMessages.map(row => row.type), ['address', 'paid']);
    assert.equal(newMessages[1].fromPhone, options.smsFrom);
    assert.deepEqual(after.filter(row => row.orderId === old.orderId), before);
    await app.stop();
    await app.boot();
    assert.deepEqual(await messages(app), after);
});

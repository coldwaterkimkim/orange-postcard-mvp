import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStore } from '../server/orders.mjs';
import { openRelay, relayConfig } from './sms-relay.mjs';

function demo(t) {
    const dir = mkdtempSync(join(tmpdir(), 'postcard-relay-test-'));
    const config = relayConfig({ POSTCARD_DB: join(dir, 'app.sqlite'), POSTCARD_RELAY_STATE: join(dir, 'private'),
        POSTCARD_SMS_TEST_TO: '010-0000-4567', POSTCARD_PUBLIC_ORIGIN: 'https://postcard.example' });
    let now = Date.now();
    const clock = () => now;
    const store = openStore(config.source, clock);
    const reader = new DatabaseSync(config.source, { readOnly: true });
    const received = [];
    const relays = [];
    function relay(options = {}) {
        const relay = openRelay(config, { clock, check: () => true, send: text => { received.push(text); return true; }, ...options });
        relays.push(relay);
        return relay;
    }
    const sender = { senderName: '테스트', senderPhone: config.domestic };
    function paid(phone = config.domestic) {
        const order = store.create({ requestId: randomUUID(), message: '합성 엽서', receiverName: '받는분',
            receiverPhone: '01000009999', ...sender, senderPhone: phone });
        store.applyPaymentResult(order.ownerToken, { status: 'paid' });
        return order;
    }
    t.after(() => {
        for (const relay of relays) relay.close();
        reader.close(); store.close(); rmSync(dir, { recursive: true, force: true });
    });
    return { config, store, sender, reader, received, relay, paid, advance: ms => { now += ms; } };
}

test('baseline excludes past events; real events use owner-only links, one domestic identity and a separate journal', t => {
    const x = demo(t);
    const old = x.paid();
    const tables = () => x.reader.prepare('SELECT name FROM sqlite_schema ORDER BY name').all();
    const oldTables = tables();
    const worker = x.relay();
    assert.deepEqual(worker.status(), { historical: 1 });
    x.paid('01000005555');
    x.store.lookup.start({ ...x.sender, senderPhone: '01000005555' }, 'other');
    worker.tick();
    assert.equal(x.received.length, 0);
    assert.equal(x.config.to, '+821000004567');
    const order = x.paid();
    x.store.registerAddress(order.ownerToken, { postcode: '01234', baseAddress: '합성 주소', detailAddress: '' });
    x.store.preview({ orderId: order.orderId, type: 'shipped' });
    worker.tick();
    assert.equal(x.received.length, 2);
    assert.match(x.received[0], /실제 청구 금액은 0원/);
    assert.match(x.received[1], /주소가 등록/);
    assert.ok(x.received.every(text => text.includes('https://postcard.example/complete/#' + order.ownerToken) &&
        !text.includes(old.ownerToken)));
    x.store.fulfillment.advance(order.orderId, 'produce', {});
    x.store.fulfillment.advance(order.orderId, 'ship', {});
    worker.tick();
    assert.equal(x.received.length, 3);
    assert.match(x.received.at(-1), /발송 처리/);
    const { challengeId } = x.store.lookup.start(x.sender, 'self');
    worker.tick();
    const code = x.received.at(-1).match(/인증번호는 (\d{6})/)[1];
    const token = x.store.lookup.verify({ challengeId, code }, 'self');
    const { id } = x.store.inquiries.create(token, { requestId: randomUUID(), body: '문의', orderId: null }, 'http://localhost:8000');
    x.store.inquiries.admin.answer(id, { body: '답변' });
    worker.tick();
    const second = x.relay();
    second.tick();
    assert.equal(x.received.length, 5);
    assert.ok(x.received.at(-1).includes('https://postcard.example/inquiries/#' + id));
    assert.deepEqual(second.status(), { accepted: 5, historical: 1 });
    assert.deepEqual(tables(), oldTables);
    assert.equal(statSync(join(x.config.state, 'journal.sqlite')).mode & 0o777, 0o600);
});

test('a stale or already consumed code is never dispatched, even when it was already queued', t => {
    const x = demo(t);
    let available = false;
    const worker = x.relay({ check: () => available });
    x.store.lookup.start(x.sender, 'self');
    worker.tick();
    x.advance(190_000);
    available = true;
    worker.tick();
    assert.deepEqual(worker.status(), { expired: 1 });
    const { challengeId } = x.store.lookup.start(x.sender, 'self');
    available = false;
    worker.tick();
    const { code } = x.reader.prepare('SELECT code FROM lookup_challenges WHERE id=?').get(challengeId);
    x.store.lookup.verify({ challengeId, code }, 'self');
    x.advance(20_000);
    available = true;
    worker.tick();
    assert.deepEqual(worker.status(), { expired: 2 });
    assert.equal(x.received.length, 0);
});

test('ambiguous sends are never retried across processes; definite preflight failures are bounded', t => {
    const x = demo(t);
    const crashed = x.relay({ send() { throw Error('synthetic crash after dispatch'); } });
    x.paid();
    assert.throws(() => crashed.tick(), /synthetic crash/);
    const competing = x.relay({ check: () => false });
    competing.tick();
    assert.deepEqual(competing.status(), { unknown: 1 });
    x.paid();
    competing.tick();
    x.advance(15_000);
    competing.tick();
    x.advance(60_000);
    competing.tick();
    assert.deepEqual(competing.status(), { failed: 1, unknown: 1 });
    x.advance(3600_000);
    crashed.tick();
    assert.equal(x.received.length, 0);
    assert.equal(competing.retryUnavailable(), 1);
    assert.equal(competing.retryUnavailable(), 0);
    assert.deepEqual(competing.status(), { pending: 1, unknown: 1 });
    const recovered = x.relay();
    recovered.tick();
    assert.deepEqual(recovered.status(), { accepted: 1, unknown: 1 });
});

test('configuration requires a single Korean test phone and a canonical public HTTPS origin', () => {
    const env = { POSTCARD_SMS_TEST_TO: '010-0000-4567', POSTCARD_PUBLIC_ORIGIN: 'https://postcard.example' };
    for (const origin of ['http://postcard.example', 'https://127.0.0.1', 'https://mac.local', 'https://postcard.example/path',
        'https://someone@postcard.example', 'https://postcard.example?token=bad']) {
        assert.throws(() => relayConfig({ ...env, POSTCARD_PUBLIC_ORIGIN: origin }));
    }
    for (const phone of ['010-0000-4567,010-1111-1111', 'admin', '+8210123']) {
        assert.throws(() => relayConfig({ ...env, POSTCARD_SMS_TEST_TO: phone }));
    }
});

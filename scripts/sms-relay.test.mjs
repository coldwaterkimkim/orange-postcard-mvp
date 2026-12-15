import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStore } from '../server/orders.mjs';
import { openRelay, relayConfig } from './sms-relay.mjs';
import { readRelayToken, sendOwnerTest, solapiRelayOrigin, solapiTransport } from './solapi-client.mjs';

function demo(t, fixtureProvider = true) {
    const dir = mkdtempSync(join(tmpdir(), 'postcard-relay-test-'));
    const config = relayConfig({ POSTCARD_DB: join(dir, 'app.sqlite'), POSTCARD_RELAY_STATE: join(dir, 'private'),
        POSTCARD_SMS_TEST_TO: '010-0000-4567', POSTCARD_PUBLIC_ORIGIN: 'https://postcard.example' });
    let now = Date.now();
    const clock = () => now;
    const store = openStore(config.source, clock);
    const fixture = new DatabaseSync(config.source);
    if (fixtureProvider && !fixture.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE lower(name)='paymentprovider'").get()) {
        fixture.exec("ALTER TABLE orders ADD COLUMN paymentProvider TEXT NOT NULL DEFAULT 'mock'");
    }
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
        if (fixtureProvider) fixture.prepare("UPDATE orders SET paymentProvider='fixture' WHERE orderId=?").run(order.orderId);
        return order;
    }
    t.after(() => {
        for (const relay of relays) relay.close();
        fixture.close(); reader.close(); store.close(); rmSync(dir, { recursive: true, force: true });
    });
    return { config, store, sender, reader, received, relay, paid, fixture, advance: ms => { now += ms; } };
}

test('baseline excludes past events; real events use lookup-only links, one domestic identity and a separate journal', t => {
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
    const path = x.store.inbox().messages.find(m => m.orderId === order.orderId).link;
    assert.match(path, /^\/my-postcards\/#r=[0-9a-f]{64}$/);
    const orderLink = '내 엽서 확인하기\nhttps://postcard.example' + path;
    assert.equal(x.received[0], '[오렌지포스트카드] 엽서 1장(3,900원) 결제가 완료되었습니다.\n' +
        '받는 분의 주소를 입력하거나 주소 입력 링크를 공유해 주세요.\n' + orderLink);
    assert.equal(x.received[1], '[오렌지포스트카드] 받는 분의 주소가 등록되었습니다.\n' + orderLink);
    assert.ok(x.received.every(text => text.includes(orderLink) && !text.includes(order.ownerToken) &&
        !text.includes(old.ownerToken)));
    x.store.fulfillment.advance(order.orderId, 'produce', {});
    x.store.fulfillment.advance(order.orderId, 'ship', { trackingNumber: '1000000000001' });
    worker.tick();
    assert.equal(x.received.length, 3);
    assert.equal(x.received.at(-1), '[오렌지포스트카드] 엽서를 발송했습니다.\n우편함에 도착하면 다시 안내해 드리겠습니다.\n배송 확인하기\nhttps://postcard.example' + path);
    const { challengeId } = x.store.lookup.start(x.sender, 'self');
    worker.tick();
    const code = x.received.at(-1).match(/인증번호는 (\d{6})/)[1];
    assert.equal(x.received.at(-1), `[오렌지포스트카드] 인증번호는 ${code}입니다. 3분 안에 입력해 주세요.`);
    const token = x.store.lookup.verify({ challengeId, code }, 'self');
    const { id } = x.store.inquiries.create(token, { requestId: randomUUID(), body: '문의', orderId: null }, 'http://localhost:8000');
    x.store.inquiries.admin.answer(id, { body: '답변' });
    worker.tick();
    const second = x.relay();
    second.tick();
    assert.equal(x.received.length, 5);
    assert.equal(x.received.at(-1), '[오렌지포스트카드] 남겨주신 문의에 답변이 등록되었습니다.\n답변 확인하기 https://postcard.example/inquiries/?via=sms#' + id);
    assert.deepEqual(second.status(), { accepted: 5, historical: 1 });
    assert.deepEqual(tables(), oldTables);
    assert.equal(statSync(join(x.config.state, 'journal.sqlite')).mode & 0o777, 0o600);
});

test('both local payment notices show the amount stored on a legacy order', t => {
    const x = demo(t);
    const worker = x.relay();
    const order = x.paid();
    const db = new DatabaseSync(x.config.source);
    try { db.prepare('UPDATE orders SET amount=? WHERE orderId=?').run(2500, order.orderId); }
    finally { db.close(); }
    worker.tick();
    assert.match(x.received[0], /엽서 1장\(2,500원\)/);
    const receipt = x.store.inbox().messages.find(message => message.type === 'paid');
    assert.equal(x.received[0], receipt.text + '\n' + receipt.linkLabel + '\nhttps://postcard.example' + receipt.link);
});

test('unmarked, mock and newly ineligible SQLite orders cannot leave through the legacy relay', t => {
    const legacy = demo(t, false);
    const worker = legacy.relay();
    const old = legacy.paid();
    legacy.store.registerAddress(old.ownerToken, { postcode: '12345', baseAddress: '합성 주소', detailAddress: '' });
    legacy.store.fulfillment.advance(old.orderId, 'produce', {});
    legacy.store.fulfillment.advance(old.orderId, 'ship', { trackingNumber: '1000000000001' });
    assert.equal(worker.tick().processed, 0);
    assert.deepEqual(legacy.received, []);
    const x = demo(t);
    let ready = false;
    const relay = x.relay({ check: () => ready });
    const pending = x.paid();
    relay.tick();
    assert.deepEqual(relay.status(), {pending:1});
    x.fixture.prepare("UPDATE orders SET paymentProvider=' Mock ' WHERE orderId=?").run(pending.orderId);
    ready = true;
    x.advance(15000);
    relay.tick();
    assert.deepEqual(relay.status(), {expired:1});
    assert.deepEqual(x.received, []);
    x.store.lookup.start(x.sender, 'self');
    relay.tick();
    assert.equal(x.received.length, 1);
    assert.match(x.received[0], /인증번호/);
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

test('SOLAPI uses an explicit private relay address and a single private dotenv credential', t => {
    for (const url of ['http://100.64.0.1:9304', 'http://100.127.255.1:9304', 'http://127.0.0.1:9304/']) {
        assert.equal(solapiRelayOrigin(url), new URL(url).origin);
    }
    for (const url of ['http://100.63.0.1', 'http://100.128.0.1', 'http://example.org',
        'http://127.0.0.1/path', 'http://user@127.0.0.1', 'http://127.0.0.1/?a=b']) {
        assert.throws(() => solapiRelayOrigin(url));
    }
    const dir = mkdtempSync(join(tmpdir(), 'postcard-credential-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'credentials.env');
    const token = 'synthetic-only-abcdefghijklmnopqrstuvwxyz';
    writeFileSync(file, 'UNRELATED=unused\nexport POSTCARD_SOLAPI_RELAY_TOKEN="' + token + '" # test\n', { mode: 0o600 });
    assert.equal(readRelayToken(file), token);
    chmodSync(file, 0o644);
    assert.throws(() => readRelayToken(file), /owner-only/);
});

test('SOLAPI sends the exact owner test and a new paid order through the loopback transport', async t => {
    const x = demo(t);
    const fixture = spawn(process.execPath, ['--input-type=module', '-e', `
        import { createServer } from 'node:http';
        const ids = new Map();
        const server = createServer(async (req, res) => {
            if (req.headers.authorization !== 'Bearer fixture-token') { res.writeHead(403).end(); return; }
            if (req.url === '/health' && req.method === 'GET') { res.end('ready'); return; }
            if (req.url !== '/send' || req.method !== 'POST') {
                res.end(JSON.stringify({state:'accepted', messageId:'redirect-followed'})); return;
            }
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const { id, text, to } = JSON.parse(Buffer.concat(chunks));
            if (id === 'redirect') { res.writeHead(307, { Location:'/other' }).end(); return; }
            const validSmoke = id === 'solapi-owner-smoke-v1' && text === '문자 수신 테스트';
            const validOrder = /^[a-f0-9]{64}$/.test(id) && text.startsWith('[오렌지포스트카드] 엽서 1장(3,900원)') &&
                text.includes('\\n내 엽서 확인하기\\nhttps://postcard.example/my-postcards/#r=');
            if (to !== '01000004567' || (!validSmoke && !validOrder)) {
                res.writeHead(422).end(JSON.stringify({state:'failed'})); return;
            }
            if (!ids.has(id)) ids.set(id,'message-' + (ids.size + 1));
            res.end(JSON.stringify({state:'accepted',messageId:ids.get(id)}));
        });
        server.listen(0, '127.0.0.1', () => process.send(server.address().port));
    `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    t.after(() => fixture.kill());
    const [port] = await once(fixture, 'message');
    const config = { ...x.config, service: 'SOLAPI', solapiOrigin: 'http://127.0.0.1:' + port };
    const transport = solapiTransport(config, () => 'fixture-token');
    assert.equal(solapiTransport(config, () => 'wrong').check(), false);
    assert.deepEqual(sendOwnerTest(transport), { state: 'accepted', messageId: 'message-1' });
    assert.deepEqual(sendOwnerTest(transport), { state: 'accepted', messageId: 'message-1' });
    assert.deepEqual(transport.send('invalid', 'redirect'), { state: 'unknown' });
    assert.deepEqual(transport.send('invalid', 'invalid'), { state: 'failed' });
    const worker = x.relay(transport);
    x.paid();
    assert.equal(worker.tick().processed, 1);
    assert.deepEqual(worker.status(), { accepted: 1 });
    assert.deepEqual(worker.tick(), { processed: 0 });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStore } from '../orders.mjs';
import { adminLogin, authenticate, draft, fixture } from './helpers.mjs';

const password = 'local-tracking-fixture';
const address = { postcode: '00000', baseAddress: '테스트로', detailAddress: '' };
const first = '0000000000001';
const corrected = '0000000000002';
const next = '0000000000003';
const incident = (kind, expectedCount, trackingNumber) => ({
    kind, expectedCount, requestId: randomUUID(), reason: '합성 사유', followUp: '모의 처리',
    ...(trackingNumber !== undefined && { trackingNumber }),
});

async function ready(app) {
    const { orderId, ownerToken } = await app.create();
    const admin = await adminLogin(app, password);
    const path = '/api/admin/orders/' + orderId;
    const op = (action, body = {}) => app.call(path + '/' + action, { headers: admin, body });
    await app.pay(ownerToken, 'approve');
    await app.call('/api/address', { token: ownerToken, body: address });
    assert.equal((await op('produce')).status, 200);
    const order = async () => (await app.call('/api/order', { token: ownerToken })).body;
    const notices = async () => (await app.call('/api/inbox')).body.messages.filter(m =>
        m.orderId === orderId && ['shipped','arrival'].includes(m.type));
    return { admin, orderId, ownerToken, op, order, notices, path };
}

test('번호 정정과 수동 도착 확인은 최신 배송 건에만 적용하고 문자·조회 권한을 분리한다', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const { admin, orderId, ownerToken, op, order, notices, path } = await ready(app);
    const { shareToken } = await order();
    const sender = await authenticate(app, { senderName: '보낸분', senderPhone: '01000000000' });
    const confirm = expectedTrackingNumber => op('deliver', { expectedTrackingNumber });
    for (const trackingNumber of [undefined, null, 1234567890123, '123456789012', '12345678901234', '000000000000가', '１２３４５６７８９０１２３', ' ' + first, first + '\n']) {
        assert.equal((await op('ship', { trackingNumber })).status, 400);
    }
    assert.equal((await confirm(first)).status, 409);
    assert.equal((await op('ship', { trackingNumber: first, addressRevision: 1 })).status, 409);
    assert.deepEqual(await notices(), []);
    const shipment = await op('ship', { trackingNumber: first });
    assert.equal(shipment.body.order.trackingNumber, first);
    assert.equal((await op('ship', { trackingNumber: next })).status, 409);
    const before = await notices();
    assert.equal(before.length, 1);
    assert.equal(before[0].text, '[오렌지포스트카드] 엽서를 발송했습니다.\n우편함에 도착하면 다시 안내해 드리겠습니다.');
    assert.equal(before[0].linkLabel, '배송 확인하기');
    assert.match(before[0].link, /^\/my-postcards\/#r=[0-9a-f]{64}$/);
    const correction = { expectedTrackingNumber: first, trackingNumber: corrected };
    assert.equal((await app.call(path + '/correct-tracking', { headers: sender, body: correction })).status, 401);
    assert.equal((await app.call(path + '/deliver', { token: ownerToken, body: { expectedTrackingNumber: first } })).status, 401);
    assert.equal((await op('correct-tracking', { trackingNumber: corrected })).status, 400);
    assert.equal((await op('correct-tracking', { ...correction, expectedTrackingNumber: next })).status, 409);
    assert.equal((await op('correct-tracking', correction)).body.order.trackingNumber, corrected);
    assert.equal((await confirm(first)).status, 409);
    assert.equal((await op('deliver', { expectedTrackingNumber: corrected, deliveredAt: now })).status, 400);
    assert.deepEqual(await notices(), before);
    const second = await ready(app);
    assert.equal((await second.op('ship', { trackingNumber: corrected })).status, 409);
    assert.deepEqual(await second.notices(), []);
    now += 3000;
    const [a,b] = await Promise.all([confirm(corrected), confirm(corrected)]);
    assert.equal(a.status, 200);
    assert.deepEqual(a,b);
    const stamp = new Date(now).toISOString();
    const query = async filter => (await app.call('/api/admin/orders/search', { headers: admin,
        body: { filter, search: corrected, selectedId: orderId } })).body;
    const queue = await query('delivered');
    assert.equal(queue.counts.delivered, 1);
    assert.equal((await query('shipped')).total, 0);
    const lookedUp = (await app.call('/api/lookup/orders', { headers: sender })).body.orders.find(o => o.orderId === orderId);
    const detail = (await app.call('/api/lookup/order', { headers: sender, token: orderId })).body;
    for (const row of [a.body.order, await order(), lookedUp, detail, queue.selected, queue.orders[0]]) {
        assert.equal(row.fulfillmentStatus, 'delivered');
        assert.equal(row.trackingNumber, corrected);
        assert.equal(row.deliveredAt, stamp);
        assert.equal(row.lastTrackedAt, stamp);
    }
    for (const endpoint of ['address', 'gift-address']) {
        const recipient = await app.call('/api/' + endpoint, { token: shareToken });
        assert.equal(recipient.body.registered, true);
        assert.equal('trackingNumber' in recipient.body, false);
    }
    assert.equal((await op('correct-tracking', { expectedTrackingNumber: corrected, trackingNumber: next })).status, 409);
    const after = await notices();
    assert.deepEqual(after.map(m => m.type), ['arrival','shipped']);
    assert.equal(after[0].text, '[오렌지포스트카드] 엽서가 받는 분의 우편함에 도착했습니다.');
    assert.equal(after[0].linkLabel, '내 엽서 확인하기');
    assert.equal(after[0].link, before[0].link.replace('/#r=', '/?via=arrival#r='));
    for (const message of after) {
        assert.equal(message.phone, '01000000000');
        for (const secret of [first, corrected, ownerToken, shareToken]) assert.ok(!JSON.stringify(message).includes(secret));
    }
    const ops = filter => app.call('/api/admin/operations', { headers: admin, body: { filter, offset: 0 } });
    assert.equal((await ops('delivered')).body.items[0].id, orderId);
    assert.ok((await ops('sms_simulated')).body.items.some(item => item.kind === 'arrival' && item.ref === orderId));
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const events = db.prepare('SELECT event,properties FROM analytics_outbox').all();
        assert.deepEqual(events.filter(row => row.event === 'shipment_delivered').map(row => JSON.parse(row.properties)),
            [{ order_key: detail.analyticsKey }]);
        assert.ok(events.some(item => JSON.parse(item.properties).message_kind === 'arrival'));
        assert.ok(!JSON.stringify(events).includes(corrected));
    } finally { db.close(); }
    await app.stop();
    await app.boot();
    now += 1000;
    assert.equal((await app.call(path + '/deliver', { headers: await adminLogin(app, password),
        body: { expectedTrackingNumber: corrected } })).body.order.deliveredAt, stamp);
    assert.deepEqual(await notices(), after);
});

test('반송·분실 후 재발송은 새 번호와 새 알림을 사용하고 오래된 요청은 새 배송을 바꾸지 않는다', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const { op, order, notices } = await ready(app);
    const confirm = expectedTrackingNumber => op('deliver', { expectedTrackingNumber });
    await op('ship', { trackingNumber: first });
    await confirm(first);
    assert.equal((await op('incident', incident('returned', 0, first))).status, 400);
    assert.equal((await op('incident', incident('returned', 0))).status, 200);
    assert.equal((await confirm(first)).status, 409);
    for (const [number, status] of [[undefined,400], ['123',400], [first,409]]) {
        assert.equal((await op('incident', incident('reshipped', 1, number))).status, status);
    }
    now += 1000;
    const reship = incident('reshipped', 1, next);
    const [a,b] = await Promise.all([op('incident', reship),op('incident', reship)]);
    assert.equal(a.status, 200);
    assert.deepEqual(a,b);
    assert.equal(a.body.order.trackingNumber, next);
    assert.equal(a.body.order.incidents[0].trackingNumber, undefined);
    assert.equal((await op('incident', { ...reship, trackingNumber: corrected })).status, 409);
    const shipped = await order();
    assert.equal(shipped.trackingNumber, next);
    assert.equal(shipped.deliveredAt, null);
    assert.equal(shipped.lastTrackedAt, null);
    assert.equal(shipped.fulfillmentStatus, 'shipped');
    assert.equal(shipped.incidents, undefined);
    assert.equal((await confirm(first)).status, 409);
    now += 1000;
    await confirm(next);
    await confirm(next);
    assert.deepEqual((await notices()).map(m => m.type), ['arrival','shipped','arrival','shipped']);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM analytics_outbox WHERE event='shipment_delivered'").get().n, 2);
    } finally { db.close(); }
    assert.equal((await op('incident', incident('lost', 2))).status, 200);
    assert.equal((await confirm(next)).status, 409);
    assert.equal((await op('incident', incident('reshipped', 3, first))).status, 409);
});

test('문자 보류 중 배송 상태가 바뀌면 이전 발송 알림을 건너뛰고 유효한 도착 알림만 재개한다', async t => {
    const app = await fixture(t, { adminPassword: password });
    const { admin, op, notices } = await ready(app);
    const command = (action,kind) => app.call('/api/admin/sms', { headers: admin, body: { action, kind } });
    for (const kind of ['shipped','arrival']) assert.equal((await command('pause',kind)).status, 200);
    await op('ship', { trackingNumber: first });
    await op('deliver', { expectedTrackingNumber: first });
    assert.deepEqual(await notices(), []);
    await command('resume','shipped');
    assert.deepEqual(await notices(), []);
    await command('resume','arrival');
    assert.deepEqual((await notices()).map(m => m.type), ['arrival']);
});

test('조회 오류·배송 이상·반송·이전 번호와 유효하지 않은 시각은 자동으로 도착 처리하지 않는다', async t => {
    let now = Date.now();
    const app = await fixture(t);
    await app.stop();
    const store = openStore(app.filename, () => now);
    t.after(() => store.close());
    const { orderId, ownerToken } = store.create(draft());
    store.applyPaymentResult(ownerToken, { status: 'paid', dueAt: null });
    store.registerAddress(ownerToken, address);
    const op = (action, body = {}) => store.fulfillment.advance(orderId, action, body).order;
    const result = (number, outcome, at) => store.fulfillment.postalResult(orderId, number, outcome, at);
    op('produce');
    op('ship', { trackingNumber: first });
    assert.equal(result(first, 'delivered', now - 1), false);
    assert.equal(result(first, 'delivered', now + 1), false);
    assert.equal(result(first, 'unavailable'), true);
    assert.equal(result(first, 'problem'), true);
    assert.equal(result(first, 'pending'), false);
    assert.equal(result(first, 'delivered'), false);
    assert.equal(store.order(ownerToken).fulfillmentStatus, 'shipped');
    assert.equal(op('correct-tracking', { expectedTrackingNumber: first, trackingNumber: corrected }).lastTrackedAt, null);
    assert.equal(result(first, 'delivered'), false);
    op('incident', incident('lost', 0));
    assert.equal(result(corrected, 'delivered'), false);
    assert.throws(() => op('deliver', { expectedTrackingNumber: corrected }), { status: 409 });
    op('incident', incident('reshipped', 1, next));
    assert.equal(result(corrected, 'delivered'), false);
    now += 2000;
    assert.equal(result(next, 'delivered', now - 1000), true);
    assert.equal(result(next, 'delivered'), false);
    const delivered = store.order(ownerToken);
    assert.equal(delivered.deliveredAt, new Date(now - 1000).toISOString());
    assert.equal(delivered.lastTrackedAt, new Date(now).toISOString());
    assert.equal(store.inbox().messages.filter(m => m.type === 'arrival').length, 1);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const events = db.prepare("SELECT * FROM analytics_outbox WHERE event IN ('shipment_delivered','shipment_exception') ORDER BY rowid").all();
        assert.deepEqual(events.map(e => e.event), ['shipment_exception','shipment_delivered']);
        for (const event of events) assert.deepEqual(JSON.parse(event.properties), { order_key: delivered.analyticsKey });
        assert.equal(events[1].occurredMs, now - 1000);
    } finally { db.close(); }
});

test('번호가 없던 과거 발송은 재시작 후에도 기존 상태이며 새 알림을 만들지 않는다', async t => {
    const app = await fixture(t, { adminPassword: password });
    const { orderId, order, notices, path } = await ready(app);
    await app.stop();
    const db = new DatabaseSync(app.filename);
    try {
        db.prepare('UPDATE addresses SET shippedAt=producedAt WHERE orderId=?').run(orderId);
        db.exec('ALTER TABLE addresses DROP COLUMN shipmentId; ALTER TABLE fulfillment_incidents DROP COLUMN trackingNumber; DROP TABLE shipment_corrections; DROP TABLE shipments');
    } finally { db.close(); }
    await app.boot();
    const original = await order();
    assert.equal(original.fulfillmentStatus, 'shipped');
    assert.equal('trackingNumber' in original, false);
    const headers = await adminLogin(app, password);
    assert.equal((await app.call(path + '/deliver', { headers, body: { expectedTrackingNumber: first } })).status, 409);
    assert.equal((await app.call(path + '/ship', { headers, body: { trackingNumber: first } })).status, 409);
    assert.deepEqual(await notices(), []);
});

test('정정 전 번호와 시각은 내부 이력에만 남고, 다른 주문에 재사용된 번호로 이전 주문을 완료할 수 없다', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const original = await ready(app);
    await original.op('ship', { trackingNumber: first });
    const correction = { expectedTrackingNumber: first, trackingNumber: corrected };
    now += 1000;
    const correctedAt = now;
    const changes = await Promise.all([original.op('correct-tracking', correction), original.op('correct-tracking', correction)]);
    assert.deepEqual(changes.map(r => r.status).sort(), [200,409]);
    const second = await ready(app);
    assert.equal((await second.op('ship', { trackingNumber: first })).status, 200);
    assert.equal((await original.op('correct-tracking', { expectedTrackingNumber: corrected, trackingNumber: first })).status, 409);
    assert.equal((await original.op('deliver', { expectedTrackingNumber: first })).status, 409);
    assert.equal((await original.notices()).length, 1);
    await app.stop();
    now += 1000;
    const store = openStore(app.filename, () => now);
    try {
        assert.equal(store.fulfillment.postalResult(original.orderId, first, 'delivered'), false);
        assert.equal(store.fulfillment.postalResult(second.orderId, first, 'delivered'), true);
        const own = store.order(original.ownerToken);
        assert.equal(own.fulfillmentStatus, 'shipped');
        assert.equal(own.trackingNumber, corrected);
        assert.equal(store.order(second.ownerToken).fulfillmentStatus, 'delivered');
        for (const view of [own, store.fulfillment.detail(original.orderId), store.fulfillment.list({ search: corrected })]) {
            assert.ok(!JSON.stringify(view).includes(first));
            assert.doesNotMatch(JSON.stringify(view), /previousNumber|correctedAt|shipment_corrections/);
        }
        assert.deepEqual(store.fulfillment.list({ search: first }).orders.map(row => row.orderId), [second.orderId]);
    } finally { store.close(); }
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const rows = db.prepare(`SELECT s.orderId,h.previousNumber,h.correctedAt FROM shipment_corrections h
            JOIN shipments s ON s.id=h.shipmentId`).all();
        assert.deepEqual(rows.map(row => ({ ...row })), [{ orderId: original.orderId, previousNumber: first, correctedAt }]);
    } finally { db.close(); }
});

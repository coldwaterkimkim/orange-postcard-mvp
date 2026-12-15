import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cliAdminPassword } from '../admin-auth.mjs';
import { adminLogin, fixture } from './helpers.mjs';

const password = 'synthetic-local-admin-password';
const shipping = { trackingNumber: '0123456789012' };
const address = { postcode: '00000', baseAddress: '가상시 시험로', detailAddress: '합성동' };
const root = '/api/admin/orders';
const iso = ms => new Date(ms).toISOString();

const login = app => adminLogin(app, password);

test('the CLI creates one private reusable password; programmatic startup without one fails closed', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'postcard-admin-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'local', 'admin-password');
    assert.equal(cliAdminPassword(file, password), password);
    assert.throws(() => statSync(file), { code: 'ENOENT' });
    const generated = cliAdminPassword(file);
    assert.match(generated, /^[\w-]{40,}$/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, 0o644);
    assert.equal(cliAdminPassword(file), generated);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const app = await fixture(t);
    assert.equal((await app.call('/api/admin/login', { body: { password } })).status, 503);
    assert.equal((await app.call(root)).status, 503);
});

test('operator access requires loopback and a separate expiring session; logout and restart revoke it', async t => {
    let now = Date.now();
    const app = await fixture(t, { host: '0.0.0.0', adminPassword: password, clock: () => now });
    assert.equal((await app.call(root)).status, 401);
    assert.equal((await app.call('/api/admin/login', { body: { password: 'wrong' } })).status, 401);
    assert.equal((await app.call('/api/admin/login', { body: { password }, headers: { Origin: 'http://unrelated.invalid' } })).status, 403);
    let headers = await login(app);
    assert.equal((await app.call(root, { headers })).status, 200);
    assert.equal((await app.call('/api/lookup/orders', { headers })).status, 401);
    assert.equal((await app.call(root, { headers: { Cookie: headers.Cookie.replace('postcard_admin=', 'postcard_lookup=') } })).status, 401);
    assert.equal((await app.call(root, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    if (app.lan) {
        for (const path of ['/admin', '/admin/', '/admin/index.html', root, '/api/admin/login']) {
            const res = await fetch(app.lan + path, { headers: { ...headers, 'X-Forwarded-For': '127.0.0.1' } });
            assert.equal(res.status, 403);
        }
    }
    assert.equal((await app.call('/api/admin/logout', { headers, body: {} })).status, 200);
    assert.equal((await app.call(root, { headers })).status, 401);
    headers = await login(app);
    now += 60 * 60_000;
    assert.equal((await app.call(root, { headers })).status, 401);
    headers = await login(app);
    await app.stop();
    await app.boot();
    assert.equal((await app.call(root, { headers })).status, 401);
    for (let i = 0; i < 10; i++) assert.equal((await app.call('/api/admin/login', { body: { password: 'wrong' } })).status, 401);
    assert.equal((await app.call('/api/admin/login', { body: { password } })).status, 429);
    now += 5 * 60_000;
    await login(app);
});

test('admin list records real payment transitions including delayed approval and keeps their times on retries', async t => {
    let now = Date.now() - 60_000;
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const headers = await login(app);
    const buyer = await app.create();
    const createdAt = iso(now);
    const read = async () => (await app.call(root, { headers })).body.orders[0];
    for (const [outcome, status] of [['fail', 'failed'], ['cancel', 'cancelled'], ['delay', 'processing']]) {
        now += 1000;
        await app.pay(buyer.ownerToken, outcome);
        const row = await read();
        assert.equal(row.createdAt, createdAt);
        assert.equal(row.paymentUpdatedAt, iso(now));
        assert.equal(row.status, status);
        assert.equal(row.fulfillmentStatus, null);
        assert.equal(row.paidAt, null);
        now += 500;
        await app.pay(buyer.ownerToken, outcome);
        assert.deepEqual(await read(), row);
    }
    now = Date.now() + 3000;
    await app.call('/api/order', { token: buyer.ownerToken });
    const paid = await read();
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paidAt, iso(now));
    assert.equal(paid.paymentUpdatedAt, paid.paidAt);
    now += 1000;
    await app.pay(buyer.ownerToken, 'approve');
    assert.deepEqual(await read(), paid);
});

test('admin list and detail expose scoped fields and production and dispatch commit once with a single shipment message', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    let headers = await login(app);
    const ops = (suffix = '', body) => app.call(root + suffix, { headers, body });
    const create = receiverName => app.create({ receiverName });
    const buyer = await create('첫받는분');
    const path = '/' + buyer.orderId;
    const createdAt = iso(now);
    const before = (await ops(path)).body.order;
    assert.deepEqual(before, { orderId: buyer.orderId, status: 'pending', senderName: '보낸분', receiverName: '첫받는분',
        fulfillmentStatus: null, createdAt, paymentUpdatedAt: null, paidAt: null, readyAt: null, producedAt: null, shippedAt: null,
        senderPhone: '010-****-0000', receiverPhone: '02-***-0000',
        message: '합성 테스트 엽서', postcode: null, baseAddress: null, detailAddress: null });
    assert.equal((await ops(path + '/produce', {})).status, 409);
    assert.equal((await ops('/missing')).status, 404);

    now += 1000;
    await app.pay(buyer.ownerToken, 'approve');
    const paidAt = iso(now);
    const owner = () => app.call('/api/order', { token: buyer.ownerToken });
    const { shareToken, postcardNumber } = (await owner()).body;
    assert.equal((await ops(path)).body.order.fulfillmentStatus, 'awaiting_address');
    assert.equal((await ops(path + '/ship', shipping)).status, 409);
    assert.equal((await ops(path + '/produce', {})).status, 409);
    assert.equal((await app.call(root + path, { token: buyer.ownerToken })).status, 401);
    assert.equal((await app.call(root + path + '/produce', { token: shareToken, body: {} })).status, 401);
    const older = await create('먼저준비');
    await app.pay(older.ownerToken, 'approve');
    await app.call('/api/address', { token: older.ownerToken, body: address });
    now += 1000;
    const readyAt = iso(now);
    await app.call('/api/address', { token: shareToken, body: address });
    now += 1000;
    await app.call('/api/address', { token: shareToken, body: { ...address, detailAddress: '재시도' } });
    const ready = (await ops(path)).body.order;
    assert.deepEqual(ready, { ...before, ...address, paidAt, paymentUpdatedAt: paidAt, postcardNumber, readyAt,
        fulfillmentStatus: 'ready_to_produce', status: 'paid' });
    const rows = (await ops()).body.orders;
    assert.deepEqual(rows.map(o => o.orderId), [older.orderId, buyer.orderId]);
    const { senderPhone, receiverPhone, message, postcode, baseAddress, detailAddress, ...summary } = ready;
    assert.deepEqual(rows[1], summary);
    await app.call('/api/inbox/preview', { body: { orderId: buyer.orderId, type: 'shipped' } });
    const inbox = await app.call('/api/inbox');
    assert.equal((await ops(path)).body.order.shippedAt, null);
    assert.equal((await ops(path + '/ship', shipping)).status, 409);
    assert.equal((await ops(path + '/produce', { orderId: older.orderId })).status, 400);
    const produced = await Promise.all([ops(path + '/produce', {}), ops(path + '/produce', {})]);
    assert.deepEqual(produced[0], produced[1]);
    assert.deepEqual(produced[0].body.order, { ...ready, producedAt: iso(now), fulfillmentStatus: 'ready_to_ship' });
    assert.equal((await owner()).body.fulfillmentStatus, 'ready_to_ship');
    now += 1000;
    const shipped = await ops(path + '/ship', shipping);
    assert.deepEqual(shipped.body.order, { ...produced[0].body.order, ...shipping, shippedAt: iso(now),
        deliveredAt: null, lastTrackedAt: null, fulfillmentStatus: 'shipped' });
    await app.stop();
    await app.boot();
    headers = await login(app);
    now += 1000;
    assert.deepEqual(await ops(path + '/ship', shipping), shipped);
    assert.deepEqual(await ops(path + '/produce', {}), shipped);
    assert.equal((await owner()).body.fulfillmentStatus, 'shipped');
    assert.equal((await ops('/' + older.orderId)).body.order.fulfillmentStatus, 'ready_to_produce');
    const { analyticsKey, shareKey } = (await owner()).body;
    assert.deepEqual((await app.call('/api/address', { token: shareToken })).body, { registered: true, analyticsKey, shareKey });
    const after = await app.call('/api/inbox');
    const shipments = after.body.messages.filter(message => message.type === 'shipped');
    assert.equal(shipments.length, 1);
    assert.equal(shipments[0].createdAt, shipped.body.order.shippedAt);
    assert.equal(after.body.messages.length, inbox.body.messages.length);
});

test('legacy records recover distinct address times before inbox backfill, keep ambiguous times unknown, and ignore shipping samples', async t => {
    const now = Date.UTC(2026, 11, 10);
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const orders = [];
    for (let i = 0; i < 8; i++) {
        const order = await app.create();
        await app.pay(order.ownerToken, 'approve');
        await app.call('/api/address', { token: order.ownerToken, body: address });
        orders.push(order);
    }
    await app.call('/api/inbox/preview', { body: { orderId: orders[0].orderId, type: 'shipped' } });
    await app.stop();
    const db = new DatabaseSync(app.filename);
    const firstDay = Date.UTC(2026, 11, 3);
    const knownReady = [];
    try {
        db.exec(`ALTER TABLE orders DROP COLUMN createdAt; ALTER TABLE orders DROP COLUMN recordedPaidAt;
            ALTER TABLE orders DROP COLUMN paymentUpdatedAt;
            ALTER TABLE addresses DROP COLUMN shippedAt; ALTER TABLE addresses DROP COLUMN producedAt;
            ALTER TABLE addresses DROP COLUMN readyAt; DELETE FROM order_approvals; DELETE FROM postcard_numbers;`);
        const stamp = db.prepare('UPDATE inbox_messages SET createdAt=? WHERE orderId=? AND type=?');
        for (let i = 0; i < orders.length; i++) {
            const paid = i < 2 ? firstDay : firstDay + i * 3600_000;
            stamp.run(iso(paid), orders[i].orderId, 'paid');
            const ready = iso(firstDay + 86_400_000 + i * 1000);
            stamp.run(ready, orders[i].orderId, 'address');
            if (i < 6) knownReady.push(ready);
        }
        db.prepare("DELETE FROM inbox_messages WHERE orderId=? AND type='address'").run(orders[6].orderId);
        stamp.run(iso(firstDay + 7 * 3600_000), orders[7].orderId, 'address'); // Same timestamp as its payment.
    } finally { db.close(); }
    await app.boot();
    let headers = await login(app);
    const read = async () => (await app.call(root, { headers })).body.orders;
    const rows = await read();
    assert.equal(rows.length, 8);
    for (const row of rows) {
        const i = orders.findIndex(o => o.orderId === row.orderId);
        assert.equal(row.fulfillmentStatus, 'ready_to_produce');
        assert.equal(row.createdAt, null);
        assert.equal(row.readyAt, knownReady[i] ?? null);
        assert.equal(row.paidAt, i < 2 ? null : iso(firstDay + i * 3600_000));
        assert.equal(row.producedAt, null);
        assert.equal(row.shippedAt, null);
    }
    assert.deepEqual(rows.map(o => o.readyAt), [...knownReady, null, null]);
    await app.stop();
    await app.boot();
    headers = await login(app);
    assert.deepEqual(await read(), rows);
});

test('phone disclosure rechecks the admin session, returns only the selected phone and audits no raw data', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const { orderId, ownerToken } = await app.create({ receiverPhone: '0311234567' });
    const headers = await login(app);
    const path = root + '/' + orderId;
    const reveal = (body, credentials = { headers }) => app.call(path + '/contact', { body, ...credentials });
    assert.doesNotMatch(JSON.stringify((await app.call(root, { headers })).body), /Phone|01000000000|0311234567/);
    const detail = (await app.call(path, { headers })).body.order;
    assert.equal(detail.senderPhone, '010-****-0000');
    assert.equal(detail.receiverPhone, '031-***-4567');
    assert.equal((await reveal({ party: 'sender' }, { token: ownerToken })).status, 401);
    for (const body of [{}, { party: 'both' }, { party: 'sender', orderId }]) assert.equal((await reveal(body)).status, 400);
    assert.deepEqual((await reveal({ party: 'receiver' })).body, { phone: '0311234567' });
    assert.deepEqual((await reveal({ party: 'sender' })).body, { phone: '01000000000' });
    now += 3600000;
    assert.equal((await reveal({ party: 'receiver' })).status, 401);
    const db = new DatabaseSync(app.filename, { readOnly: true });
    try {
        const audit = db.prepare('SELECT * FROM admin_phone_audit ORDER BY id').all();
        assert.deepEqual(audit.map(row => row.party), ['receiver', 'sender']);
        assert.equal(audit[0].actor, audit[1].actor);
        assert.match(audit[0].actor, /^[a-f0-9]{16}$/);
        assert.doesNotMatch(JSON.stringify(audit), /01000000000|0311234567/);
    } finally { db.close(); }
});

test('server pages, counts and literal search stay compact while a selected order leaves the queue', async t => {
    const app = await fixture(t, { adminPassword: password });
    const headers = await login(app);
    const search = body => app.call(root + '/search', { headers, body });
    const orders = [];
    for (let i = 0; i < 33; i++) {
        const order = await app.create({ receiverName: '주문테스트' });
        await app.pay(order.ownerToken, 'approve');
        await app.call('/api/address', { token: order.ownerToken, body: address });
        orders.push(order);
    }
    assert.equal((await app.call(root, { headers })).body.orders.length, 30);
    const first = (await search({ filter: 'ready_to_produce', pageSize: 10 })).body;
    assert.equal(first.orders.length, 10);
    assert.equal(first.counts.all, 33);
    const id = first.orders[0].orderId;
    assert.equal((await search({ search: id })).body.total, 1);
    assert.equal((await search({ search: '일 3번째 엽서' })).body.total, 1);
    assert.equal((await search({ search: '%' })).body.total, 0);
    assert.equal((await search({ search: '주문테스트' })).body.total, 33);
    const last = (await search({ pageSize: 10, page: 99 })).body;
    assert.equal(last.page, 4);
    assert.equal(last.orders.length, 3);
    assert.equal(last.orders.at(-1).orderId, orders.at(-1).orderId);
    await app.call(root + '/' + id + '/hold', { headers, body: {} });
    const after = (await search({ filter: 'ready_to_produce', selectedId: id })).body;
    assert.equal(after.selected.onHold, true);
    assert.equal(after.total, 32);
    assert.equal(after.counts.held, 1);
    assert.ok(after.orders.every(row => row.orderId !== id));
    assert.doesNotMatch(JSON.stringify(after), /Phone|Token|message|Address"|postcode|addressHistory/);
    for (const body of [{ page: -1 }, { pageSize: 10000 }, { search: [] }, { filter: 'arbitrary' }]) {
        assert.equal((await search(body)).status, 400);
    }
});

test('shipping once queues one notice; concurrent return/loss/reship logs never mutate that dispatch', async t => {
    let now = Date.now();
    const app = await fixture(t, { adminPassword: password, clock: () => now });
    const headers = await login(app);
    const { ownerToken, orderId } = await app.create();
    const op = (action, body = {}) => app.call(root + '/' + orderId + '/' + action, { headers, body });
    const log = (kind, expectedCount, requestId) => op('incident', {
        kind, reason: '모의 사유', followUp: '모의 처리', expectedCount, requestId,
        ...(kind === 'reshipped' && { trackingNumber: '0123456789013' }),
    });
    await app.pay(ownerToken, 'approve');
    await app.call('/api/address', { token: ownerToken, body: address });
    assert.equal((await log('lost', 0, 'synthetic-incident-1')).status, 409);
    await op('produce');
    const [first, second] = await Promise.all([op('ship', shipping),op('ship', shipping)]);
    assert.deepEqual(first,second);
    const shipped = iso(now);
    assert.equal(first.body.order.shippedAt, shipped);
    now += 1000;
    assert.equal((await log('reshipped', 0, 'synthetic-incident-0')).status, 409);
    const retry = () => log('returned', 0, 'synthetic-incident-1');
    const logs = await Promise.all([retry(), retry()]);
    assert.deepEqual(logs[0], logs[1]);
    assert.equal(logs[0].body.order.incidents.length, 1);
    assert.equal((await log('lost', 0, 'synthetic-incident-2')).status, 409);
    assert.equal((await log('lost', 1, 'synthetic-incident-1')).status, 409);
    await log('lost', 1, 'synthetic-incident-2');
    const again = await log('reshipped', 2, 'synthetic-incident-3');
    assert.deepEqual(again.body.order.incidents.map(row => row.kind), ['reshipped','lost','returned']);
    assert.equal(again.body.order.shippedAt, shipped);
    assert.equal((await log('reshipped', 3, 'synthetic-incident-4')).status, 409);
    assert.equal((await op('ship', shipping)).status, 409);
    assert.equal((await op('ship', { trackingNumber: '0123456789013' })).body.order.shippedAt, shipped);
    const notices = (await app.call('/api/inbox')).body.messages.filter(row => row.type === 'shipped');
    assert.deepEqual(notices.map(item => item.createdAt), [iso(now), shipped]);
    assert.doesNotMatch(JSON.stringify((await app.call('/api/order', { token: ownerToken })).body), /incidents|모의 사유/);
});

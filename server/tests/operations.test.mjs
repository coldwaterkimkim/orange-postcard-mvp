import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { adminLogin, authenticate, fixture } from './helpers.mjs';

const password = 'local-operations-only';
const HOUR = 3600000;

test('KST notification windows use only approvals and show the latest due reminder once', async t => {
    let now = Date.parse('2026-06-12T09:00:00+09:00');
    const app = await fixture(t, { clock: () => now, adminPassword: password });
    const first = await app.create();
    const second = await app.create();
    for (const item of [first, second]) await app.pay(item.ownerToken, 'approve');
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    db.prepare('UPDATE order_approvals SET approvedAt=? WHERE orderId=?').run(now-48*HOUR, second.orderId);
    const reminders = async () => (await app.call('/api/inbox')).body.messages.filter(row => row.type.startsWith('reminder'));
    now += 24*HOUR;
    assert.equal((await reminders()).length, 0);
    now += HOUR;
    for (let i=0; i<2; i++) {
        const items = await reminders();
        assert.deepEqual(items.map(item => item.type).sort(), ['reminder24','reminder72']);
        assert.equal(items.find(item => item.type === 'reminder72').orderId, second.orderId);
        assert.ok(items.every(item => !item.ownerToken && item.link.startsWith('/my-postcards/')));
    }
    // At 25 hours the original checkout tab no longer owns this order.
    const owner = await authenticate(app, { senderName: '보낸분', senderPhone: '01000000000' });
    const registered = await app.call('/api/lookup/address', { headers: owner, token: first.orderId, body: { postcode: '12345', baseAddress: '합성 주소', detailAddress: '' } });
    assert.equal(registered.status, 200);
    now += 48*HOUR;
    assert.equal((await reminders()).length, 2);
    const path = '/api/admin/operations';
    assert.equal((await app.call(path)).status, 401);
    const headers = await adminLogin(app,password);
    const { counts, system } = (await app.call(path,{headers})).body;
    assert.deepEqual([counts.total, counts.waiting, counts.produce, counts.over72], [2,1,1,1]);
    assert.ok(system.local && !system.enabled);
    const list = async filter => app.call(path, { headers, body: { filter, offset: 0 } });
    assert.equal((await list('over72')).body.items[0].id, second.orderId);
    assert.equal((await list('bogus')).status, 400);
    assert.equal(JSON.stringify((await list('total')).body).includes('01000000000'), false);
    now += 48*HOUR;
    const summary = (await app.call(path,{headers:await adminLogin(app,password)})).body;
    assert.equal(summary.counts.review,1);
    assert.equal(summary.counts.over7,1);
    assert.equal((await reminders()).length,2);
});

test('paused lookup codes expire before resumption', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now, adminPassword: password });
    const headers = await adminLogin(app, password);
    const command = action => app.call('/api/admin/sms',{headers,body:{action,kind:'otp'}});
    await command('pause');
    const result = await app.call('/api/lookup/start',{ body:{senderName:'확인',senderPhone:'01000000000'} });
    assert.equal(result.body.smsDelayed,true);
    assert.deepEqual((await app.call('/api/inbox')).body.messages,[]);
    now += 180000;
    await command('resume');
    assert.equal((await app.call('/api/admin/operations',{headers})).body.counts.sms_expired,1);
    assert.deepEqual((await app.call('/api/inbox')).body.messages,[]);
});

test('발송 지연은 제작 후 24시간부터 집계하고 미결제 모의 주문은 결제 확인에서 제외한다', async t => {
    let now = Date.parse('2026-12-14T12:00:00+09:00');
    const app = await fixture(t, { clock: () => now, adminPassword: password });
    const order = await app.create();
    await app.create();
    await app.pay(order.ownerToken, 'approve');
    await app.call('/api/address', { token: order.ownerToken, body: { postcode: '01234', baseAddress: '가상로', detailAddress: '' } });
    const action = async name => app.call('/api/admin/orders/' + order.orderId + '/' + name,
        { headers: await adminLogin(app,password), body: name === 'ship' ? { trackingNumber: '0123456789012' } : {} });
    const path = '/api/admin/operations';
    const load = async filter => (await app.call(path, { headers: await adminLogin(app,password),
        body: filter ? { filter, offset: 0 } : undefined })).body;
    assert.equal((await action('produce')).status, 200);
    const produced = new Date(now).toISOString();
    now += 24 * HOUR - 1;
    assert.equal((await load()).counts.ship_late, 0);
    now++;
    const { counts } = await load();
    assert.deepEqual([counts.ship_late, counts.ship, counts.total, counts.payment_review], [1,1,1,0]);
    assert.deepEqual((await load('payment_review')).items, []);
    const [row] = (await load('ship_late')).items;
    assert.deepEqual([row.id, row.stage, row.createdAt], [order.orderId, 'ship_late', produced]);
    assert.equal((await load('ship')).items[0].stage, 'ship');
    assert.equal((await app.call(path, { body: { filter: 'payment_review', offset: 0 } })).status, 401);
    assert.equal((await action('ship')).status, 200);
    assert.deepEqual((await load('ship_late')).items, []);
});

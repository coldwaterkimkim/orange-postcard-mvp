import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { adminLogin, authenticate, fixture } from './helpers.mjs';

test('operator holds, uncertain outcome and a single reattempt preserve the customer reply', async t => {
    const password = 'sms-operator-fixture';
    const app = await fixture(t, { adminPassword: password });
    const admin = await adminLogin(app, password);
    const sender = await authenticate(app, { senderName: '문의', senderPhone: '01000000000' });
    const command = (body, headers = admin) => app.call('/api/admin/sms', { body, headers });
    const pause = { action: 'pause', kind: 'reply' };
    assert.equal((await command(pause, sender)).status, 401);
    assert.equal((await command({ ...pause, kind: 'other' })).status, 400);
    assert.equal((await command(pause)).status, 200);
    const { id } = (await app.call('/api/lookup/inquiries', { headers: sender, body: {
        requestId: randomUUID(), orderId: null, body: '도움이 필요합니다.',
    } })).body;
    const path = '/api/admin/inquiries/' + id;
    const messages = async () => (await app.call('/api/inbox')).body.messages.filter(row => row.inquiryId === id);
    const response = await app.call(path + '/answer', { headers: admin, body: { body: '답변입니다.' } });
    const item = response.body.inquiry;
    assert.equal(item.deliveryStatus, 'held');
    assert.equal((await messages()).length, 0);
    const retry = { action: 'retry', id: item.smsId, attempts: item.smsAttempts };
    assert.equal((await command(retry)).status, 409);
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const result = db.prepare('UPDATE local_sms_events SET state=? WHERE id=?');
    result.run('unknown', item.smsId);
    assert.equal((await command(retry)).status, 409);
    const owned = (await app.call('/api/lookup/inquiries/' + id, { headers: sender })).body.inquiry;
    assert.equal(owned.reply.body, '답변입니다.');
    assert.equal(owned.deliveryStatus, undefined);
    assert.equal((await command({ ...pause, action: 'resume' })).status, 200);
    assert.equal((await messages()).length, 0);
    result.run('failed', item.smsId);
    const results = await Promise.all([command(retry), command(retry)]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    assert.equal((await messages()).length, 1);
    assert.equal((await app.call(path, { headers: admin })).body.inquiry.reply.body, '답변입니다.');
});

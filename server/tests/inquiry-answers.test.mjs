import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { adminLogin, authenticate, fixture } from './helpers.mjs';

const customerApi = '/api/lookup/inquiries';
const adminApi = '/api/admin/inquiries';
const password = 'synthetic-inquiry-admin-password';
const sender = { senderName: '합성발신', senderPhone: '01000004444' };
const smsFrom = '01000002222';
const options = { adminPassword: password, smsFrom };
const newInquiry = (body = '합성 문의입니다.', orderId = null) => ({ requestId: randomUUID(), orderId, body });

async function create(app, headers, body = newInquiry(), origin = app.origin) {
    const result = await app.call(customerApi, { headers, origin, body });
    assert.equal(result.status, 200);
    return result.body.id;
}

async function receipts(app) {
    return (await app.call('/api/inbox')).body.messages.filter(message => message.type === 'inquiry-answer');
}

function withDatabase(app, action) {
    const db = new DatabaseSync(app.filename);
    try { return action(db); } finally { db.close(); }
}

test('a guest receipt is private and can enable reply SMS only after the matching customer verifies', async t => {
    const app = await fixture(t, options);
    const admin = await adminLogin(app, password);
    const guest = { ...sender, requestId: randomUUID(), body: '첫 방문 문의입니다.' };
    const send = body => app.call('/api/inquiries', { body });
    const first = await send(guest);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body), ['id']);
    assert.deepEqual(await send(guest), first);
    assert.equal((await send({ ...guest, orderId: randomUUID() })).status, 400);
    assert.equal((await send({ ...guest, body: '다른 내용' })).status, 409);
    const customerPath = customerApi + '/' + first.body.id;
    const adminPath = adminApi + '/' + first.body.id;
    const optIn = headers => app.call(customerPath + '/notifications', { headers, body: {} });
    assert.equal((await app.call(customerPath)).status, 401);
    assert.equal((await optIn({})).status, 401);
    const other = await authenticate(app, { senderName: sender.senderName, senderPhone: '01000005555' });
    assert.equal((await optIn(other)).status, 404);
    const answer = await app.call(adminPath + '/answer', { headers: admin, body: { body: '답변입니다.' } });
    assert.equal(answer.body.inquiry.notificationStatus, 'unverified');
    assert.equal((await app.call(adminPath + '/notify', { headers: admin, body: {} })).body.inquiry.notificationStatus, 'unverified');
    assert.deepEqual(await receipts(app), []);
    const own = await authenticate(app, sender);
    const detail = (await app.call(customerPath, { headers: own })).body.inquiry;
    assert.equal(detail.replySmsEnabled, false);
    assert.equal(detail.reply.body, '답변입니다.');
    assert.deepEqual(await receipts(app), []);
    assert.deepEqual(await optIn(own), { status: 200, body: { ok: true } });
    assert.equal((await optIn(own)).status, 200);
    const messages = await receipts(app);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].phone, sender.senderPhone);
    assert.equal(messages[0].link, app.origin + '/inquiries/?via=sms#' + first.body.id);
    assert.equal((await app.call(customerPath, { headers: own })).body.inquiry.replySmsEnabled, true);
});

test('only local operators can answer; the customer sees one immutable reply and the queue lists old pending inquiries first', async t => {
    let now = Date.now();
    const app = await fixture(t, { ...options, clock: () => now });
    const admin = await adminLogin(app, password);
    const customer = await authenticate(app, sender);
    const other = await authenticate(app, { senderName: '다른발신', senderPhone: '01000005555' });
    const order = await app.create(sender);
    await app.pay(order.ownerToken, 'approve');
    const initialMessages = (await app.call('/api/inbox')).body.messages;
    const text = '첫 문장입니다. 두 번째 문장은 목록에 없어요.';
    const id = await create(app, customer, newInquiry(text, order.orderId));
    const path = adminApi + '/' + id;
    const firstDate = new Date(now).toISOString();
    const second = await create(app, other); // Same clock tick: insertion order breaks the tie.
    now += 1000;
    const third = await create(app, customer);
    const { analyticsKey, ...customerDetail } = (await app.call(customerApi + '/' + id, { headers: customer })).body.inquiry;
    assert.deepEqual((await app.call(path, { headers: admin })).body.inquiry,
        { ...customerDetail, ...sender, notificationStatus: null });
    assert.deepEqual(Object.keys(customerDetail.relatedOrder).sort(),
        ['fulfillmentStatus', 'orderId', 'postcardNumber', 'receiverName', 'status']);
    const list = () => app.call(adminApi, { headers: admin }).then(res => res.body.inquiries);
    const queue = await list();
    assert.deepEqual(queue.map(row => row.id), [id, second, third]);
    assert.deepEqual(queue[0], { id, status: 'pending', preview: '첫 문장입니다.', createdAt: firstDate,
        senderName: sender.senderName, notificationStatus: null });

    for (const [url, body] of [[adminApi], [path], [path + '/answer', { body: '답변' }], [path + '/notify', {}]]) {
        for (const auth of [{}, { headers: customer }, { token: order.ownerToken }]) {
            assert.equal((await app.call(url, { ...auth, body })).status, 401);
        }
    }
    assert.equal((await app.call(path + '/notify', { headers: admin, body: {} })).status, 409);
    for (const body of [{}, { body: ' ' }, { body: '답\0변' }, { body: '답변', phone: sender.senderPhone }]) {
        assert.equal((await app.call(path + '/answer', { headers: admin, body })).status, 400);
    }
    assert.equal((await app.call(adminApi + '/' + randomUUID() + '/answer', { headers: admin, body: { body: '답변' } })).status, 404);

    const submissions = ['  답변\r\n둘째 줄 ', '답변\n둘째 줄', '다른 운영자 답변'];
    const submit = body => app.call(path + '/answer', { headers: admin, body: { body } });
    const results = await Promise.all(submissions.map(submit));
    const winner = results.find(result => result.status === 200).body.inquiry;
    const accepted = winner.reply.body;
    for (const [index, result] of results.entries()) {
        if (submissions[index].trim().replaceAll('\r\n', '\n') === accepted) assert.deepEqual(result.body.inquiry, winner);
        else assert.equal(result.status, 409);
    }
    assert.deepEqual(winner, { ...customerDetail, ...sender, status: 'answered', notificationStatus: 'sent',
        reply: { body: accepted, createdAt: new Date(now).toISOString() } });
    now += 1000;
    assert.deepEqual((await submit(accepted)).body.inquiry, winner);
    assert.deepEqual((await app.call(path + '/notify', { headers: admin, body: {} })).body.inquiry, winner);
    const finalQueue = await list();
    assert.deepEqual(finalQueue.map(row => row.id), [second, third, id]);
    assert.equal(finalQueue[2].notificationStatus, 'sent');
    const detail = customerApi + '/' + id;
    assert.deepEqual((await app.call(detail, { headers: customer })).body.inquiry,
        { ...customerDetail, analyticsKey, status: 'answered', reply: winner.reply });
    assert.equal((await app.call(detail)).status, 401);
    assert.equal((await app.call(detail, { headers: admin })).status, 401);
    assert.equal((await app.call(detail, { headers: other })).status, 404);
    const messages = (await app.call('/api/inbox')).body.messages;
    assert.deepEqual(messages.filter(row => row.type !== 'inquiry-answer'), initialMessages);
    assert.deepEqual(messages.filter(row => row.type === 'inquiry-answer'), [{
        id: 'inquiry-answer-' + id, type: 'inquiry-answer', inquiryId: id, phone: sender.senderPhone, fromPhone: smsFrom,
        createdAt: winner.reply.createdAt, text: '[오렌지포스트카드] 남겨주신 문의에 답변이 등록되었습니다.',
        link: app.origin + '/inquiries/?via=sms#' + id, linkLabel: '답변 확인하기',
    }]);
});

for (const host of ['loopback', 'LAN']) {
    test(host + ' reply link preserves the verified creation origin and uses the customer session on that host', async t => {
        const app = await fixture(t, { ...options, host: '0.0.0.0' });
        if (host === 'LAN' && !app.lan) return t.skip('No private LAN interface available');
        const origin = host === 'LAN' ? app.lan : app.origin;
        const customer = await authenticate(app, sender, origin);
        const admin = await adminLogin(app, password);
        const input = newInquiry();
        assert.equal((await app.call(customerApi, { origin, headers: customer, body: { ...input, origin: 'https://other.invalid' } })).status, 400);
        assert.equal((await app.call(customerApi, { origin, headers: { ...customer, Origin: 'https://other.invalid' }, body: input })).status, 403);
        const id = await create(app, customer, input, origin);
        const path = adminApi + '/' + id;
        if (app.lan) {
            assert.equal((await app.call(path + '/answer', { origin: app.lan, headers: admin, body: { body: '답변' } })).status, 403);
            const otherHost = host === 'LAN' ? app.origin : app.lan;
            assert.equal(await create(app, customer, input, otherHost), id);
        }
        assert.equal((await app.call(path + '/answer', { headers: admin, body: { body: '확인했습니다.' } })).status, 200);
        const [message] = await receipts(app);
        assert.equal(message.link, origin + '/inquiries/?via=sms#' + id);
        const link = new URL(message.link);
        const apiPath = customerApi + '/' + link.hash.slice(1);
        assert.equal((await app.call(apiPath, { origin: link.origin })).status, 401);
        assert.deepEqual((await app.call(apiPath, { origin: link.origin, headers: customer })).body.inquiry.reply.body, '확인했습니다.');
    });
}

test('a failed provider leaves the reply visible across restart; concurrent operators retry only the notification once', async t => {
    let now = Date.now();
    const config = { ...options, clock: () => now };
    const app = await fixture(t, config);
    const customer = await authenticate(app, sender);
    let admin = await adminLogin(app, password);
    const id = await create(app, customer);
    const path = adminApi + '/' + id;
    const answer = { body: '합성 답변' };
    withDatabase(app, db => db.exec(`CREATE TRIGGER simulated_offline BEFORE INSERT ON inquiry_answer_messages
        BEGIN SELECT RAISE(ABORT,'local test provider offline'); END`));
    const result = await app.call(path + '/answer', { headers: admin, body: answer });
    assert.equal(result.status, 200);
    const failed = result.body.inquiry;
    assert.equal(failed.status, 'answered');
    assert.equal(failed.notificationStatus, 'failed');
    const customerDetail = () => app.call(customerApi + '/' + id, { headers: customer });
    assert.deepEqual((await customerDetail()).body.inquiry.reply, failed.reply);
    assert.deepEqual(await receipts(app), []);
    await app.stop();
    now += 1000;
    await app.boot();
    admin = await adminLogin(app, password);
    assert.deepEqual((await app.call(path, { headers: admin })).body.inquiry, failed);
    assert.deepEqual((await customerDetail()).body.inquiry.reply, failed.reply);
    assert.deepEqual((await app.call(path + '/notify', { headers: admin, body: {} })).body.inquiry, failed);
    withDatabase(app, db => db.exec('DROP TRIGGER simulated_offline'));
    assert.deepEqual((await app.call(path + '/answer', { headers: admin, body: answer })).body.inquiry, failed);
    assert.deepEqual(await receipts(app), []);

    const peer = await fixture(t, { ...config, filename: app.filename });
    const peerAdmin = await adminLogin(peer, password);
    const retry = (server, headers) => server.call(path + '/notify', { headers, body: {} });
    const sent = { ...failed, notificationStatus: 'sent' };
    const retries = await Promise.all([retry(peer, peerAdmin), retry(app, admin), retry(peer, peerAdmin)]);
    for (const res of retries) assert.deepEqual(res, { status: 200, body: { inquiry: sent } });
    const saved = await receipts(app);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].createdAt, new Date(now).toISOString());
    assert.equal(saved[0].phone, sender.senderPhone);
    await app.stop();
    await app.boot();
    assert.deepEqual(await receipts(app), saved);
    assert.deepEqual((await retry(app, await adminLogin(app, password))).body.inquiry, sent);
    assert.deepEqual(await receipts(peer), saved);
});

test('a stage-two inquiry without an origin gets a relative link; a committed pending reply resumes after restart', async t => {
    const app = await fixture(t, options);
    const customer = await authenticate(app, sender);
    const id = await create(app, customer);
    const path = adminApi + '/' + id;
    await app.stop();
    // Recreate the stage-two schema of this disposable database, preserving the inquiry and session.
    withDatabase(app, db => db.exec(`DROP TABLE inquiry_answer_messages; DROP TABLE inquiry_replies;
        ALTER TABLE inquiries DROP COLUMN origin`));
    await app.boot();
    assert.equal((await app.call(customerApi + '/' + id, { headers: customer })).body.inquiry.reply, null);
    await app.stop();
    // This is the durable checkpoint between accepting a reply and attempting its first notification.
    const stamp = Date.now() - 1000;
    withDatabase(app, db => {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('INSERT INTO inquiry_replies(inquiryId,body,createdAt) VALUES (?,?,?)').run(id, '보존한 답변', stamp);
        db.prepare("UPDATE inquiries SET status='answered' WHERE id=?").run(id);
        db.exec('COMMIT');
    });
    await app.boot();
    const admin = await adminLogin(app, password);
    const before = (await app.call(path, { headers: admin })).body.inquiry;
    assert.equal(before.notificationStatus, 'pending');
    assert.deepEqual(before.reply, { body: '보존한 답변', createdAt: new Date(stamp).toISOString() });
    assert.deepEqual(await receipts(app), []);
    const results = await Promise.all([
        app.call(path + '/notify', { headers: admin, body: {} }),
        app.call(path + '/answer', { headers: admin, body: { body: '보존한 답변' } }),
    ]);
    for (const result of results) assert.deepEqual(result.body.inquiry, { ...before, notificationStatus: 'sent' });
    const saved = await receipts(app);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].link, '/inquiries/?via=sms#' + id);
});

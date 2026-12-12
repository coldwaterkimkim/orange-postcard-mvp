import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { authenticate, fixture } from './helpers.mjs';

const root = '/api/lookup/inquiries';
const candidates = '/api/lookup/inquiry-orders';
const sender = { senderName: '모의발신', senderPhone: '01000001111' };
const draft = (changes = {}) => ({ requestId: randomUUID(), orderId: null, body: '문의할 내용입니다.', ...changes });

test('guest submission limits count distinct requests and expire after an hour', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const guest = { ...sender, body: '일반 문의', requestId: randomUUID() };
    const send = (body) => app.call('/api/inquiries', { body });
    const first = await send(guest);
    assert.equal(first.status, 200);
    for (let i = 1; i < 5; i++) assert.equal((await send({ ...guest, requestId: randomUUID() })).status, 200);
    assert.equal((await send({ ...guest, requestId: randomUUID() })).status, 429);
    assert.deepEqual(await send(guest), first);
    for (let i = 0; i < 15; i++) {
        assert.equal((await send({ ...guest, senderPhone: '0101000' + String(i).padStart(4, '0'), requestId: randomUUID() })).status, 200);
    }
    assert.equal((await send({ ...guest, senderPhone: '01000007777', requestId: randomUUID() })).status, 429);
    now += 3_600_000;
    assert.equal((await send({ ...guest, requestId: randomUUID() })).status, 200);
});

test('an authenticated sender with no orders can submit once, recover a lost response and read only inquiry projections', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const body = draft({ body: '  첫 문의\r\n' + '🍊'.repeat(85) + '  ' });
    for (const path of [root, candidates, root + '/' + randomUUID()]) {
        assert.equal((await app.call(path)).status, 401);
    }
    assert.equal((await app.call(root, { body })).status, 401);
    let headers = await authenticate(app, sender);
    assert.deepEqual(await app.call(root, { headers }), { status: 200, body: { inquiries: [] } });
    assert.deepEqual(await app.call(candidates, { headers }), { status: 200, body: { orders: [] } });
    const inbox = (await app.call('/api/inbox')).body;
    for (const invalid of [draft({ body: '  ' }), draft({ body: '중간\u0000문자' }), draft({ requestId: '' }),
        draft({ orderId: '잘못된 번호' }), { requestId: randomUUID(), body: '주문 키 누락' }, draft({ senderName: '다른분' })]) {
        assert.equal((await app.call(root, { headers, body: invalid })).status, 400);
    }
    const send = () => app.call(root, { headers, body });
    const [original, duplicate] = await Promise.all([send(), send()]);
    assert.equal(original.status, 200);
    assert.deepEqual(Object.keys(original.body), ['id']);
    assert.notEqual(original.body.id, body.requestId);
    assert.deepEqual(duplicate, original);
    const detailPath = root + '/' + original.body.id;
    const saved = body.body.trim().replaceAll('\r\n', '\n');
    const createdAt = new Date(now).toISOString();
    const detail = await app.call(detailPath, { headers });
    assert.match(detail.body.inquiry.analyticsKey, /^[a-f0-9-]{36}$/);
    assert.deepEqual(detail, {
        status: 200, body: { inquiry: { analyticsKey: detail.body.inquiry.analyticsKey, id: original.body.id, body: saved, status: 'pending', createdAt, relatedOrder: null, reply: null, replySmsEnabled: true } },
    });
    assert.deepEqual((await app.call(root, { headers })).body, {
        inquiries: [{ id: original.body.id, status: 'pending', createdAt, preview: '첫 문의' }],
    });
    now += 1000;
    const second = await app.call(root, { headers, body: draft() });
    assert.equal(second.status, 200);
    assert.deepEqual((await app.call(root, { headers })).body.inquiries.map(i => i.id), [second.body.id, original.body.id]);
    await app.stop();
    await app.boot();
    assert.deepEqual(await send(), original);
    assert.equal((await app.call(root, { headers, body: { ...body, body: '다른 내용' } })).status, 409);
    assert.deepEqual((await app.call('/api/inbox')).body, inbox);
    assert.equal((await app.call('/api/lookup/logout', { headers, body: {} })).status, 200);
    for (const path of [root, candidates, detailPath]) assert.equal((await app.call(path, { headers })).status, 401);
    assert.equal((await send()).status, 401);
    now += 60_000;
    headers = await authenticate(app, sender);
    assert.deepEqual(await send(), original);
    now += 30 * 60_000;
    for (const path of [root, candidates, detailPath]) assert.equal((await app.call(path, { headers })).status, 401);
    assert.equal((await send()).status, 401);
});

test('all of the verified sender’s payment states are eligible, and an inquiry reports the linked order’s current status', async t => {
    const now = Date.now() - 3600_000;
    const app = await fixture(t, { clock: () => now });
    const headers = await authenticate(app, sender);
    const expected = [];
    let failedOrder;
    for (const [status, outcome] of [['pending', null], ['processing', 'delay'], ['failed', 'fail'], ['cancelled', 'cancel'], ['paid', 'approve']]) {
        const order = await app.create({ ...sender, receiverName: '합성수신' });
        if (outcome) await app.pay(order.ownerToken, outcome);
        const row = { orderId: order.orderId, receiverName: '합성수신', status };
        if (status === 'paid') row.postcardNumber = (await app.call('/api/order', { token: order.ownerToken })).body.postcardNumber;
        expected.unshift(row);
        const data = draft({ orderId: order.orderId, body: status + ' 모의 문의' });
        const post = await app.call(root, { headers, body: data });
        assert.equal(post.status, 200);
        const path = root + '/' + post.body.id;
        assert.deepEqual((await app.call(path, { headers })).body.inquiry.relatedOrder, {
            ...row, fulfillmentStatus: status === 'paid' ? 'awaiting_address' : null,
        });
        if (status === 'failed') failedOrder = { path, order };
    }
    assert.deepEqual(await app.call(candidates, { headers }), { status: 200, body: { orders: expected } });
    const { order, path } = failedOrder;
    await app.pay(order.ownerToken, 'approve');
    await app.call('/api/address', { token: order.ownerToken, body: { postcode: '00000', baseAddress: '합성로', detailAddress: '' } });
    const related = (await app.call(path, { headers })).body.inquiry.relatedOrder;
    assert.equal(related.status, 'paid');
    assert.equal(related.fulfillmentStatus, 'ready_to_produce');
    assert.deepEqual(Object.keys(related).sort(), ['fulfillmentStatus', 'orderId', 'postcardNumber', 'receiverName', 'status']);
});

test('previews end at the first sentence or newline; only long text without a terminator is clipped', async t => {
    const app = await fixture(t);
    const headers = await authenticate(app, sender);
    const long = '선물'.repeat(60);
    for (const [text, preview] of [
        ['배송이 궁금합니다. 두 번째 문장입니다.', '배송이 궁금합니다.'],
        ['“3.9일 걸리나요?” 두 번째 문장입니다.', '“3.9일 걸리나요?”'],
        ['도와주세요!두 번째 문장입니다.', '도와주세요!'],
        ['기다렸는데… 두 번째 문장입니다.', '기다렸는데…'],
        ['첫 줄\n두 번째 문장입니다.', '첫 줄'],
        [long + '? 두 번째 문장입니다.', long + '?'],
        ['🍊'.repeat(90), '🍊'.repeat(80)],
    ]) {
        const post = await app.call(root, { headers, body: draft({ body: text }) });
        assert.equal(post.status, 200);
        const row = (await app.call(root, { headers })).body.inquiries.find(i => i.id === post.body.id);
        assert.equal(row.preview, preview);
    }
});

test('changing either verified identity field hides foreign inquiries and orders; a rejected link can be explicitly removed and retried', async t => {
    let now = Date.now();
    const app = await fixture(t, { clock: () => now });
    const mine = await app.create(sender);
    await app.pay(mine.ownerToken, 'approve');
    const ownerHeaders = await authenticate(app, sender);
    const ownRequest = draft({ orderId: mine.orderId });
    const own = await app.call(root, { headers: ownerHeaders, body: ownRequest });
    assert.equal(own.status, 200);
    const path = root + '/' + own.body.id;
    const missingInquiry = root + '/' + randomUUID();
    const { shareToken } = (await app.call('/api/order', { token: mine.ownerToken })).body;
    for (const token of [mine.ownerToken, shareToken]) {
        assert.equal((await app.call(path, { token })).status, 401);
        assert.equal((await app.call(root, { token, body: ownRequest })).status, 401);
    }
    for (const identity of [{ ...sender, senderName: '다른분' }, { ...sender, senderPhone: '01000009999' }]) {
        now += 60_000;
        const headers = await authenticate(app, identity);
        assert.deepEqual((await app.call(root, { headers })).body, { inquiries: [] });
        assert.deepEqual((await app.call(candidates, { headers })).body, { orders: [] });
        const denied = await app.call(path, { headers });
        assert.equal(denied.status, 404);
        assert.deepEqual(denied, await app.call(missingInquiry, { headers }));
        const request = draft({ orderId: mine.orderId });
        const foreign = await app.call(root, { headers, body: request });
        assert.equal(foreign.status, 404);
        assert.deepEqual(foreign, await app.call(root, { headers, body: { ...request, orderId: randomUUID() } }));
        const collision = await app.call(root, { headers, body: { ...ownRequest, orderId: null } });
        assert.equal(collision.status, 409);
        assert.deepEqual(Object.keys(collision.body), ['error']);
        assert.deepEqual((await app.call(root, { headers })).body, { inquiries: [] });
        const unlinked = await app.call(root, { headers, body: { ...request, orderId: null } });
        assert.equal(unlinked.status, 200);
        assert.equal((await app.call(root + '/' + unlinked.body.id, { headers })).body.inquiry.relatedOrder, null);
        assert.equal((await app.call(root + '/' + unlinked.body.id, { headers: ownerHeaders })).status, 404);
    }
    assert.deepEqual((await app.call(root, { headers: ownerHeaders })).body.inquiries.map(i => i.id), [own.body.id]);
});

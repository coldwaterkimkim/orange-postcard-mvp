import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import bridge from '../../api/bridge.mjs';

test('fulfillment bridge isolates admin sessions and forwards only allowed revision, contact, list and incident inputs', async t => {
    const session = 'a'.repeat(64);
    const orderId = randomUUID();
    const url = 'admin/orders/' + orderId;
    const config = { POSTCARD_BRIDGE_TOKEN: 'fixture', POSTCARD_SUPABASE_URL: 'https://db.invalid',
        POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'fixture' };
    for (const [key, value] of Object.entries(config)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
        const call = JSON.parse(body);
        calls.push(call);
        if (call.p_route.startsWith('/api/admin/') && call.p_session !== session) {
            return Response.json({ __error: 401, message: '인증 필요' });
        }
        return Response.json({ ok: true });
    });
    async function post(route, body, cookie = 'postcard_admin=' + session) {
        const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
            status(code) { this.code = code; return this; }, json(payload) { this.body = payload; } };
        await bridge({ method: 'POST', query: { route }, body, headers: {
            'content-type': 'application/json', origin: 'https://orangepostcard.vercel.app', cookie,
        } }, res);
        assert.match(res.headers['Cache-Control'], /no-store/);
        return res.code;
    }
    assert.equal(await post(url + '/contact', { party: 'sender' }, 'postcard_lookup=' + session), 401);
    assert.equal(await post(url + '/contact', { party: 'receiver', orderId }), 400);
    assert.equal(await post('admin/orders/search', { pageSize: 101 }), 400);
    assert.equal(await post(url + '/ship', { addressRevision: 4 }), 400);
    assert.equal(await post(url + '/deliver', { expectedTrackingNumber: '1111111111111', deliveredAt: 1 }), 400);
    assert.equal(await post(url + '/correct-tracking', { trackingNumber: '1111111111111' }), 400);
    assert.equal(calls.length, 1);
    for (const [path, body] of [
        ['contact', { party: 'receiver' }], ['hold', { addressRevision: 0 }], ['resume', { addressRevision: 1 }],
        ['reissue', { addressRevision: 3, mode: 'remake' }], ['produce', { addressRevision: 4 }],
        ['ship', { addressRevision: 4, trackingNumber: '1111111111111' }],
        ['correct-tracking', { expectedTrackingNumber: '1111111111111', trackingNumber: '2222222222222' }],
        ['deliver', { expectedTrackingNumber: '2222222222222' }],
        ['incident', { requestId: randomUUID(), kind: 'reshipped', expectedCount: 1, reason: '모의 사유', followUp: '재확인',
            trackingNumber: '3333333333333' }],
        ['incident', { requestId: randomUUID(), kind: 'lost', expectedCount: 0, reason: '모의 사유', followUp: '재확인' }],
    ]) {
        assert.equal(await post(url + '/' + path, body), 200);
        assert.deepEqual(calls.at(-1).p_payload, body);
        assert.equal(calls.at(-1).p_session, session);
    }
    assert.equal(await post('admin/orders/search', { filter: 'held', search: '시험', page: 2 }), 200);
    assert.equal(calls.at(-1).p_payload.page, 2);
    const body = { postcode: '00000', baseAddress: '시험로', detailAddress: '', addressRevision: 2, submissionId: randomUUID() };
    assert.equal(await post('address', body), 200);
    assert.deepEqual(calls.at(-1).p_payload, body);
    assert.equal(calls.at(-1).p_session, null);
});

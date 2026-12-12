import assert from 'node:assert/strict';
import { test } from 'node:test';
import bridge from '../../api/bridge.mjs';
import { draft } from './helpers.mjs';

test('guest checkout ignores customer cookies and lookup requires its own cookie and reference', async t => {
    const site = 'https://orangepostcard.vercel.app';
    const session = 'a'.repeat(64);
    const owner = 'b'.repeat(64);
    const env = { POSTCARD_BRIDGE_TOKEN: 'fixture', POSTCARD_SUPABASE_URL: 'https://db.invalid',
        POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'fixture' };
    for (const [key, value] of Object.entries(env)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
        const call = JSON.parse(body);
        calls.push(call);
        if (call.p_route.startsWith('/api/lookup/') && call.p_session !== session) return Response.json({ __error: 401, message: '인증 필요' });
        return Response.json(call.p_route === '/api/orders' ? { checkoutUrl: '/pay/', ownerToken: owner } : { status: 'paid' });
    });
    async function request(route, body, headers) {
        const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, status(code) { this.code = code; return this; }, json(payload) { this.body = payload; } };
        await bridge({ method: body === undefined ? 'GET' : 'POST', query: { route }, body, headers: { 'content-type': 'application/json', origin: site, ...headers } }, res);
        return res;
    }
    const postcard = draft();
    const cookie = 'postcard_lookup=' + session;
    assert.equal((await request('lookup/checkout', postcard)).code, 404);
    assert.equal((await request('lookup/checkout-payment', { outcome:'approve' }, { cookie })).code, 404);
    const guest = await request('orders', postcard);
    assert.equal(guest.body.checkoutUrl, site + '/pay/');
    assert.equal(guest.headers['Set-Cookie'], undefined);
    assert.equal(guest.headers['Cache-Control'], 'private, no-store');
    assert.equal((await request('orders', postcard, { cookie })).code, 200);
    assert.deepEqual(calls[1].p_payload, postcard);
    assert.ok(calls.every(call => call.p_session === null));
    const paid = await request('mock-payment', { outcome: 'approve' }, { cookie, authorization: 'Bearer ' + owner });
    assert.equal(paid.code, 200);
    assert.deepEqual([calls[2].p_route, calls[2].p_session, calls[2].p_bearer], ['/api/mock-payment', null, owner]);
    assert.equal((await request('lookup/order', undefined, { authorization: 'Bearer ' + owner })).code, 401);
    const reference = '12345678-1234-1234-1234-123456789abc';
    assert.equal((await request('lookup/order', undefined, { cookie, authorization: 'Bearer ' + reference })).code, 200);
    assert.equal(calls.at(-1).p_bearer, reference);
    assert.equal(calls.at(-1).p_session, session);
    assert.equal((await request('lookup/address', { postcode: '01234', baseAddress: '시험로', detailAddress: '' },
        { cookie, authorization: 'Bearer ' + reference })).code, 200);
    assert.equal(calls.at(-1).p_route, '/api/lookup/address');
    const contact = { senderName: postcard.senderName, senderPhone: postcard.senderPhone };
    assert.equal((await request('lookup/start', { ...contact, purpose: 'link_order' }, { cookie })).code, 200);
    assert.equal(calls.at(-1).p_payload.purpose, 'link_order');
    assert.equal((await request('lookup/start', { ...contact, purpose: 'free text' }, { cookie })).code, 400);
});

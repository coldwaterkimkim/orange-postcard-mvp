import assert from 'node:assert/strict';
import { test } from 'node:test';
import bridge from '../../api/bridge.mjs';
import { draft } from './helpers.mjs';

test('checkout routes pass the lookup cookie and payment bearer to the matching RPC', async t => {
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
        if (call.p_session !== session) return Response.json({ __error: 401, message: '인증 필요' });
        return Response.json(call.p_route === '/api/orders' ? { checkoutUrl: '/pay/', ownerToken: owner } : { status: 'paid' });
    });
    async function request(route, body, headers) {
        const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(payload) { this.body = payload; } };
        await bridge({ method: 'POST', query: { route }, body, headers: { 'content-type': 'application/json', origin: site, ...headers } }, res);
        return res;
    }
    const postcard = draft();
    const cookie = 'postcard_lookup=' + session;
    assert.equal((await request('lookup/checkout', postcard)).code, 401);
    assert.equal((await request('lookup/checkout', postcard, { cookie })).body.checkoutUrl, site + '/pay/');
    assert.deepEqual(calls[1].p_payload, postcard);
    const paid = await request('lookup/checkout-payment', { outcome: 'approve' }, { cookie, authorization: 'Bearer ' + owner });
    assert.equal(paid.code, 200);
    assert.deepEqual([calls[2].p_route, calls[2].p_session, calls[2].p_bearer], ['/api/mock-payment', session, owner]);
    assert.equal((await request('orders', postcard)).code, 401);
    assert.equal((await request('mock-payment', { outcome: 'approve' }, { authorization: 'Bearer ' + owner })).code, 401);
});

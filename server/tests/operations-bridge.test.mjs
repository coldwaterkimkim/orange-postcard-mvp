import assert from 'node:assert/strict';
import test from 'node:test';
import bridge from '../../api/bridge.mjs';

test('operations routes preserve the admin cookie, reject untrusted fields and cannot inject a destination', async t => {
    for (const [key,value] of Object.entries({
        POSTCARD_SUPABASE_URL:'https://test.invalid', POSTCARD_SUPABASE_PUBLISHABLE_KEY:'synthetic',
        POSTCARD_BRIDGE_TOKEN:'synthetic',
    })) {
        const original = process.env[key];
        process.env[key] = value;
        t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    }
    const admin = 'a'.repeat(64);
    const received = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url.hostname,'test.invalid');
        const payload = JSON.parse(options.body);
        received.push(payload);
        return Response.json(payload.p_session === admin ? { ok:true } : { __error:401, message:'로그인 필요' });
    });
    async function send(route, body, cookie = 'postcard_admin=' + admin) {
        const result = {setHeader(){}, status(code){this.code=code;return this;}, json(){}};
        await bridge({query:{route:'admin/'+route}, method:body ? 'POST' : 'GET',
            headers:{'content-type':'application/json',cookie,origin:'https://orangepostcard.vercel.app'}, body},result);
        return result.code;
    }
    assert.equal(await send('operations',undefined,'postcard_lookup='+admin),401);
    assert.equal(await send('operations'),200);
    assert.equal(await send('operations',{filter:'over7',offset:0}),200);
    assert.equal(await send('sms',{action:'pause',kind:'reply'}),200);
    assert.equal(await send('sms',{action:'retry',id:'b'.repeat(64),attempts:1,phone:'01000000000'}),400);
    assert.equal(await send('operations',{filter:'total',offset:-1}),400);
    assert.equal(received.length,4);
    assert.equal(received.at(-1).p_route,'/api/admin/sms');
});

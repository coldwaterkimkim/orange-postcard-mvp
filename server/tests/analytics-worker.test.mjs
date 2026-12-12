import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { runAnalytics } from '../../scripts/analytics-worker.mjs';

const env = { POSTCARD_ANALYTICS_ENABLED: '1', POSTCARD_ANALYTICS_ENV: 'production',
    POSTCARD_ANALYTICS_WORKER_TOKEN: 'b'.repeat(64), POSTCARD_POSTHOG_KEY: 'phc_fixture',
    POSTCARD_POSTHOG_REGION: 'eu', POSTCARD_SUPABASE_URL: 'https://fixture.supabase.co',
    POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
const rpc = env.POSTCARD_SUPABASE_URL + '/rest/v1/rpc/postcard_analytics_worker';
const capture = 'https://eu.i.posthog.com/i/v0/e/';
const approved = { event: 'payment_succeeded', production: true, properties: {
    order_key: randomUUID(), journey_id: randomUUID(), visit_id: randomUUID(), amount: 3900, provider: 'payapp' },
    lease: randomUUID(), uuid: randomUUID(), distinct_id: randomUUID(), timestamp: '2026-06-01T23:59:59.333Z' };

// All calls are intercepted, including RPC requests. Never read the host environment.
function fixture(items, { receive = () => Response.json({ status: 1 }), ack = true } = {}) {
    const calls = [];
    const send = async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ ...options, url: String(url), body });
        if (String(url) === rpc) return Response.json(body.p_action === 'claim' ? items.shift() ?? null : ack);
        if (String(url) === capture) return receive();
        throw Error('Unexpected destination');
    };
    return { calls, run: () => runAnalytics(env, send) };
}

test('the same result is retried with its original UTC day, event ID and visitor on a new lease', async () => {
    const repeated = { ...approved, lease: randomUUID() };
    let n = 0;
    const { calls, run } = fixture([approved, repeated], { receive: () => {
        if (++n === 1) throw Error('connection lost');
        return Response.json({ status: 1 });
    } });
    assert.deepEqual(await run(), { sent: 0, retry: 1, rejected: 0, stale: 0 });
    assert.deepEqual(await run(), { sent: 1, retry: 0, rejected: 0, stale: 0 });
    assert.deepEqual(calls.map(row => row.url), [rpc, capture, rpc, rpc, capture, rpc, rpc]);
    assert.equal(calls[2].body.p_action, 'retry');
    assert.equal(calls[2].body.p_lease, approved.lease);
    assert.equal(calls[5].body.p_action, 'sent');
    assert.equal(calls[5].body.p_lease, repeated.lease);
    const outbound = calls[1];
    assert.deepEqual(outbound.body, calls[4].body);
    assert.deepEqual(outbound.body, { api_key: env.POSTCARD_POSTHOG_KEY, event: approved.event,
        uuid: approved.uuid, distinct_id: approved.distinct_id, timestamp: approved.timestamp,
        properties: { ...approved.properties, event_id: approved.uuid, event_source: 'server',
            environment: 'production', traffic_type: 'customer', $geoip_disable: true, $process_person_profile: false } });
    assert.deepEqual(outbound.headers, { 'Content-Type': 'application/json' });
    for (const row of calls) {
        assert.equal(row.redirect, 'error');
        assert.equal(row.method, 'POST');
        if (row.url === rpc) {
            assert.equal(row.body.p_token, env.POSTCARD_ANALYTICS_WORKER_TOKEN);
            assert.equal(row.headers.apikey, env.POSTCARD_SUPABASE_PUBLISHABLE_KEY);
            assert.doesNotMatch(JSON.stringify(row), /phc_fixture/);
        }
    }
});

test('a confirmed PostHog Ok response acknowledges the leased event once without retry', async () => {
    const { run, calls } = fixture([approved], { receive: () => Response.json({ status: 'Ok' }) });
    assert.deepEqual(await run(), { sent: 1, retry: 0, rejected: 0, stale: 0 });
    assert.deepEqual(calls.map(row => row.body.p_action ?? row.body.event), ['claim', approved.event, 'sent', 'claim']);
    assert.equal(calls[2].body.p_lease, approved.lease);
    assert.equal(calls[2].body.p_uuid, approved.uuid);
});

test('unconfirmed capture never marks a row sent and a stale lease never counts as success', async () => {
    for (const receive of [() => new Response(null), () => new Response('private error'),
        () => Response.json({ status: 'ok' }), () => Response.json({ status: 'Ok' }, { status: 503 }),
        () => Response.json({ status: 0 }), () => new Response('1', { status: 429 }),
        () => new Response('1', { status: 503 })]) {
        const { run, calls } = fixture([approved], { receive });
        assert.equal((await run()).retry, 1);
        assert.equal(calls[2].body.p_action, 'retry');
        assert.equal(calls.length, 3);
    }
    assert.deepEqual(await fixture([approved], { ack: false }).run(), { sent: 0, retry: 0, rejected: 0, stale: 1 });
    await assert.rejects(fixture([approved], { ack: 'false' }).run(), /Invalid analytics queue response/);
});

test('mock, malformed, non-production and sensitive results are quarantined and do not block the next real event', async () => {
    const p = approved.properties;
    const blocked = [{ production: false }, { production: 'true' }, { event: 'landing_viewed' },
        { distinct_id: '01012345678' }, { properties: { ...p, provider: 'mock' } }, { properties: { ...p, provider: undefined } },
        { properties: { ...p, phone: '01012345678' } }, { properties: { ...p, $set: { name: 'private' } } },
        { properties: { ...p, order_key: 'private' } }, { properties: { ...p, duration: 123456 } },
        { event: 'sms_queued', properties: { message_kind: 'otp' } }];
    const sms = { ...approved, uuid: randomUUID(), event: 'sms_queued',
        properties: { message_key: randomUUID(), message_kind: 'reminder72', order_key: randomUUID() } };
    const { calls, run } = fixture([...blocked.map(change => ({ ...approved, ...change, uuid: randomUUID() })), sms]);
    assert.deepEqual(await run(), { sent: 1, rejected: blocked.length, retry: 0, stale: 0 });
    assert.deepEqual(calls.filter(row => row.url === capture).map(row => row.body.event), ['sms_queued']);
    assert.equal(calls.filter(row => row.body.p_action === 'rejected').length, blocked.length);
    assert.doesNotMatch(JSON.stringify(calls), /private|01012345678|"duration":123456/);
});

test('invalid configuration, rejected queue credentials and missing leases cannot reach capture', async () => {
    const calls = [];
    const deny = async url => { calls.push(String(url)); return new Response('private', { status: 403 }); };
    for (const overrides of [{ POSTCARD_POSTHOG_KEY: 'phx_private' }, { VERCEL_ENV: 'preview' },
        { POSTCARD_ANALYTICS_ENV: 'test' }, { POSTCARD_ANALYTICS_ENABLED: '0' }, { POSTCARD_POSTHOG_REGION: 'other' }]) {
        assert.deepEqual(await runAnalytics({ ...env, ...overrides }, deny), { enabled: false });
    }
    const jwt = role => 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.signature';
    for (const overrides of [{ POSTCARD_SUPABASE_URL: 'https://fixture.supabase.co.evil.invalid' },
        { POSTCARD_ANALYTICS_WORKER_TOKEN: 'bad' }, { POSTCARD_SUPABASE_PUBLISHABLE_KEY: 'sb_secret_private' },
        { POSTCARD_SUPABASE_PUBLISHABLE_KEY: jwt('service_role') }]) {
        await assert.rejects(runAnalytics({ ...env, ...overrides }, deny), /Missing analytics worker configuration/);
    }
    assert.deepEqual(calls, []);
    await assert.rejects(runAnalytics(env, deny), /Analytics queue unavailable/);
    assert.deepEqual(calls, [rpc]);
    const legacy = jwt('anon');
    await runAnalytics({ ...env, POSTCARD_SUPABASE_PUBLISHABLE_KEY: legacy }, async (url, { headers }) => {
        assert.equal(String(url), rpc);
        assert.equal(headers.Authorization, 'Bearer ' + legacy);
        return Response.json(null);
    });
    const bad = fixture([{ ...approved, lease: null }]);
    await assert.rejects(bad.run(), /Invalid analytics queue response/);
    assert.deepEqual(bad.calls.map(row => row.url), [rpc]);
});

test('Mac runner reads only its four named fields from a private dotenv file', async t => {
    const { workerSecrets } = await import('../../scripts/analytics-mac.mjs');
    const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = await mkdtemp(join(tmpdir(),'analytics-settings-'));
    t.after(()=>rm(path,{recursive:true,force:true}));
    const file = join(path,'credentials.env');
    const fields = ['POSTCARD_SUPABASE_URL','POSTCARD_SUPABASE_PUBLISHABLE_KEY','POSTCARD_ANALYTICS_WORKER_TOKEN','POSTCARD_POSTHOG_KEY'];
    const contents = fields.map(key=>key+'="'+env[key]+'"').join('\n')+'\nPAYAPP_REQUESTKEY=ignore\nPOSTCARD_ANALYTICS_ENABLED=1\n';
    await writeFile(file,contents,{mode:0o600});
    assert.deepEqual(await workerSecrets(path),Object.fromEntries(fields.map(k=>[k,env[k]])));
    await writeFile(file,contents+'POSTCARD_POSTHOG_KEY=phc_diff\n');
    await assert.rejects(workerSecrets(path),/Duplicate/);
    await chmod(file,0o644);
    await assert.rejects(workerSecrets(path),/permissions/);
});

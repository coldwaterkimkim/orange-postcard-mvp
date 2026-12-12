import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { analyticsHandler } from '../../api/analytics.mjs';
import { addressAnalytics, checkoutAnalytics, screenEvent } from '../analytics.mjs';

const headers = { host: 'orangepostcard.vercel.app', origin: 'https://orangepostcard.vercel.app', 'content-type': 'application/json',
    cookie: 'postcard_lookup=do-not-forward', 'x-vercel-forwarded-for': '192.0.2.5' };
const env = { POSTCARD_ANALYTICS_ENABLED: '1', POSTCARD_ANALYTICS_ENV: 'production',
    VERCEL_ENV: 'production', POSTCARD_POSTHOG_KEY: 'phc_fixture', POSTCARD_PAYMENT_PROVIDER: 'payapp' };
const body = { event: 'landing_viewed', properties: { page: '/', environment: 'production', traffic_type: 'customer', occurred_at: new Date().toISOString(), message: '개인 편지', code: '012345', phone: '01000000000' },
    distinct_id: randomUUID(), uuid: randomUUID() };
async function post(overrides = {}, request = {}) {
    const sent = [];
    const handle = overrides.handle ?? analyticsHandler({ env, send: async (url, options) => {
        sent.push({ url, ...options });
        return Response.json({ status: 1 });
    }, ...overrides });
    const res = { status(n) { this.code = n; return this; }, json(value) { this.body = value; }, setHeader() {} };
    await handle({ headers, method: 'POST', body, ...request }, res);
    return { ...res, sent };
}

test('public capture accepts only allowed screen names, validated IDs and sanitized properties', async () => {
    const { code, sent } = await post();
    assert.equal(code, 202);
    assert.equal(sent.length, 1);
    const capture = JSON.parse(sent[0].body);
    assert.equal(sent[0].url, 'https://us.i.posthog.com/i/v0/e/');
    assert.equal(sent[0].method, 'POST');
    assert.deepEqual(sent[0].headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(Object.keys(capture).sort(), ['api_key', 'distinct_id', 'event', 'properties', 'timestamp', 'uuid']);
    assert.equal(capture.api_key, env.POSTCARD_POSTHOG_KEY);
    assert.equal(capture.event, body.event);
    assert.equal(capture.timestamp, body.properties.occurred_at);
    assert.equal(capture.uuid, body.uuid);
    assert.equal(capture.distinct_id, body.distinct_id);
    assert.equal(capture.properties.event_id, body.uuid);
    assert.equal(capture.properties.$geoip_disable, true);
    assert.equal(capture.properties.$process_person_profile, false);
    assert.equal(capture.properties.event_source, 'browser');
    assert.equal(capture.properties.page, '/');
    assert.equal(sent[0].redirect, 'error');
    assert.doesNotMatch(sent[0].body, /개인 편지|"012345"|"01000000000"|192\.0\.2|postcard_lookup|do-not-forward/);
    for (const change of [{ event: 'payment_succeeded' }, { event: 'order_created' }, { event: 'address_registered' },
        { event: 'shipment_registered' }, { event: 'verification_succeeded' }, { event: 'inquiry_answered' },
        { event: 'sms_delivered' }, { event: '$identify' }, { event: 'unknown' }, { properties: {} },
        { uuid: 'invalid' }, { distinct_id: '01000000000' }, { timestamp: new Date() }]) {
        const response = await post({}, { body: { ...body, ...change } });
        assert.equal(response.code, 400);
        assert.equal(response.sent.length, 0);
    }
    await assert.rejects(screenEvent(body, () => ({ $set: {} })), { status: 400 });
});

test('origin, traffic and independent kill switches gate screen egress, with opaque upstream errors', async () => {
    for (const change of [{ POSTCARD_ANALYTICS_ENABLED: '' }, { POSTCARD_ANALYTICS_ENV: 'test' }, { VERCEL_ENV: 'preview' },
        { POSTCARD_POSTHOG_KEY: '' }, { POSTCARD_POSTHOG_KEY: 'phx_private' }, { POSTCARD_POSTHOG_KEY: 'phs_secret' },
        { POSTCARD_POSTHOG_REGION: '' }, { POSTCARD_POSTHOG_REGION: 'https://other.invalid' }]) {
        assert.equal((await post({ env: { ...env, ...change } })).sent.length, 0);
    }
    for (const extra of [{ origin: 'https://else.invalid' }, { host: undefined }, { origin: 'null' },
        { 'sec-gpc': '1' }, { 'user-agent': 'KakaoTalk Scrap' }, { host: 'orangepostcard-postcode.vercel.app' },
        { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' }, { 'user-agent': 'Googlebot/2.1' }]) {
        assert.equal((await post({}, { headers: { ...headers, ...extra } })).sent.length, 0);
    }
    for (const traffic_type of ['internal', 'automation', 'admin']) {
        assert.equal((await post({}, { body: { ...body, properties: { page: '/', environment: 'production', traffic_type } } })).sent.length, 0);
    }
    assert.equal((await post({}, { method: 'GET' })).code, 405);
    assert.equal((await post({}, { body: 'x'.repeat(8193) })).code, 413);
    const failed = await post({ send: async () => { throw Error('secret'); } });
    assert.equal(failed.code, 503);
    assert.deepEqual(failed.body, { ok: false });
    assert.equal((await post({ send: async () => Response.json({ status: 0 }) })).code, 503);
    assert.equal((await post({ send: async () => Response.json({ status: 1 }) })).code, 202);
});

test('the relay accepts the PostHog JSON Ok receipt only in its confirmed form', async () => {
    const receipt = { status: 'Ok' };
    assert.equal((await post({ send: async () => Response.json(receipt) })).code, 202);
    for (const value of ['Ok', { status: 'OK' }, { status: 'ok' }, { status: 'Ok ' },
        { status: true }, { status: '1' }, { ...receipt, error: 'failed' }]) {
        assert.equal((await post({ send: async () => Response.json(value) })).code, 503);
    }
    assert.equal((await post({ send: async () => Response.json(receipt, { status: 202 }) })).code, 503);
    assert.equal((await post({ send: async () => new Response(JSON.stringify(receipt)) })).code, 503);
});

test('optional checkout and address context cannot inject server actor, order key, free text or tokens', () => {
    const ids = { journey_id: randomUUID(), visit_id: randomUUID(), distinct_id: randomUUID() };
    assert.deepEqual(checkoutAnalytics(ids), ids);
    assert.equal(checkoutAnalytics(undefined), undefined);
    for (const invalid of [null, [], {}, { ...ids, order_key: randomUUID() }, { ...ids, distinct_id: 'a'.repeat(64) }]) {
        assert.throws(() => checkoutAnalytics(invalid), { status: 400 });
    }
    for (const invalid of [{ actor: 'recipient' }, { share_key: 'a'.repeat(64) }, { method: '개인 정보' }]) {
        assert.throws(() => addressAnalytics(invalid), { status: 400 });
    }
});

test('live schema drops private properties, admin pages, mock checkouts and forged server markers', async () => {
    const properties = { ...body.properties, page: '/pay/', provider: 'payapp', order_key: randomUUID(),
        attempt_id: randomUUID(), event_source: 'server', $set: { phone: 'private' }, $current_url: 'https://private.invalid',
        payment_url: 'https://private.invalid', address: 'private', raw_error: 'private', token: 'private' };
    const payment = { ...body, event: 'payment_window_viewed', properties };
    const eu = { ...env, POSTCARD_POSTHOG_REGION: 'eu' };
    const { sent } = await post({ env: eu }, { body: payment });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://eu.i.posthog.com/i/v0/e/');
    const outgoing = JSON.parse(sent[0].body);
    assert.equal(outgoing.properties.event_source, 'browser');
    assert.equal(outgoing.properties.provider, 'payapp');
    assert.equal(outgoing.properties.order_key, properties.order_key);
    assert.doesNotMatch(sent[0].body, /private|\$set|\$current_url|payment_url|개인 편지|"01000000000"|"012345"/);
    for (const change of [{ page: '/admin/' }, { page: '/inbox/' }, { environment: 'test' },
        { provider: 'mock' }, { provider: 'unknown' }, { provider: undefined }]) {
        const blocked = await post({}, { body: { ...payment, properties: { ...properties, ...change } } });
        assert.equal(blocked.sent.length, 0);
    }
    for (const setting of ['mock', undefined]) {
        const mock = { ...env, POSTCARD_PAYMENT_PROVIDER: setting };
        assert.equal((await post({ env: mock })).sent.length, 0);
        assert.equal((await post({ env: mock }, { body: payment })).sent.length, 0);
        const click = { ...body, event: 'payment_clicked', properties: { ...body.properties, page: '/write/', amount: 3900 } };
        assert.equal((await post({ env: mock }, { body: click })).sent.length, 0);
    }
});

test('a shared relay coalesces the same event and retries only when the caller repeats an unconfirmed request', async () => {
    const payloads = [];
    const handle = analyticsHandler({ env, send: async (_, options) => {
        payloads.push(options.body);
        return payloads.length === 1 ? new Response(null) : Response.json(1);
    } });
    assert.equal((await post({ handle })).code, 503);
    const responses = await Promise.all([post({ handle }), post({ handle })]);
    assert.deepEqual(responses.map(result => result.code), [202, 202]);
    await post({ handle });
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0], payloads[1]);
    await post({ handle }, { body: { ...body, uuid: randomUUID() } });
    assert.equal(payloads.length, 3);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { analyticsHandler } from '../../api/analytics.mjs';
import { addressAnalytics, checkoutAnalytics, screenEvent } from '../analytics.mjs';

const headers = { origin: 'https://orangepostcard.vercel.app', 'content-type': 'application/json',
    cookie: 'postcard_lookup=do-not-forward', 'x-vercel-forwarded-for': '192.0.2.5' };
const env = { POSTCARD_ANALYTICS_ENABLED: '1', POSTCARD_ANALYTICS_ENV: 'production',
    VERCEL_ENV: 'production', POSTCARD_POSTHOG_KEY: 'fixture' };
const body = { event: 'landing_viewed', properties: { page: '/', environment: 'production', traffic_type: 'customer', message: '개인 편지', code: '012345', phone: '01000000000' },
    distinct_id: randomUUID(), uuid: randomUUID() };
const sanitize = (event, props) => props.page === '/' ? { page: '/' } : null;
async function post(overrides = {}, request = {}) {
    const sent = [];
    const handle = analyticsHandler({ env, sanitize, send: async (url, options) => {
        sent.push({ url, ...options });
        return new Response(null, { status: 200 });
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
    assert.equal(capture.uuid, body.uuid);
    assert.equal(capture.properties.distinct_id, body.distinct_id);
    assert.equal(capture.properties.event_source, 'browser');
    assert.equal(capture.properties.page, '/');
    assert.equal(sent[0].redirect, 'error');
    assert.doesNotMatch(JSON.stringify(sent), /개인 편지|012345|01000000000|192\.0\.2|postcard_lookup|do-not-forward/);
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
        { POSTCARD_POSTHOG_KEY: '' }, { POSTCARD_POSTHOG_REGION: 'https://other.invalid' }]) {
        assert.equal((await post({ env: { ...env, ...change } })).sent.length, 0);
    }
    for (const extra of [{ origin: 'https://else.invalid' }, { host: 'orangepostcard-postcode.vercel.app' },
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

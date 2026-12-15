import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { sanitizeEvent } from '../mock/analytics-schema.mjs';

test('screen allowlist excludes every server result, free text, unapproved URL values and fake IDs', () => {
    for (const name of [
        'order_created', 'payment_succeeded', 'payment_failed', 'payment_cancelled', 'address_registered',
        'verification_succeeded', 'verification_failed', 'inquiry_submitted', 'reply_notification_enabled',
        'inquiry_answered', 'reply_sms_delivered', 'sms_queued', 'sms_failed', 'sms_delivered',
        'production_ready', 'production_completed', 'shipment_registered', 'order_held',
        'address_correction_requested', 'shipment_returned', 'shipment_resent', 'shipment_delivered', 'shipment_exception', '$pageview', '$snapshot',
        '$autocapture', '__proto__', 'constructor', 'toString', ['landing_viewed'],
    ]) assert.equal(sanitizeEvent(name, {}), null);
    const bad = { message: 'body', name: 'name', phone: '01012345678', senderName: 'sender', token: '1'.repeat(64),
        address: 'post', otp: '123456', page: '/complete/#private', error: 'private', '$set': {}, '$current_url': 'https://private',
        order_key: 'f'.repeat(64), visit_id: '01012345678', journey_id: '123456',
        utm_campaign: 'customer-name', utm_id: '01012345678', utm_content: 'test-123456', utm_source: 'http://private',
        utm_term: '010-1234-1234', ad_id: '01012345678', adset_id: '123456', placement: { private: true } };
    assert.deepEqual(sanitizeEvent('landing_viewed', bad), {});
    assert.deepEqual(sanitizeEvent('payment_clicked', { ...bad, amount: 3900 }), { amount: 3900 });
    assert.deepEqual(sanitizeEvent('writing_completed', { ...bad, length_bucket: '31-60', active_seconds: 3.1 }), { length_bucket: '31-60' });
    assert.equal(sanitizeEvent('test_home_frame', { environment: 'production', page: '/', traffic_type: 'internal' }), null);
    assert.equal(sanitizeEvent('test_home_click', { environment: 'test', page: '/write/', traffic_type: 'internal' }), null);
    assert.equal(sanitizeEvent('external_browser_arrived', {}), null);
    const order_key = 'aeb90988-63de-40b5-873f-a443a40a5811';
    const tracking = { ...bad, trackingNumber: '1234567890123', tracking_url: 'https://private', stage: 'shipped' };
    assert.deepEqual(sanitizeEvent('delivery_tracking_clicked', { ...tracking, order_key }), { order_key });
    for (const key of [undefined, tracking.trackingNumber, bad.token, 'a'.repeat(32)]) {
        assert.equal(sanitizeEvent('delivery_tracking_clicked', { ...tracking, order_key: key }), null);
    }
    assert.deepEqual(sanitizeEvent('sms_link_opened', { message_kind: tracking.trackingNumber }), {});
});

test('same-origin JSON only, no referrer or cookies, no SDK on any application page', async () => {
    const js = (await build({ stdin: { contents: `
        import { trackEntry } from './mock/analytics.mjs';
        trackEntry();
    `, resolveDir: process.cwd() }, bundle: true, write: false })).outputFiles[0].text;
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext();
        const url = 'http://127.0.0.1:8933';
        await context.addCookies([{ name: 'lookup', value: 'private', url }]);
        const page = await context.newPage();
        const payloads = [];
        const errors = [];
        let env = '';
        page.on('pageerror', error => errors.push(error.message));
        await context.route('**/*', async route => {
            const req = route.request();
            if (req.url() === url + '/api/analytics') {
                payloads.push({ data: req.postDataJSON(), headers: await req.allHeaders(), method: req.method() });
                return route.fulfill({ status: 503 });
            }
            if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<meta name="postcard-analytics" content="' + env + '"><button>private</button><script>' + js + '</script>' });
            await route.abort();
        });
        const run = () => page.evaluate(() => window.posthog);
        for (const [setting, path] of [['', '/'], ['production', '/'], ['test', '/admin/'], ['test', '/inbox/'], ['test', '/complete/#private']]) {
            env = setting;
            await page.goto(url + path);
            assert.equal(await run(), undefined);
            await page.locator('button').click();
        }
        await page.goto(url + '/?utm_source=instagram&utm_campaign=winter-2026&ad_id=120012345678912345&order=private');
        await page.locator('button').click();
        await page.goto(url + '/write/#private');
        assert.equal(await run(), undefined);
        await page.locator('button').click();
        assert.deepEqual(errors, []);
        const events = payloads.map(record => record.data.event);
        assert.deepEqual(events, ['landing_viewed']);
        assert.equal(payloads[0].data.properties.ad_id, '120012345678912345');
        assert.equal(payloads[0].data.properties.utm_campaign, 'winter-2026');
        assert.equal(payloads[0].data.properties.utm_source, 'instagram');
        for (const { data, headers, method } of payloads) {
            assert.equal(headers.cookie, undefined);
            assert.equal(headers.referer, undefined);
            assert.equal(headers['content-type'], 'application/json');
            assert.equal(method, 'POST');
            assert.deepEqual(Object.keys(data).sort(), ['distinct_id', 'event', 'properties', 'uuid']);
            assert.doesNotMatch(JSON.stringify(data), /private|https?:|lookup|8933/);
            assert.equal(data.properties.page, '/');
            assert.equal(data.properties.traffic_type, 'automation');
        }
    } finally { await browser.close(); }
});

test('arrival SMS and shipment tracking only emit anonymous labels on the real order screens', async t => {
    const js = (await build({ entryPoints: ['mock/pages.jsx'], bundle: true, write: false,
        define: { 'process.env.NODE_ENV': '"production"', __POSTCARD_INCLUDE_INBOX__: 'false' } })).outputFiles[0].text;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
    const site = 'https://postcard.invalid';
    const locator = 'e'.repeat(64);
    const order = { orderId: 'fd097ca2-0284-45b7-aa1a-fe9ed590a331', analyticsKey: 'aeb90988-63de-40b5-873f-a443a40a5811',
        status: 'paid', amount: 3900, addressRegistered: true, receiverName: '비밀', trackingNumber: '1234567890123',
        fulfillmentStatus: 'delivered', deliveredAt: '2026-12-14T10:00:00Z', lastTrackedAt: '2026-12-14T11:00:00Z' };
    const events = [], errors = [];
    const select = name => events.filter(item => item.event === name).map(item => item.properties);
    await context.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== site) return route.abort();
        if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
            body: '<meta charset="utf-8"><meta name="postcard-analytics" content="test"><div id="root"></div><script src="/pages.js"></script>' });
        if (url.pathname === '/pages.js') return route.fulfill({ contentType: 'text/javascript', body: js });
        if (url.pathname === '/api/lookup/order') return route.fulfill({ json: order });
        if (url.pathname === '/api/analytics') {
            const headers = await req.allHeaders();
            if (headers.referer || headers.authorization || headers.cookie) errors.push('sensitive headers');
            events.push(req.postDataJSON());
            return route.fulfill({ status: 503 });
        }
        return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(site + '/my-postcards/?via=arrival#r=' + locator);
    const link = page.getByRole('link', { name: '우체국 배송조회' });
    await expect(link).toBeVisible();
    await expect.poll(() => select('paid_order_viewed').length).toBe(1);
    assert.equal(select('paid_order_viewed')[0].stage, 'delivered');
    assert.equal(select('paid_order_viewed')[0].source, 'sms');
    assert.deepEqual(select('sms_link_opened').map(item => item.message_kind), ['arrival']);
    assert.equal(select('delivery_tracking_clicked').length, 0);
    // Exercise the React click handler while preventing the postal site navigation.
    await link.evaluate(el => el.addEventListener('click', event => event.preventDefault(), { once: true }));
    await link.click();
    await expect.poll(() => select('delivery_tracking_clicked').length).toBe(1);
    const [click] = select('delivery_tracking_clicked');
    assert.equal(click.order_key, order.analyticsKey);
    assert.equal(select('shipment_delivered').length, 0);
    await page.goto(site + '/my-postcards/?via=arrival');
    await expect(page.locator('#root')).toBeAttached();
    assert.equal(select('sms_link_opened').length, 1);
    assert.deepEqual(errors, []);
    for (const secret of [locator, order.orderId, order.trackingNumber, order.deliveredAt, order.lastTrackedAt, '비밀', 'https:', '#r=']) {
        assert.ok(!JSON.stringify(events).includes(secret));
    }
});

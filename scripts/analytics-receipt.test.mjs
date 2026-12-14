import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { basename } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { analyticsHandler } from '../api/analytics.mjs';
import { PREVIEW_APP_ORIGIN as site } from '../mock/preview-origins.mjs';

const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15';
const safari = iphone + ' Version/18.4 Mobile/15E148 Safari/604.1';
const instagram = iphone + ' Mobile/15E148 Instagram 370.0';
const ad = '/?utm_source=ig&utm_medium=paid_social&utm_campaign=winter-2026&campaign_id=120000000000000001' +
    '&adset_id=120000000000000002&ad_id=120000000000000003&placement=Instagram_Stories' +
    '&utm_content=PrivateCanary&fbclid=PrivateCanary&phone=01012345678#PrivateCanary';
const env = { POSTCARD_ANALYTICS_ENABLED: '1', POSTCARD_ANALYTICS_ENV: 'production',
    POSTCARD_PAYMENT_PROVIDER: 'payapp', VERCEL_ENV: 'production', POSTCARD_POSTHOG_KEY: 'phc_fixture' };

// Use the built HTML and the actual application entries, bundled only in memory.
// Offline contexts plus a catch-all route prevent DNS or live service access.
const bundles = build({ entryPoints: { 'mock-home': 'mock/home.js', 'mock-write': 'mock/write.jsx' },
    outdir: 'build', write: false, bundle: true, minify: true, platform: 'browser', target: 'es2019',
    define: { 'process.env.NODE_ENV': '"production"', 'window.__POSTCARD_SANDBOX__': 'false' } });

async function fixture(t, engine) {
    const scripts = new Map((await bundles).outputFiles.map(file => ['/build/' + basename(file.path), file.text]));
    const assets = new Set(await readdir('dist/assets', { recursive: true }));
    const browser = await engine.launch();
    const received = [], incoming = [], errors = [];
    const handle = analyticsHandler({ env, send: async (url, options) => {
        received.push({ url, headers: options.headers, item: JSON.parse(options.body) });
        return Response.json({ status: 'Ok' });
    } });
    async function submit(req) {
        const res = { setHeader() {}, status(code) { this.code = code; return this; }, json() {} };
        await handle(req, res);
        return res.code;
    }
    async function device(userAgent, gpc = false) {
        const context = await browser.newContext({ userAgent, offline: true, serviceWorkers: 'block',
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        await context.addCookies([{ name: 'private', value: 'PrivateCanary', url: site }]);
        await context.route('**/*', async route => {
            const req = route.request();
            const url = new URL(req.url());
            const path = url.pathname;
            if (url.origin !== site) {
                if (req.resourceType() !== 'stylesheet') errors.push('unexpected third-party ' + req.resourceType());
                return route.fulfill({ contentType: 'text/css', body: '' });
            }
            if (path === '/api/analytics') {
                // Interception is before the browser supplies the HTTP Host header.
                const request = { headers: { host: url.host, ...await req.allHeaders() },
                    method: req.method(), body: req.postDataJSON() };
                const status = await submit(request);
                incoming.push({ request, status });
                return route.fulfill({ status, json: { ok: status === 202 } });
            }
            if (path === '/' || path === '/write/') {
                const html = await readFile('dist-dev' + path + 'index.html', 'utf8');
                const tags = '<meta name="postcard-runtime" content="cloud"><meta name="postcard-payment" content="payapp">' +
                    '<meta name="postcard-analytics" content="production">';
                return route.fulfill({ contentType: 'text/html', body: html
                    .replace(/<meta name="postcard-analytics"[^>]*>/g, '').replace('</head>', tags + '</head>') });
            }
            if (scripts.has(path)) return route.fulfill({ contentType: 'text/javascript', body: scripts.get(path) });
            if (/^\/build\/mock[\w-]*\.css$/.test(path)) return route.fulfill({ path: 'dist-dev' + path });
            if (/^\/(?:build\/tailwind\.css|style\.css|marquee\.css|main\.js|marquee\.js|carousel\.js)$/.test(path)) {
                return route.fulfill({ path: 'dist' + path });
            }
            if (path.startsWith('/assets/')) {
                const file = decodeURIComponent(path.slice('/assets/'.length));
                if (assets.has(file)) return route.fulfill({ path: 'dist/assets/' + file });
            }
            if (req.resourceType() !== 'image' && req.resourceType() !== 'font') errors.push(path);
            return route.abort();
        });
        // Model a normal customer only in the offline fixture. No production flags are changed.
        await context.addInitScript(value => {
            Object.defineProperty(navigator, 'webdriver', { value: false });
            Object.defineProperty(navigator, 'globalPrivacyControl', { value });
        }, gpc);
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        page.on('pageerror', e => errors.push(e.message));
        return page;
    }
    t.after(async () => {
        await browser.close();
        assert.deepEqual(errors, []);
        for (const { request, status } of incoming) {
            assert.equal(status, 202, request.body.event + ' from ' + request.headers.origin);
            assert.equal(request.headers.origin, site);
            assert.equal(request.headers.cookie, undefined);
            assert.equal(request.headers.referer, undefined);
            assert.equal(request.headers.authorization, undefined);
            assert.doesNotMatch(JSON.stringify(request.body), /PrivateCanary|01012345678|https?:|fbclid/);
        }
        assert.equal(new Set(received.map(row => row.item.uuid)).size, received.length);
        for (const { url, headers, item } of received) {
            assert.equal(url, 'https://us.i.posthog.com/i/v0/e/');
            assert.deepEqual(headers, { 'Content-Type': 'application/json' });
            assert.equal(item.properties.event_source, 'browser');
            assert.equal(item.properties.traffic_type, 'customer');
            assert.equal(item.properties.$process_person_profile, false);
            assert.equal(item.properties.$geoip_disable, true);
            assert.doesNotMatch(JSON.stringify(item), /PrivateCanary|01012345678|https?:|fbclid/);
        }
    });
    const events = name => received.filter(row => row.item.event === name).map(row => row.item);
    return { device, events, incoming, submit };
}

for (const engine of [chromium, webkit]) {
    test(engine.name() + ' forwards an ad visit through the real relay and preserves privacy on exit', async t => {
        const { device, events, incoming, submit } = await fixture(t, engine);
        const page = await device(safari);
        // Hold the real entrance animation at zero opacity to model a fast exit.
        await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
            for (const animation of document.querySelector('#hero-btn-wrap')?.getAnimations() ?? []) {
                animation.pause();
                animation.currentTime = 0;
            }
        }));
        await page.goto(site + ad);
        await expect.poll(() => incoming.length).toBeGreaterThan(0);
        assert.equal(incoming[0].status, 202, 'Origin=' + incoming[0].request.headers.origin);
        const [landing] = events('landing_viewed');
        assert.equal(landing.properties.entry_source, 'ad');
        assert.equal(landing.properties.utm_campaign, 'winter-2026');
        assert.equal(landing.properties.campaign_id, '120000000000000001');
        assert.equal(landing.properties.adset_id, '120000000000000002');
        assert.equal(landing.properties.ad_id, '120000000000000003');
        assert.equal(landing.properties.placement, 'instagram_stories');
        assert.equal(await submit(incoming.find(r => r.request.body.event === 'landing_viewed').request), 202);
        assert.equal(events('landing_viewed').length, 1);
        await expect.poll(() => events('section_viewed').length).toBeGreaterThan(0);
        await expect(page.locator('#hero-btn-wrap')).toHaveCSS('opacity', '0');
        const top = () => events('cta_viewed').filter(row => row.properties.position === 'top').length;
        assert.equal(top(), 0, 'transparent button must not count as an impression');
        await page.locator('#hero-btn-wrap').evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
        await expect.poll(top).toBe(1);
        await page.locator('#hero-cta-button').click();
        await expect.poll(() => events('write_page_viewed').length).toBe(1);
        assert.equal(events('write_cta_clicked').length, 1);
        assert.equal(events('write_page_viewed')[0].properties.journey_id, landing.properties.journey_id);
        assert.equal(events('section_engaged').filter(row => row.properties.section === 'hero').length, 1);
        await page.getByRole('button', { name: '터치해서 엽서 작성하기' }).click();
        await page.locator('textarea[name=message]').fill('PrivateCanary 01012345678');
        await expect.poll(() => events('writing_started').length).toBe(1);
        await page.locator('textarea[name=message]').fill('PrivateCanary 2');
        const privatePage = await device(safari, true);
        await privatePage.goto(site + ad);
        assert.equal(events('landing_viewed').length, 1);
        assert.equal(events('writing_started').length, 1);
    });
}

test('Instagram menu handoff to Safari counts one ad landing and one writer arrival', async t => {
    const { device, events } = await fixture(t, chromium);
    const app = await device(instagram);
    await app.goto(site + ad);
    await app.locator('#hero-cta-button').click();
    await expect.poll(() => events('inapp_prompt_viewed').length).toBe(1);
    const browser = await device(safari);
    await browser.goto(app.url());
    await expect.poll(() => events('external_browser_arrived').length).toBe(1);
    await expect.poll(() => events('write_page_viewed').length).toBe(1);
    const [arrival] = events('external_browser_arrived');
    assert.equal(arrival.properties.handoff_id, events('inapp_prompt_viewed')[0].properties.handoff_id);
    assert.equal(events('landing_viewed').length, 1);
    assert.equal(events('write_page_viewed')[0].properties.entry, 'handoff');
    await browser.reload();
    await expect.poll(() => events('write_page_viewed').length).toBe(2);
    assert.equal(events('external_browser_arrived').length, 1);
});

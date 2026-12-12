import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';

const origin = 'http://127.0.0.1:8934';
const home = `<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'">
<title>가상 홈</title></head><body data-synthetic="true">
<div class="ph-no-capture" data-private><label><input type="checkbox" id="synthetic">가상 데이터만 사용합니다</label>
<button id="start">로컬 자동 수집과 녹화 시작</button><button id="stop" disabled>중지</button></div>
<main><h1>CanaryHeading</h1><button id="cta">CanaryClick</button>
<div data-private>CanaryBlocked</div><input id="sample" value="CanaryInitial"></main>
<script src="/home.js"></script></body></html>`;

test('real PostHog SDK records masked synthetic home only after opt-in, then stops all sends', async () => {
    const sdk = await readFile(new URL('node_modules/posthog-js/dist/array.full.no-external.js', import.meta.url));
    const config = await readFile(new URL('home.js', import.meta.url));
    // Also exercise the actual customer landing UI. No checkout or external host
    // is reachable, even when running against a build with analytics turned on.
    const landing = (await readFile(new URL('../../dist-dev/index.html', import.meta.url), 'utf8'))
        .replace(/<link[^>]+href="https:[^>]*>/gi, '')
        .replace(/<meta name="postcard-analytics"[^>]*>/gi, '')
        .replace(/<body /, '<body data-synthetic="true" ')
        .replace('</body>', home.slice(home.indexOf('<div class="ph-'), home.indexOf('<main>')) +
            '<script src="/home.js"></script></body>');
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext({ serviceWorkers: 'block' });
        const page = await context.newPage();
        let realLanding = false;
        await page.setViewportSize({ width: 375, height: 812 });
        await context.addInitScript(() => { window.__POSTCARD_MOCK__ = true; });
        const traffic = [], unexpected = [], errors = [];
        page.on('pageerror', error => errors.push(error.message));
        // No request continues to any network, even to a real localhost process.
        await context.route('**/*', async route => {
            const req = route.request();
            const url = new URL(req.url());
            if (url.origin === origin) {
                if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: realLanding && url.pathname === '/' ? landing : home });
                if (url.pathname === '/home.js') return route.fulfill({ contentType: 'text/javascript', body: config });
                if (url.pathname === '/sdk.js') return route.fulfill({ contentType: 'text/javascript', body: sdk });
                if (realLanding && (url.pathname === '/assets/Rectangle%202.svg' || /^\/(?:build\/mock-home\.(?:js|css)|build\/tailwind\.css|(?:main|carousel|marquee)\.js|(?:style|marquee)\.css|assets\/[a-z0-9_-]+\.(?:png|webp|jpeg|jpg))$/i.test(url.pathname))) {
                    const folder = url.pathname.includes('/mock-home.') ? 'dist-dev' : 'dist';
                    const asset = new URL('../../' + folder + url.pathname, import.meta.url);
                    return route.fulfill({ path: fileURLToPath(asset) });
                }
                if (req.method() === 'POST') {
                    traffic.push({ path: url.pathname, body: req.postData() });
                    return route.fulfill({ json: { status: 1 } });
                }
            }
            unexpected.push(url.pathname);
            return route.abort();
        });
        const start = async () => {
            await page.check('#synthetic');
            await page.click('#start');
        };
        for (const path of ['/write/', '/admin/', '/complete/', '/?secret=CanaryUrl', '/#CanaryUrl']) {
            await page.goto(origin + path);
            await start();
            assert.equal(await page.evaluate(() => !!window.posthog), false);
        }
        await page.goto(origin);
        await page.click('#start');
        await page.click('#cta');
        assert.equal(await page.evaluate(() => !!window.posthog), false);
        assert.equal(traffic.length, 0);
        await start();
        await expect(page.locator('#stop')).toBeEnabled();
        await page.waitForFunction(() => window.posthog.sessionRecordingStarted(), null, { timeout: 5000 });
        await page.fill('#sample', 'CanaryTyped');
        await page.click('#cta');
        await expect.poll(() => traffic.some(t => t.body.includes('$snapshot')), { timeout: 12000 }).toBe(true);
        const events = traffic.flatMap(t => JSON.parse(t.body));
        assert.ok(events.some(e => e.event === '$autocapture' && e.properties.$event_type === 'click'));
        const frames = events.filter(e => e.event === '$snapshot').flatMap(e => e.properties.$snapshot_data);
        assert.ok(frames.some(e => e.type === 2 && e.data.node), 'inspect an uncompressed full snapshot');
        assert.ok(frames.some(e => e.type === 3 && e.data.source === 5 && /^\*+$/.test(e.data.text)), 'inspect a masked input change');
        assert.deepEqual(JSON.stringify(traffic).match(/.{0,12}(?:Canary|https?:|127\.0\.0\.1|\$current_url).{0,20}/gi), null);
        await page.click('#stop');
        assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
        const sent = traffic.length;
        await page.click('#cta');
        await page.fill('#sample', 'CanaryAfter');
        await page.waitForTimeout(3400);
        await page.goto(origin + '/write/');
        assert.equal(traffic.length, sent);
        // Simulate a separate, opted-in test visitor. The previous fixture's
        // SDK opt-out persists in this isolated Playwright context.
        assert.ok(await page.evaluate(() => !window.posthog));
        await context.clearCookies();
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        realLanding = true;
        await page.goto(origin);
        await page.locator('#synthetic').press('Space');
        await page.locator('#start').press('Enter');
        await expect(page.locator('#stop')).toBeEnabled();
        await page.waitForFunction(() => window.posthog?.sessionRecordingStarted(), null, { timeout: 5000 });
        await page.locator('#home-menu-toggle').click();
        await expect(page.locator('#home-menu-panel')).toBeVisible();
        await page.locator('#home-menu-close').click();
        await expect.poll(() => traffic.slice(sent).some(t => t.body.includes('$snapshot')), { timeout: 12000 }).toBe(true);
        const real = traffic.slice(sent).flatMap(t => JSON.parse(t.body));
        assert.ok(real.some(e => e.event === '$autocapture'));
        assert.ok(real.some(e => e.event === '$snapshot' && JSON.stringify(e).includes('home-menu-panel')));
        assert.deepEqual(JSON.stringify(real).match(/.{0,12}(?:Canary|https?:|127\.0\.0\.1|\$current_url|지금 떠오른).{0,20}/gi), null);
        await page.locator('#stop').press('Enter');
        assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
        const last = traffic.length;
        await page.locator('#hero-cta-button').click();
        await page.waitForURL(origin + '/write/');
        assert.equal(traffic.length, last);
        assert.deepEqual(unexpected, []);
        assert.deepEqual(errors, []);
    } finally { await browser.close(); }
});

// node scripts/measure-home.mjs [baseline=3b7ef2e] [candidate=HEAD]
// Committed sources only. Uses the checkout's installed dependencies without changing either build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(join(root, '.home-compare-'));
const viewport = { width: 375, height: 812 };
const rounds = 7;
const servers = [];
let browser;

async function prepare(ref, folder) {
    const cwd = join(temp, folder);
    const sha = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { cwd: root, encoding: 'utf8' }).trim();
    await mkdir(cwd);
    const archive = execFileSync('git', ['archive', '--format=tar', sha], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-'], { cwd, input: archive });
    const env = { PATH: join(root, 'node_modules/.bin') + ':' + process.env.PATH, HOME: temp,
        npm_config_offline: 'true', npm_config_update_notifier: 'false', BROWSERSLIST_IGNORE_OLD_DATA: 'true' };
    for (const task of ['build', 'build:dev']) execFileSync('npm', ['run', task], { cwd, env });

    // Serve only the local UI overlay, without the PIN, database, or any live API handlers.
    const { servePublic } = await import(pathToFileURL(join(cwd, 'server/static.mjs')));
    const roots = ['dist-dev', 'dist'].map(dir => join(cwd, dir));
    const server = createServer(async (req, res) => {
        const path = decodeURIComponent(new URL(req.url, origin).pathname);
        if (path.startsWith('/api/')) return res.writeHead(204).end();
        try { await servePublic(req, res, path, { shareOrigin: origin, postcodeOrigin: origin }, roots); }
        catch { res.writeHead(404).end(); }
    });
    servers.push(server);
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    return { sha, origin, samples: [] };
}

async function visit({ origin }) {
    const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: 'block' });
    try {
        let blocked = 0;
        await context.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            blocked++;
            return route.abort('blockedbyclient');
        });
        await context.routeWebSocket('**/*', socket => socket.close());
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('requestfailed', req => { if (new URL(req.url()).origin === origin) errors.push(req.failure()?.errorText); });
        page.on('response', res => { if (!res.ok() && new URL(res.url()).origin === origin) errors.push(res.status()); });
        await page.goto(origin + '/?utm_source=instagram&utm_medium=paid_social&utm_campaign=local_test');
        await page.waitForFunction(() => performance.now() >= 1000 && performance.getEntriesByName('first-contentful-paint').length
            && document.querySelector('#hero-bg-photo')?.naturalWidth, null, { timeout: 10000 });
        await page.waitForLoadState('networkidle', { timeout: 10000 });
        assert.deepEqual(errors, []);
        const metrics = await page.evaluate(() => {
            const [nav] = performance.getEntriesByType('navigation');
            // Count the document and same-origin resources started during the first second. Exclude response headers.
            const entries = [nav, ...performance.getEntriesByType('resource').filter(entry =>
                entry.startTime < 1000 && new URL(entry.name).origin === location.origin)];
            const bytes = items => items.reduce((sum, entry) => sum + entry.encodedBodySize, 0);
            return {
                dclMs: Number(nav.domContentLoadedEventEnd.toFixed(1)),
                firstPaintMs: performance.getEntriesByName('first-paint')[0].startTime,
                fcpMs: performance.getEntriesByName('first-contentful-paint')[0].startTime,
                requests: entries.length, bodyBytes: bytes(entries),
                scriptBytes: bytes(entries.filter(e => e.initiatorType === 'script')),
                imageBytes: bytes(entries.filter(e => e.initiatorType === 'img')),
                stubbedApi: entries.filter(e => new URL(e.name).pathname.startsWith('/api/')).length,
            };
        });
        return { ...metrics, blocked };
    } finally { await context.close(); }
}

// Identical 120s clock, zero network latency, simulated shipment at 61s. The
// before/after checkouts use their own supported way of opening the paid tab.
async function observeOrder({ origin }, legacy) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    try {
        await context.route('**/*', route => new URL(route.request().url()).origin === origin
            ? route.continue() : route.abort());
        const page = await context.newPage();
        const start = Date.UTC(2026, 0, 2);
        await page.clock.install({ time: start - 60000 });
        await page.clock.pauseAt(start);
        const token = 'e'.repeat(64);
        await page.addInitScript(({ start, token }) => {
            sessionStorage.setItem('postcard.mock.order-access', token);
            window.reads = [];
            const original = window.fetch;
            window.fetch = async (url, init) => {
                if (url !== '/api/order') return original(url, init);
                const ms = Date.now() - start;
                window.reads.push(ms);
                return Response.json({
                    orderId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', status: 'paid', amount: 3900,
                    senderName: '테스트', receiverName: '테스트', addressRegistered: true,
                    fulfillmentStatus: ms < 61000 ? 'ready_to_ship' : 'shipped',
                });
            };
        }, { start, token });
        await page.goto(origin + '/complete/' + (legacy ? '#' + token : ''));
        await page.locator('.paid-order').waitFor({ state: 'attached', timeout: 5000 });
        let shown;
        for (let seconds = 1; seconds <= 120; seconds++) {
            await page.clock.runFor(1000);
            if (!shown && seconds >= 61 && (await page.locator('h1').innerText()).includes('발송했어요')) shown = seconds;
        }
        const times = await page.evaluate(() => window.reads);
        assert.ok(shown && times[0] === 0);
        return { requests60s: times.filter(ms => ms > 0 && ms <= 60000).length,
            secondsToShipmentDisplay: shown - 61, laterRequests: times.filter(ms => ms > shown * 1000).length };
    } finally { await context.close(); }
}

try {
    const baseline = await prepare(process.argv[2] || '3b7ef2e', 'baseline');
    const candidate = await prepare(process.argv[3] || 'HEAD', 'candidate');
    browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const before = await observeOrder(baseline, true);
    const after = await observeOrder(candidate, false);
    console.table({ before, after });
    assert.equal(after.laterRequests, 0);
    assert.ok(after.requests60s < before.requests60s && after.secondsToShipmentDisplay <= 10);
    for (let round = 0; round <= rounds; round++) {
        for (const build of round % 2 ? [candidate, baseline] : [baseline, candidate]) {
            const sample = await visit(build);
            if (round) build.samples.push(sample); // Warm up each server once, always use a fresh browser context.
        }
    }
    const summary = (build, key) => {
        const values = build.samples.map(row => row[key]).sort((a, b) => a - b);
        return { median: values[Math.floor(values.length / 2)], min: values[0], max: values.at(-1) };
    };
    console.log({ chromium: browser.version(), viewport, rounds, baseline: baseline.sha, candidate: candidate.sha });
    console.table(Object.fromEntries(Object.keys(baseline.samples[0]).map(key => {
        const a = summary(baseline, key), b = summary(candidate, key);
        const format = x => `${x.median} [${x.min}–${x.max}]`;
        return [key, { 'baseline median [range]': format(a), 'candidate median [range]': format(b),
            delta: Number((b.median - a.median).toFixed(1)) }];
    })));
} finally {
    await browser?.close();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await rm(temp, { recursive: true, force: true });
}

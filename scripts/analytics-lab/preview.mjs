import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

export const origin = 'http://127.0.0.1:8934';
const controls = `<aside class="ph-no-capture" data-private aria-label="로컬 분석 실험">
<style>
[data-private][aria-label="로컬 분석 실험"] {
  position: fixed; z-index: 9999; bottom: 12px; right: 12px; width: min(338px, 100% - 24px);
  padding: 14px; box-sizing: border-box; background: #fff; color: #302721; text-align: left;
  font: 14px/1.6 system-ui, sans-serif; border: 1px solid #cebaa7; border-radius: 14px;
  box-shadow: 0 6px 22px #29160522;
}
aside[data-private] label { display: block; cursor: pointer; margin: 8px 0; }
aside[data-private] button { border-radius: 7px; background: #923900; padding: 6px 12px; color: white; }
aside[data-private] button:disabled { background: #eeeae6; color: #716960; }
</style>
<strong>PostHog 로컬 실험 · <span id="lab-status" role="status">꺼짐</span></strong>
<div>클릭 <output id="clicks">0</output>건 · 스냅샷 <output id="snapshots">0</output>건</div>
<label><input type="checkbox" id="synthetic"> 가상 데이터만 사용합니다</label>
<button id="start" disabled>자동 수집과 녹화 시작</button> <button id="stop" disabled>중지</button>
</aside><script src="/home.js"></script>`;
const blocked = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>실험 중지</title>
<p>홈을 벗어나 수집과 녹화를 중지했습니다. 이 화면은 실험에서 열 수 없습니다.</p>
<a href="/">가상 홈으로 돌아가기</a></html>`;
const headers = {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'none'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
};
const homeAsset = /^\/(?:build\/mock-home\.(?:js|css)|build\/tailwind\.css|(?:main|carousel|marquee)\.js|(?:style|marquee)\.css|assets\/(?:Rectangle%202\.svg|[a-z0-9_-]+\.(?:png|webp|jpeg|jpg)))$/i;

export async function openPreview({ headless = true, fixture, onPayload, onBlocked } = {}) {
    const sdk = await readFile(new URL(import.meta.resolve('posthog-js/dist/array.full.no-external.js')));
    const config = await readFile(new URL('home.js', import.meta.url));
    // The canary test deliberately serves the same controls at forbidden URLs
    // to exercise the guard in home.js independently of the routing guard.
    const html = fixture ?? await readFile(new URL('../../dist-dev/index.html', import.meta.url), 'utf8');
    const home = html.replace(/<link[^>]+href="https:[^>]*>/gi, '')
        .replace(/<meta name="postcard-analytics"[^>]*>/gi, '')
        .replace(/<body\b/, '<body data-synthetic="true"')
        .replace('</body>', controls + '</body>');
    const browser = await chromium.launch({ headless });
    try {
        const context = await browser.newContext({
            serviceWorkers: 'block', offline: true, viewport: { width: 390, height: 812 },
        });
        await context.routeWebSocket('**/*', socket => socket.close());
        await context.addInitScript(() => { window.__POSTCARD_MOCK__ = true; });
        const page = await context.newPage();
        context.on('page', popup => popup.close());
        // Fulfill only in memory. Never fall back to a server, even on loopback.
        await context.route('**/*', async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin === origin && request.method() === 'GET') {
                if (request.isNavigationRequest()) {
                    const cleanHome = url.pathname === '/' && !url.search && !url.hash;
                    const body = fixture || cleanHome ? home : blocked;
                    return route.fulfill({ contentType: 'text/html', headers, body });
                }
                if (page.url() !== origin + '/' && !fixture) return route.abort();
                if (url.pathname === '/home.js') return route.fulfill({ contentType: 'text/javascript', body: config });
                if (url.pathname === '/sdk.js') return route.fulfill({ contentType: 'text/javascript', body: sdk });
                if (!fixture && homeAsset.test(url.pathname)) {
                    const folder = url.pathname.includes('/mock-home.') ? 'dist-dev' : 'dist';
                    const asset = new URL('../../' + folder + url.pathname, import.meta.url);
                    return route.fulfill({ path: fileURLToPath(asset) });
                }
            }
            if (url.origin === origin && request.method() === 'POST' &&
                ['/e/', '/s/'].includes(url.pathname) && page.url() === origin + '/') {
                const body = request.postData();
                const events = [JSON.parse(body)].flat();
                const clicks = events.filter(event => event.event === '$autocapture').length;
                const snapshots = events.filter(event => event.event === '$snapshot').length;
                onPayload?.({ path: url.pathname, body });
                await route.fulfill({ json: { status: 1 } });
                // Only the two totals reach the panel. Navigation may have already removed it.
                await page.evaluate(({ clicks, snapshots }) => {
                    for (const [id, delta] of Object.entries({ clicks, snapshots })) {
                        const count = document.getElementById(id);
                        if (count && delta) count.value = Number(count.value) + delta;
                    }
                }, { clicks, snapshots }).catch(() => {});
                return;
            }
            onBlocked?.(url.pathname);
            return route.abort();
        });
        await page.goto(origin);
        return { browser, page };
    } catch (error) {
        await browser.close();
        throw error;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { browser, page } = await openPreview({ headless: false });
    console.log('가상 데이터 사용을 확인하고 시작하세요. 메뉴를 열었다 닫으면 수집 건수를 확인할 수 있습니다. 창을 닫으면 종료합니다.');
    try {
        if (!page.isClosed()) await page.waitForEvent('close', { timeout: 0 });
    } finally {
        await browser.close();
    }
}

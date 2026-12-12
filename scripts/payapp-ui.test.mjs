import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';

const origin = 'http://127.0.0.1:31012';
const owner = 'a'.repeat(64);
const recipient = 'b'.repeat(64);
const orderKey = '12345678-1234-4567-89ab-123456789012';
const gateway = 'https://pay.payapp.kr/checkout?ticket=synthetic';
const script = (await build({
    entryPoints: ['mock/pages.jsx'], bundle: true, write: false, platform: 'browser', target: 'es2019',
    define: { 'process.env.NODE_ENV': '"production"', __POSTCARD_INCLUDE_INBOX__: 'false' },
})).outputFiles[0].text;

async function fixture(t, engine = chromium) {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, serviceWorkers: 'block', offline: true });
    const errors = [];
    let pages = 0;
    context.on('page', () => { pages++; });
    const flow = {
        payapp: true, status: 'pending', result: { status: 'ready', payUrl: gateway },
        orders: 0, starts: [], external: [], analytics: [], mock: [],
    };
    // Every navigation and API response is synthetic. Never continue a network request.
    await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const html = body => route.fulfill({ contentType: 'text/html', body });
        if (url.origin !== origin) {
            if (request.isNavigationRequest()) flow.external.push({ url: url.href, headers: await request.allHeaders() });
            return html('<p>테스트 결제창</p>');
        }
        if (url.pathname === '/seed/' || url.pathname === '/write/') return html('<p>로컬 테스트</p>');
        if (url.pathname === '/pages.js') return route.fulfill({ contentType: 'application/javascript', body: script });
        if (request.isNavigationRequest()) return html(`<!doctype html><html lang="ko"><head>
            <meta charset="utf-8"><meta name="referrer" content="no-referrer">
            <meta name="postcard-runtime" content="cloud"><meta name="postcard-analytics" content="test">
            ${flow.payapp ? '<meta name="postcard-payment" content="payapp">' : ''}
            <script defer src="/pages.js"></script></head><body><div id="root"></div></body></html>`);
        const json = value => route.fulfill({ json: value });
        if (url.pathname === '/api/analytics') {
            flow.analytics.push(request.postDataJSON());
            return route.fulfill({ status: 204 });
        }
        if (url.pathname === '/api/lookup/orders') return route.fulfill({ status: 401 });
        if (url.pathname === '/api/order') {
            flow.orders++;
            if (flow.offline) return route.abort();
            if (request.headers().authorization !== 'Bearer ' + owner) errors.push('Missing order authorization');
            return json({ status: flow.status, paymentReversed: flow.reversed, orderId: 'fixture', analyticsKey: orderKey,
                receiverName: '받는분', addressRegistered: true, amount: 3900 });
        }
        if (url.pathname === '/api/payapp/start') {
            flow.starts.push({ path: url.pathname + url.search, method: request.method(),
                auth: request.headers().authorization, body: request.postDataJSON() });
            return flow.result ? json(flow.result) : route.fulfill({ status: 503 });
        }
        if (url.pathname === '/api/mock-payment') {
            flow.mock.push(request.postDataJSON());
            flow.status = 'paid';
            return json({ status: 'paid' });
        }
        if (['/api/address', '/api/gift-address'].includes(url.pathname)) return json({ registered: false, senderName: '보낸분' });
        errors.push(url.pathname);
        return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/seed/');
    await page.evaluate(({ owner, orderKey }) => {
        sessionStorage.setItem('postcard.mock.order-access', owner);
        sessionStorage.setItem('postcard.mock.checkout', JSON.stringify({
            ownerToken: owner, orderId: 'fixture', revision: 'v1', draftId: 'draft', updated: Date.now(),
        }));
        sessionStorage.setItem('postcard.metrics.attempt', orderKey);
    }, { owner, orderKey });
    t.after(() => {
        assert.deepEqual(errors, []);
        assert.equal(pages, 1);
        for (const start of flow.starts) assert.deepEqual(start, {
            path: '/api/payapp/start', method: 'POST', auth: 'Bearer ' + owner, body: {},
        });
        for (const { headers } of flow.external) {
            assert.equal(headers.authorization, undefined);
            assert.equal(headers.referer, undefined);
        }
        assert.ok(!JSON.stringify([flow.analytics, flow.external]).includes(owner));
        assert.doesNotMatch(JSON.stringify(flow.analytics), /payapp\.kr|ticket=|fixture/);
    });
    flow.page = page;
    flow.enter = (path = '/pay/') => page.goto(origin + path, { waitUntil: 'commit' });
    flow.events = name => flow.analytics.filter(item => item.event === name);
    return flow;
}

for (const engine of [chromium, webkit]) {
    test(engine.name() + ' opens PayApp once in the same tab and checks the order on back and return', async t => {
        const f = await fixture(t, engine);
        const { page } = f;
        await f.enter();
        await expect(page).toHaveURL(gateway);
        await expect.poll(() => f.events('payment_window_viewed').length).toBe(1);
        assert.equal(f.events('payment_window_viewed')[0].properties.provider, 'payapp');
        assert.equal(f.starts.length, 1);
        assert.deepEqual(f.external.map(entry => entry.url), [gateway]);
        await page.goBack();
        await expect(page).toHaveURL(origin + '/pay/');
        await expect(page.getByText('결제창 다시 열기')).toBeVisible();
        await expect.poll(() => f.orders).toBeGreaterThan(1);
        await page.reload();
        await expect(page.getByText('결제창 다시 열기')).toBeVisible();
        await f.enter('/pay/?return=1&status=paid');
        await expect(page.getByText('결제 상태 다시 확인하기')).toBeVisible();
        await expect(page.locator('body')).not.toContainText(/모의|개발용|리허설|지연 승인/);
        assert.equal(await page.evaluate(() => window.__POSTCARD_MOCK__ && window.__POSTCARD_PREVIEW__), true);
        assert.equal(await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')), owner);
        assert.ok(!JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...history.state }))).includes(owner));
        f.status = 'paid';
        await page.getByText('결제창 다시 열기').click();
        await expect(page).toHaveURL(origin + '/complete/');
        await expect(page.locator('.paid-order')).toBeVisible();
        assert.equal(f.starts.length, 1);
        assert.deepEqual(f.mock, []);
        await expect.poll(() => f.events('paid_order_viewed').length).toBe(1);
        assert.equal(f.events('paid_order_viewed')[0].properties.source, 'payment');
    });
}

test('pending and paid start replies both require a separate order confirmation', async t => {
    const f = await fixture(t);
    for (const status of ['pending', 'paid']) {
        const reads = f.orders;
        f.result = { status, payUrl: gateway };
        await f.enter();
        await expect.poll(() => f.orders).toBeGreaterThanOrEqual(reads + 2);
        await expect(f.page.getByText('결제창 다시 열기')).toBeVisible();
        assert.equal(f.page.url(), origin + '/pay/');
        await f.enter('/seed/');
    }
    f.status = 'processing';
    await f.enter('/pay/?return=1');
    await expect(f.page.getByText(/결제 결과를 확인/)).toBeVisible();
    await expect(f.page.getByText('결제창 다시 열기')).toHaveCount(0);
    f.status = 'paid';
    await expect(f.page).toHaveURL(origin + '/complete/');
    assert.equal(f.starts.length, 2);
    assert.deepEqual(f.external, []);
});

test('invalid destinations and unavailable starts allow recovery without redirecting or looping', async t => {
    const f = await fixture(t);
    const unsafe = ['http://payapp.kr/', 'https://payapp.kr.example.invalid/', 'https://otherpayapp.kr/',
        'https://example.invalid@payapp.kr/', 'https://@payapp.kr/', 'https://payapp.kr:444/', '//payapp.kr/', 'javascript:void(0)',
        'https://payapp.kr/?secret=' + owner, 'https://payapp.kr/?secret=' + '%61'.repeat(64), null];
    for (const payUrl of unsafe) {
        f.result = payUrl ? { status: 'ready', payUrl } : null;
        await f.enter();
        await expect(f.page.getByRole('alert')).toContainText('결제창을 열지 못했어요');
        await f.enter('/seed/');
    }
    assert.equal(f.starts.length, unsafe.length);
    assert.deepEqual(f.external, []);
    assert.equal(f.events('payment_window_viewed').length, 0);
});

test('cancellation preserves the writer retry and a failed payment retries only once per action', async t => {
    const f = await fixture(t);
    f.status = 'cancelled';
    await f.enter('/pay/?return=1');
    await expect(f.page.getByRole('status')).toContainText('취소');
    await f.page.getByText('작성 화면으로 돌아가기').click();
    await expect(f.page).toHaveURL(origin + '/write/');
    assert.equal(await f.page.evaluate(() => JSON.parse(sessionStorage.getItem('postcard.mock.retry'))), 'cancelled');
    f.status = 'failed';
    f.result = { status: 'ready', payUrl: 'https://payapp.kr/checkout' };
    await f.enter('/pay/?return=1');
    await expect(f.page.getByRole('status')).toContainText('실패');
    assert.equal(f.starts.length, 0);
    await f.page.getByText('다시 결제하기').evaluate(el => { el.click(); el.click(); });
    await expect(f.page).toHaveURL(f.result.payUrl);
    assert.equal(f.starts.length, 1);
    assert.equal(f.events('payment_retried').length, 1);
    assert.equal(f.events('payment_retried')[0].properties.previous_result, 'failed');
    assert.equal(f.events('payment_window_viewed').length, 1);
});

test('an interrupted order read, late approval and missing tab credentials never create a payment', async t => {
    const f = await fixture(t);
    f.offline = true;
    await f.enter('/pay/?return=1');
    await expect(f.page.getByRole('alert')).toContainText('주문을 확인하지 못했어요');
    f.offline = false;
    f.status = 'paid';
    await f.page.getByText('다시 확인하기').click();
    await expect(f.page).toHaveURL(origin + '/complete/');
    await f.page.evaluate(() => sessionStorage.removeItem('postcard.mock.order-access'));
    await f.enter('/pay/?return=1&status=paid');
    await expect(f.page).toHaveURL(origin + '/my-postcards/');
    assert.equal(f.starts.length, 0);
    assert.deepEqual(f.external, []);
});

test('an approval reversal never offers another payment on that order', async t => {
    const f = await fixture(t);
    f.status = 'cancelled';
    f.reversed = true;
    for (const page of ['/pay/', '/complete/']) {
        await f.enter(page);
        await expect(f.page.getByRole('heading', {name:'결제가 취소됐어요'})).toBeVisible();
        await expect(f.page.getByText(/다시 결제하기|결제창 열기/)).toHaveCount(0);
    }
    assert.equal(f.starts.length,0);
});

test('recipient examples are mock-only and the existing mock checkout still works', async t => {
    const f = await fixture(t);
    for (const enabled of [true, false]) {
        f.payapp = enabled;
        for (const path of ['/address/', '/gift-address/']) {
            await f.enter(path + '#' + recipient);
            const note = f.page.locator('.policy-note');
            await expect(note).toContainText('우편 발송');
            if (enabled) await expect(note).not.toContainText(/예시|미리보기|미정/);
            else await expect(note).toContainText('예시 주소');
        }
    }
    await f.enter();
    await f.page.getByText('모의 승인').click();
    await expect(f.page).toHaveURL(origin + '/complete/');
    assert.deepEqual(f.mock, [{ outcome: 'approve' }]);
    assert.equal(f.starts.length, 0);
    assert.deepEqual(f.external, []);
});

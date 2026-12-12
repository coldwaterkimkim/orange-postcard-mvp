import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { PREVIEW_APP_ORIGIN, PREVIEW_POSTCODE_ORIGIN } from '../mock/preview-origins.mjs';
import { buildPublic } from './prepare-public.mjs';

test('공개 빌드는 PIN과 로컬 도구를 제외하고 홈 검색, 정책, 공유 메타를 유지한다', async t => {
    const output = await mkdtemp('build/public-fixture-');
    t.after(() => rm(output, { recursive: true, force: true }));
    const config = JSON.parse(await readFile('vercel.json', 'utf8'));
    assert.match(config.buildCommand, /node scripts\/prepare-public\.mjs$/);
    await cp('dist', output, { recursive: true });
    await buildPublic(output);
    const files = await readdir(output, { recursive: true });
    const load = file => readFile(join(output, file), 'utf8');
    assert.ok(!files.some(file => /(^inbox\b|preview-pin|^build\/write\.js$|^tracking\.js$)/.test(file)));
    for (const file of files.filter(name => name.endsWith('.js'))) {
        assert.doesNotMatch(await load(file), /preview-pin|pinDigest|__POSTCARD_SANDBOX__|__POSTCARD_LOCAL_ADMIN__|\/api\/admin\/sandbox|\/inbox\/|inbox\/preview/, file);
    }
    for (const page of ['', 'write/', 'pay/', 'complete/', 'address/', 'gift-address/', 'my-postcards/', 'inquiries/', 'admin/']) {
        const html = await load(page + 'index.html');
        assert.doesNotMatch(html, /preview-(?:lock|content|pin|script)|POSTCARD_GATE_PASSWORD|__POSTCARD_PREVIEW_ORIGIN__|postcard-analytics" content="test"/);
        assert.match(html, /<meta name="postcard-runtime" content="cloud">/);
        assert.match(html, /<script defer src="\/build\/mock-(home|write|pages)\.js">/);
        if (page) {
            assert.match(html, /<meta name="robots" content="noindex,nofollow">/);
            assert.doesNotMatch(html, /class="policy-footer"/);
        } else {
            assert.doesNotMatch(html, /noindex|googletagmanager\.com|_vercel\/insights/);
            assert.ok(html.includes(`<link rel="canonical" href="${PREVIEW_APP_ORIGIN}/">`));
            assert.ok(html.includes('<meta property="og:title" content="오렌지포스트카드">'));
            assert.ok(html.includes('<meta property="og:description" content="길게 말고, 짧게 한 장. 지금 떠오른 그 사람에게 문자 대신 진짜 엽서를.">'));
            const summaries = [...html.matchAll(/<summary>([^<]*)<\/summary>/g)].map(match => match[1]);
            assert.deepEqual(summaries, ['개인정보 처리방침', '배송·취소·환불', '이용약관', '사업자 정보']);
        }
        if (page === 'address/' || page === 'gift-address/') {
            const title = page === 'address/' ? '엽서를 받을 주소를 입력해주세요' : '주소를 입력해주세요';
            assert.ok(html.includes(`<title>${title}</title>`));
            assert.ok(html.includes(`<meta property="og:title" content="${title}">`));
            assert.doesNotMatch(html, /og:description|name="description"|보내고 싶은|선물/);
        }
        if (['', 'address/', 'gift-address/'].includes(page)) {
            assert.ok(html.includes(`<meta property="og:image" content="${PREVIEW_APP_ORIGIN}/assets/orange-postcard-og-v1.png">`));
        }
    }
    assert.doesNotMatch(await load('build/mock-postcode.html'), /postcard-runtime|preview-pin/);
    assert.deepEqual([...(await load('sitemap.xml')).matchAll(/<loc>(.*?)<\/loc>/g)].map(m => m[1]), [PREVIEW_APP_ORIGIN + '/']);

    for (const engine of [chromium, webkit]) {
        await t.test(engine.name() + '에서 바로 작성, 모의 결제창, 본인 인증, 주소 검색과 관리자 로그인', async () => {
            const browser = await engine.launch();
            try { await checkFlow(browser, output, files); } finally { await browser.close(); }
        });
    }
});

async function checkFlow(browser, output, files) {
    const origin = 'http://127.0.0.1:30101';
    const helper = 'http://127.0.0.1:30102';
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, serviceWorkers: 'block',
        userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Instagram 370.0' });
    const errors = [];
    let verified = false;
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    // All requests terminate here. Never send a PIN, an OTP, or an order to a real service.
    await page.context().route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === helper) return route.fulfill({ contentType: 'text/html', body: '<button>Choose address</button>' });
        if (url.origin !== origin) return route.fulfill({ contentType: 'text/css', body: '' });
        if (url.pathname === '/api/lookup/orders') return route.fulfill(verified ? { json: { orders: [] } } : { status: 401, json: {} });
        if (url.pathname === '/api/lookup/start') return route.fulfill({ json: { challengeId: 'synthetic' } });
        if (url.pathname === '/api/lookup/verify') {
            verified = route.request().postDataJSON().code === '123456';
            return route.fulfill({ status: verified ? 204 : 401 });
        }
        if (url.pathname === '/api/admin/orders/search') return route.fulfill({ status: 401, json: {} });
        if (url.pathname === '/api/order') return route.fulfill({ json: { orderId: 'synthetic', status: 'pending', amount: 3900 } });
        if (url.pathname === '/api/address') return route.fulfill({ json: { registered: false, senderName: '테스트' } });
        const file = decodeURIComponent(url.pathname.slice(1)) + (url.pathname.endsWith('/') ? 'index.html' : '');
        if (!files.includes(file)) { errors.push(url.pathname); return route.abort(); }
        return route.fulfill({ path: join(output, file) });
    });
    await page.goto(origin + '/');
    await expect(page.locator('#home-menu-toggle')).toBeVisible();
    const footer = page.getByRole('contentinfo');
    await expect(footer.locator('summary')).toHaveCount(4);
    await expect(footer.getByRole('link', { name: '고객 문의하기' })).toHaveAttribute('href', '/inquiries/');
    await page.locator('#hero-cta-button').click();
    await page.getByText('여기서 계속 작성하기').click();
    await expect(page.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => [
        window.__POSTCARD_MOCK__, window.__POSTCARD_PREVIEW__, window.__POSTCARD_SHARE_ORIGIN__, window.__POSTCARD_POSTCODE_ORIGIN__,
    ]), [true, true, origin, PREVIEW_POSTCODE_ORIGIN]);

    await page.evaluate(() => sessionStorage.setItem('postcard.mock.order-access', 'd'.repeat(64)));
    await page.goto(origin + '/pay/');
    await expect(page.getByRole('heading', { name: '모의 결제' })).toBeVisible();
    await expect(page.getByRole('button', { name: '모의 승인' })).toBeEnabled();

    await page.goto(origin + '/my-postcards/');
    await page.locator('#lookup-name').fill('가상고객');
    await page.locator('#lookup-phone').fill('01000000000');
    await page.getByRole('button', { name: '인증번호 받기' }).click();
    await expect(page.locator('#lookup-code')).toBeVisible();
    await expect(page.locator('.lookup-help')).toHaveCount(0);
    await page.locator('#lookup-code').fill('123456');
    await page.getByRole('button', { name: '인증하고 내 엽서 보기' }).click();
    await expect(page.getByText('보낸 엽서 0장')).toBeVisible();

    // Pair the helper with a second synthetic loopback address before the address module loads.
    await page.addInitScript(({ remote, local }) => {
        let value;
        Object.defineProperty(window, '__POSTCARD_POSTCODE_ORIGIN__', {
            set(next) { value = next === remote ? local : null; }, get() { return value; },
        });
    }, { remote: PREVIEW_POSTCODE_ORIGIN, local: helper });
    await page.goto(origin + '/address/#' + 'f'.repeat(64));
    await page.getByRole('button', { name: '우편번호 · 주소 검색' }).click();
    await page.frameLocator('iframe').getByRole('button', { name: 'Choose address' }).evaluate(() => {
        parent.postMessage({ channel: 'postcard-postcode', type: 'select', postcode: '12345', baseAddress: '가상 주소' }, '*');
    });
    await expect(page.locator('#baseAddress')).toHaveValue('가상 주소');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.goto(origin + '/admin/');
    await expect(page.getByRole('heading', { name: '관리자 로그인' })).toBeVisible();
    await expect(page.locator('#admin-password')).toBeVisible();
    assert.deepEqual(errors, []);
}

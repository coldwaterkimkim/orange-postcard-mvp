import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { PREVIEW_APP_ORIGIN, PREVIEW_POSTCODE_ORIGIN } from '../mock/preview-origins.mjs';
import { buildPreview, configureCloudPage } from './prepare-preview.mjs';

test('PIN은 모든 앱 화면을 잠그고, 주문·조회·주소 검색 초기화는 잠금과 독립적으로 작동한다', async t => {
    const output = await mkdtemp('build/preview-fixture-');
    t.after(() => rm(output, { recursive: true, force: true }));
    await assert.rejects(buildPreview(output, undefined), /POSTCARD_GATE_PASSWORD/);
    await buildPreview(output, '7259');
    const files = await readdir(output, { recursive: true });
    assert.ok(!files.includes('inbox/index.html'));
    for (const file of files.filter(name => name.endsWith('.html') && name !== 'build/mock-postcode.html')) {
        const html = await readFile(join(output, file), 'utf8');
        assert.match(html, /<template id="preview-content">/);
        assert.match(html, /<meta name="robots" content="noindex,nofollow">/);
        assert.equal((html.match(/<script\b/g) || []).length, 1, file);
        assert.match(html, /<script defer src="\/build\/preview-pin.js">/);
        assert.doesNotMatch(html, /__POSTCARD_PREVIEW_ORIGIN__/);
        if (['index.html', 'address/index.html', 'gift-address/index.html'].includes(file)) {
            assert.ok(html.includes(`<meta property="og:image" content="${PREVIEW_APP_ORIGIN}/assets/orange-postcard-og-v1.png">`));
        }
    }

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const origin = 'http://127.0.0.1:30101';
    const helper = 'http://127.0.0.1:30102';
    for (const locked of [true, false]) {
        const page = await browser.newPage({ viewport: { width: 375, height: 812 },
            userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Instagram 370.0' });
        const errors = [];
        page.setDefaultTimeout(5000);
        page.on('pageerror', error => errors.push(error.message));
        // Intercept every request. All responses come from this clone or synthetic fixtures.
        await page.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin === helper) return route.fulfill({ contentType: 'text/html', body: '<button>Choose address</button>' });
            if (url.origin !== origin) return route.fulfill({ contentType: 'text/css', body: '' });
            if (url.pathname === '/api/lookup/orders') return route.fulfill({ status: 401, json: {} });
            if (url.pathname === '/api/lookup/start') return route.fulfill({ json: { challengeId: 'synthetic' } });
            if (url.pathname === '/api/address') return route.fulfill({ json: { registered: false, senderName: '테스트' } });
            if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
            const file = decodeURIComponent(url.pathname.slice(1)) + (url.pathname.endsWith('/') ? 'index.html' : '');
            if (file.includes('..')) return route.abort();
            if (!locked && file.endsWith('.html')) {
                const body = configureCloudPage(await readFile(join('dist-dev', file), 'utf8'));
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
            }
            return route.fulfill({ path: join(files.includes(file) ? output : 'dist', file) });
        });
        await page.goto(origin + '/');
        if (locked) {
            await expect(page.getByLabel('미리보기 PIN')).toBeVisible();
            await expect(page.locator('#hero-cta-button')).toHaveCount(0);
            assert.equal(await page.evaluate(() => window.__POSTCARD_MOCK__), undefined);
            await page.getByLabel('미리보기 PIN').fill('0000');
            await page.getByText('입장하기').click();
            await expect(page.getByRole('alert')).toContainText('맞지 않아요');
            await expect(page.locator('#hero-cta-button')).toHaveCount(0);
            await page.getByLabel('미리보기 PIN').fill('7259');
            await page.getByText('입장하기').click();
        }
        await expect(page.locator('#home-menu-toggle')).toBeVisible();
        await page.locator('#hero-cta-button').click();
        await page.getByText('여기서 계속 작성하기').click();
        await expect(page.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
        assert.deepEqual(await page.evaluate(() => [
            window.__POSTCARD_MOCK__, window.__POSTCARD_PREVIEW__, window.__POSTCARD_SHARE_ORIGIN__, window.__POSTCARD_POSTCODE_ORIGIN__,
        ]), [true, true, origin, PREVIEW_POSTCODE_ORIGIN]);
        await page.goto(origin + '/my-postcards/');
        await page.locator('#lookup-name').fill('가상고객');
        await page.locator('#lookup-phone').fill('01000000000');
        await page.getByRole('button', { name: '인증번호 받기' }).click();
        await expect(page.locator('#lookup-code')).toBeVisible();
        await expect(page.locator('.lookup-help')).toHaveCount(0);

        // Substitute only the paired host; the address module must receive config before its first import.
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
        assert.deepEqual(errors, []);
        await page.close();
    }
});

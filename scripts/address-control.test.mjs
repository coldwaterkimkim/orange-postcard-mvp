import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { fixture, adminLogin } from '../server/tests/helpers.mjs';

test('재발급 후 주문이 주소 단계로 돌아가고, 새 주소만 봉투 교체 목록에 표시된다', async t => {
    const adminPassword = randomUUID();
    const app = await fixture(t, { adminPassword, roots: [resolve('dist-dev'), resolve('dist')] });
    const headers = await adminLogin(app, adminPassword);
    const { ownerToken, orderId } = await app.create();
    const endpoint = '/api/admin/orders/' + orderId;
    await app.pay(ownerToken, 'approve');
    const { shareToken } = (await app.call('/api/order', { token: ownerToken })).body;
    await app.call('/api/address', { token: ownerToken, body: { postcode: '11111', baseAddress: '시험로', detailAddress: '과거동' } });
    await app.call(endpoint + '/produce', { headers, body: {} });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const errors = [];
    async function open(url, width) {
        const page = await browser.newPage({ viewport: { width, height: 812 } });
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
        if (url.endsWith('/complete/')) await page.addInitScript(token => sessionStorage.setItem('postcard.mock.order-access', token), ownerToken);
        await page.goto(url);
        return page;
    }
    const sender = await open(app.origin + '/complete/', 375);
    await expect(sender.getByText('제작 완료 · 발송 대기')).toBeVisible();
    const admin = await open(app.origin + '/admin/', 1000);
    await admin.getByLabel('관리자 비밀번호').fill(adminPassword);
    const click = name => admin.getByRole('button', { name }).click();
    await click('로그인');
    await click(/발송할 엽서/);
    await click(/보낸분/);
    await click(/^처리 보류$/);
    await expect(admin.getByRole('button', { name: '주소 링크 재발급' })).toBeDisabled();
    await admin.getByLabel('봉투만 교체').check();
    await click('주소 링크 재발급');
    const link = await admin.getByLabel('새 주소 입력 링크').inputValue();
    expect(link).not.toContain(shareToken);
    await expect(admin.locator('.admin-detail')).not.toContainText('과거동');
    await expect(sender.getByRole('listitem', { name: '주소 등록 현재' })).toBeVisible({ timeout: 12000 });
    const old = await open(app.origin + '/gift-address/#' + shareToken, 320);
    await expect(old.getByText(/새 링크를 요청/)).toBeVisible();
    await expect(old.locator('form')).toHaveCount(0);
    const recipient = await open(link, 390);
    await recipient.getByRole('button', { name: '주소 직접 입력' }).click();
    await recipient.getByLabel('우편번호', { exact: true }).fill('12345');
    await recipient.getByLabel('기본주소').fill('수정로');
    const detail = recipient.getByLabel(/상세주소/);
    await detail.fill('이전 호수');
    await recipient.getByLabel('기본주소').fill('변경로');
    await expect(detail).toHaveValue('');
    await detail.fill('수기 호수');
    const helper = await recipient.evaluate(() => window.__POSTCARD_POSTCODE_ORIGIN__);
    await recipient.route(helper + '/build/mock-postcode.html*', route => route.fulfill({
        contentType: 'text/html; charset=utf-8', body: '<button>검색 결과</button>',
    }));
    await recipient.getByRole('button', { name: '주소 다시 검색' }).click();
    await recipient.frameLocator('iframe').getByRole('button').evaluate(() => {
        parent.postMessage({ channel: 'postcard-postcode', type: 'select', postcode: '23456', baseAddress: '재검색로' }, '*');
    });
    await expect(detail).toHaveValue('');
    await detail.fill('최종동');
    await recipient.getByRole('button', { name: '주소 등록하기' }).click();
    await expect(recipient.getByRole('heading', { name: /입력이 완료/ })).toBeVisible();
    await expect(sender.getByRole('listitem', { name: '제작 현재' })).toBeVisible({ timeout: 12000 });
    await click('목록으로');
    await click(/제작할 엽서/);
    await click('새로고침');
    await click(/보낸분/);
    await expect(admin.getByRole('button', { name: '봉투 교체 완료' })).toBeVisible();
    await expect(admin.locator('.admin-detail')).toContainText('최종동');
    expect(errors).toEqual([]);
});

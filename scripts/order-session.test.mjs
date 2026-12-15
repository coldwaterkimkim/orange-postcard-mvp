import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { draft } from '../server/tests/helpers.mjs';

for (const mode of ['다른 탭 로그아웃', '인증 만료']) {
    test('도착 완료 목록과 상세는 주기 조회 없이 닫힌다 · ' + mode, async t => {
        let now = Date.now();
        const password = 'synthetic-only-session';
        const app = await start({ host: '127.0.0.1', port: 0, filename: ':memory:', adminPassword: password, clock: () => now });
        t.after(() => app.close());
        const origin = 'http://127.0.0.1:' + app.port;
        const browser = await chromium.launch();
        t.after(() => browser.close());
        const ctx = await browser.newContext({ baseURL: origin });
        await ctx.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
        const post = async (path, data, token) => {
            const res = await ctx.request.post('/api/' + path, { data, headers: { Origin: origin,
                ...(token && { Authorization: 'Bearer ' + token }) } });
            assert.equal(res.status(), 200, path);
            return res.json();
        };
        const card = draft();
        const { orderId, ownerToken } = await post('orders', card);
        await post('mock-payment', { outcome: 'approve' }, ownerToken);
        await post('address', { postcode: '01234', baseAddress: '예시로', detailAddress: '합성동' }, ownerToken);
        await post('admin/login', { password });
        const path = 'admin/orders/' + orderId + '/';
        const trackingNumber = '0012345678901';
        await post(path + 'produce', {});
        await post(path + 'ship', { trackingNumber });
        await post(path + 'deliver', { expectedTrackingNumber: trackingNumber });
        const list = await ctx.newPage();
        await list.clock.install();
        await list.goto('/my-postcards/');
        await list.locator('#lookup-name').fill(card.senderName);
        await list.locator('#lookup-phone').fill(card.senderPhone);
        await list.getByRole('button', { name: '인증번호 받기' }).click();
        await expect(list.locator('#lookup-code')).toBeVisible();
        const { messages } = await (await ctx.request.get('/api/inbox')).json();
        await list.locator('#lookup-code').fill(messages.find(m => m.type === 'lookup-code').text.match(/\b\d{6}\b/)[0]);
        await list.getByRole('button', { name: '인증하고 내 엽서 보기' }).click();
        const row = list.getByRole('link', { name: /도착 완료/ });
        await expect(row).toBeVisible();
        now += 1_740_000;
        await list.reload();
        await expect(row).toBeVisible();
        const detail = await ctx.newPage();
        await detail.goto(await row.getAttribute('href'));
        const title = detail.getByRole('heading', { name: '엽서가 우편함에 도착했어요.' });
        await expect(title).toBeVisible();
        const owner = await ctx.newPage();
        await owner.goto('/');
        await owner.evaluate(token => sessionStorage.setItem('postcard.mock.order-access', token), ownerToken);
        await owner.goto('/complete/');
        const receipt = owner.getByRole('heading', { name: '엽서가 우편함에 도착했어요.' });
        await expect(receipt).toBeVisible();
        let reads = 0;
        ctx.on('request', req => { if (/\/api\/(?:lookup\/)?orders?$/.test(req.url())) reads++; });
        await list.clock.fastForward(32_000);
        assert.equal(reads, 0);
        if (mode === '다른 탭 로그아웃') {
            await list.getByRole('button', { name: '로그아웃' }).click();
        } else {
            now += 61_000;
            await list.clock.fastForward(31_000);
        }
        await expect(list.locator('#lookup-name')).toBeVisible();
        await expect(detail.locator('#lookup-name')).toBeVisible();
        await expect(row).toHaveCount(0);
        await expect(title).toHaveCount(0);
        if (mode === '다른 탭 로그아웃') {
            await expect(receipt).toBeVisible(); // The checkout grant is independent of the lookup cookie.
        } else {
            await expect(owner.locator('#lookup-name')).toBeVisible();
            assert.equal(await owner.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')), null);
        }
    });
}

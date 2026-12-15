import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';

const stages = [
    ['결제 완료 · 주소 대기', '주소 등록 현재'],
    ['주소 등록 · 제작 대기', '제작 현재'],
    ['제작 완료 · 발송 대기', '제작 완료'],
    ['배송 중', '도착 현재'],
    ['도착 완료', '도착 완료'],
    ['결제 실패', null],
    ['결제 취소', null],
];
const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
const banner = page => page.getByRole('complementary', { name: '로컬 테스트' });

for (const engine of [chromium, webkit]) {
    test(engine.name() + ' · 관리자 테스트 주문 생성, 전용 탭과 수신인 화면, 초기화 및 첫 주문', async t => {
        const password = randomUUID();
        const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:', adminPassword: password });
        t.after(() => shop.close());
        const origin = 'http://127.0.0.1:' + shop.port;
        const browser = await engine.launch();
        t.after(() => browser.close());
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const errors = [];
        const outside = [];
        context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return route.continue();
            if (route.request().frame().url().startsWith('http://127.0.0.1:') &&
                !route.request().frame().url().startsWith(origin + '/')) outside.push(url.hostname);
            return route.abort();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(origin + '/admin/');
        await expect(button(page, '테스트 주문 만들기')).toHaveCount(0);
        await page.locator('#admin-password').fill(password);
        await button(page, '로그인').click();
        await button(page, '테스트 주문 만들기').click();
        await expect(page.getByRole('radio')).toHaveCount(stages.length);
        for (const width of [320, 375, 390, 395, 430, 1000]) {
            await page.setViewportSize({ width, height: 844 });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        }
        const panel = page.locator('#test-orders-panel');
        async function popup(name) {
            const opened = context.waitForEvent('page', { timeout: 8000 });
            await link(panel, name).click();
            const next = await opened;
            await expect(banner(next)).toBeVisible();
            assert.notEqual(new URL(next.url()).origin, origin);
            return next;
        }
        let firstShop;
        for (const [label, progress] of stages) {
            await page.getByRole('radio', { name: label, exact: true }).check();
            await button(page, '테스트 주문 생성').click();
            await expect(panel.getByRole('status')).toContainText(label);
            const entry = await link(panel, '주문 열기').getAttribute('href');
            assert.match(entry, /^http:\/\/127\.0\.0\.1:\d+\/admin\/#test-order=[a-f0-9-]{36}$/);
            const order = await popup('주문 열기');
            await order.waitForURL(url => url.pathname === (progress ? '/complete/' : '/pay/'), { timeout: 8000 });
            assert.equal(new URL(order.url()).hash, '');
            assert.equal(new URL(order.url()).search, '');
            firstShop ??= new URL(order.url()).origin;
            assert.equal(new URL(order.url()).origin, firstShop);
            assert.ok(await order.evaluate(() => /^[a-f0-9]{64}$/.test(sessionStorage.getItem('postcard.mock.order-access'))));
            assert.equal(await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')), null);
            if (progress) await expect(order.getByRole('listitem', { name: progress, exact: true })).toBeVisible();
            else {
                await expect(order.getByRole('status')).toContainText(label);
                await expect(link(panel, '엽서 공유 화면')).toHaveCount(0);
                await button(order, '모의 승인').click();
                await expect(order.getByRole('listitem', { name: '주소 등록 현재' })).toBeVisible();
                assert.equal(new URL(order.url()).hash, '');
            }
            if (label === '배송 중' || label === '도착 완료') {
                const tracking = order.getByRole('link', { name: '우체국 배송조회' });
                await expect(tracking).toBeVisible();
                await expect(order.locator('.paid-tracking strong')).toHaveText(/^\d{13}$/);
                if (label === '배송 중') {
                    // Before tracking was introduced, a shipped order had no later event.
                    await order.route('**/api/admin/sandbox/order', async route => {
                        const response = await route.fetch();
                        const { trackingNumber, lastTrackedAt, deliveredAt, ...legacy } = await response.json();
                        await route.fulfill({ response, json: legacy });
                    });
                    await order.reload();
                    await expect(order.getByRole('listitem', { name: '발송 완료' })).toBeVisible();
                    await expect(order.locator('.paid-progress li')).toHaveCount(5);
                    await expect(tracking).toHaveCount(0);
                    await expect(order.locator('.paid-description')).toContainText('우편으로 전달될 예정이에요.');
                }
            }
            await order.close();
            if (label === stages[0][0]) {
                for (const [name, path] of [['엽서 공유 화면','/address/'], ['선물 공유 화면','/gift-address/']]) {
                    const recipient = await popup(name);
                    assert.equal(new URL(recipient.url()).pathname, path);
                    await expect(recipient.getByRole('heading', { level: 1 })).toContainText('테스트발신');
                    assert.equal(await recipient.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')), null);
                    await recipient.close();
                }
            }
        }
        const queue = await popup('테스트 주문 관리');
        await expect(button(queue, '테스트 주문 만들기')).toHaveCount(0);
        await expect(queue.getByRole('button', { name: /전체 주문/ })).toContainText(String(stages.length));
        await queue.close();
        const inbox = await popup('개발 문자함');
        await expect(inbox.locator('.inbox-list')).toContainText('결제');
        await expect(inbox.getByRole('heading', { name: '우편함 도착 안내' })).toHaveCount(1);
        await inbox.close();
        await expect(page.getByRole('button', { name: /전체 주문/ })).toContainText('0');
        await button(page, '테스트 주문 초기화').click();
        await button(page, '취소').click();
        await expect(link(panel, '주문 열기')).toBeVisible();
        await button(page, '테스트 주문 초기화').click();
        await button(page, '모두 초기화').click();
        await expect(panel.getByRole('status')).toContainText('초기화했어요');
        await expect(link(panel, '주문 열기')).toHaveCount(0);

        await button(page, '처음부터 주문하기').click();
        await expect(banner(page)).toBeVisible();
        await button(page, '터치해서 엽서 작성하기').click();
        await page.getByRole('textbox', { name: '엽서 본문' }).fill('테스트 엽서');
        await page.getByRole('button', { name: /이대로 엽서 보내기/ }).click();
        await page.locator('[name="receiverName"]').fill('받는분');
        await page.locator('[name="receiverPhone"]').fill('01000000001');
        await page.getByRole('button', { name: /다음/ }).click();
        await page.locator('[name="senderPhone"]').fill('01000000000');
        await page.locator('[name="senderName"]').fill('보낸분');
        await page.getByRole('button', { name: /결제하기/ }).click();
        await page.getByRole('dialog').getByRole('button', { name: /3,900원 결제하기/ }).click();
        await button(page, '모의 승인').click();
        await expect(page.getByRole('listitem', { name: '주소 등록 현재' })).toBeVisible();
        assert.equal(new URL(page.url()).hash, '');
        await expect(page.locator('.paid-number')).toContainText('1번째');
        await link(banner(page), '테스트 설정').click();
        await expect(button(page, '테스트 주문 생성')).toBeVisible();
        await expect(page.getByRole('button', { name: /전체 주문/ })).toContainText('0');
        await button(page, '처음부터 주문하기').click();
        await expect(button(page, '터치해서 엽서 작성하기')).toBeVisible();
        assert.equal(await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')), null);
        await link(page, '홈으로').click();
        await expect(banner(page)).toBeVisible();
        await page.getByRole('button', { name: '메뉴 열기' }).click();
        await expect(page.getByRole('dialog')).toBeVisible();
        assert.deepEqual(errors, []);
        assert.deepEqual(outside, []);
    });
}

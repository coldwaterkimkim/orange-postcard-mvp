import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { customerPolicy } from '../mock/customer-policy.mjs';
import { start } from '../server/dev.mjs';
import { withCustomerFooter } from './customer-footer.mjs';

const topics = ['개인정보 처리방침', '배송·취소·환불', '이용약관', '사업자 정보'];

test('판매 전 안내는 보관 기간이나 청약철회 제한을 확약하지 않고 수신인에게 상품과 가격을 노출하지 않는다', () => {
    for (const recipient of [true, false]) {
        const notices = customerPolicy(recipient);
        assert.deepEqual(notices.map(item => item.title), topics);
        const text = notices.flatMap(item => item.paragraphs).join(' ');
        assert.match(text, /언제까지 보관/);
        assert.match(text, /통신판매업 신고/);
        assert.doesNotMatch(text, /환불 불가|철회 불가|취소 불가|동의한 것으로|\d+일/);
        if (recipient) assert.doesNotMatch(text, /엽서|포스트카드|3,?900/);
        else {
            assert.match(text, /손으로 옮겨/);
            assert.match(text, /편지 원문과 주소/);
        }
    }
    const footer = withCustomerFooter('<!-- customer-notices -->');
    for (const topic of topics) assert.ok(footer.includes('<summary>' + topic + '</summary>'));
    assert.doesNotMatch(footer, /\/inquiries\//);
});

async function checkNotices(page, recipient) {
    const initialUrl = page.url();
    const group = page.getByRole('group', { name: '판매 준비 중인 서비스 안내' });
    for (const title of topics) {
        const trigger = group.getByRole('button', { name: title, exact: true });
        await trigger.click();
        const panel = group.getByRole('region', { name: title });
        await expect(panel).toBeInViewport();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        assert.equal(await trigger.getAttribute('aria-controls'), await panel.getAttribute('id'));
        if (recipient) await expect(group).not.toContainText(/엽서|포스트카드|3,?900/);
        assert.ok(await group.evaluate(node => node.scrollWidth <= node.clientWidth));
        assert.equal(page.url(), initialUrl);
    }
    const inquiry = group.getByRole('link', { name: '1:1 문의하기 (새 탭)' });
    await expect(inquiry).toHaveAttribute('href', '/inquiries/');
    await expect(inquiry).toHaveAttribute('rel', 'noopener noreferrer');
    const opened = page.waitForEvent('popup');
    await inquiry.click();
    const tab = await opened;
    await expect(tab).toHaveURL(new URL('/inquiries/', initialUrl).href);
    assert.equal(await tab.evaluate(() => document.referrer), '');
    await tab.close();
    assert.equal(page.url(), initialUrl);
    await group.getByRole('button', { name: '사업자 정보' }).press('Enter');
    await expect(group.getByRole('region')).toHaveCount(0);
}

for (const [engine, width] of [[webkit, 320], [chromium, 390]]) {
    test('홈·결제 전·두 주소 화면에서 안내를 확인해도 입력이 유지된다 (' + engine.name() + ')', async t => {
        const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:' });
        t.after(() => shop.close());
        const origin = 'http://127.0.0.1:' + shop.port;
        const browser = await engine.launch();
        t.after(() => browser.close());
        const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width, height: 760 } });
        const submissions = [];
        await page.context().route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort();
            if (route.request().method() === 'POST' && /^\/api\/(orders|address|mock-payment)$/.test(url.pathname)) {
                submissions.push(url.pathname);
                return route.abort();
            }
            if (['/api/address', '/api/gift-address'].includes(url.pathname)) {
                return route.fulfill({ json: { registered: false, senderName: '보낸분' } });
            }
            return route.continue();
        });

        await page.goto(origin);
        const footer = page.getByRole('contentinfo');
        await expect(footer).toContainText('판매 준비 중');
        for (const title of topics) {
            const summary = footer.getByText(title, { exact: true });
            await summary.click();
            await expect(footer.locator('details[open] .policy-copy')).toBeVisible();
            await summary.click();
        }
        const contact = footer.getByRole('link', { name: '고객 문의하기' });
        await expect(contact).toHaveAttribute('href', '/inquiries/');
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
        await expect(page.locator('#sticky-cta')).toHaveClass(/is-visible/);
        const linkBox = await contact.boundingBox();
        assert.ok(linkBox.y + linkBox.height < (await page.locator('#sticky-cta').boundingBox()).y);

        await page.goto(origin + '/write/');
        await page.getByRole('button', { name: '터치해서 엽서 작성하기' }).click();
        await page.getByRole('textbox', { name: '엽서 본문' }).fill('안내 테스트');
        await page.getByRole('button', { name: /이대로 엽서 보내기/ }).click();
        await page.locator('[name="receiverName"]').fill('받는분');
        await page.locator('[name="receiverPhone"]').fill('0212345678');
        await page.getByRole('button', { name: /다음/ }).click();
        await page.locator('[name="senderName"]').fill('보낸분');
        await page.locator('[name="senderPhone"]').fill('01000000000');
        await page.getByRole('button', { name: /결제하기/ }).click();
        const review = page.getByRole('dialog', { name: '주문 확인' });
        await expect(review).toContainText('모의 결제');
        const pay = review.getByRole('button', { name: '3,900원 결제하기' });
        await pay.scrollIntoViewIfNeeded();
        await expect(pay).toBeInViewport({ ratio: 1 });
        await checkNotices(page, false);
        await expect(review.locator('.message-preview')).toHaveText('안내 테스트');
        await expect(pay).toBeEnabled();

        for (const name of ['address', 'gift-address']) {
            await page.goto(origin + '/' + name + '/#' + 'a'.repeat(64));
            await expect(page.locator('.policy-note')).toContainText('예시 주소');
            await page.getByRole('button', { name: '주소 직접 입력' }).click();
            await page.getByLabel('기본주소', { exact: true }).fill('모의시 테스트로');
            await checkNotices(page, true);
            await expect(page.getByLabel('기본주소', { exact: true })).toHaveValue('모의시 테스트로');
        }
        assert.deepEqual(submissions, []);
    });
}

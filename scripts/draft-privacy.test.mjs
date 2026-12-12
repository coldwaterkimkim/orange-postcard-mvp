import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';

const day = 86_400_000;
async function shop(t, engine) {
    const server = await start({ host:'127.0.0.1', port:0, filename:':memory:' });
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.port;
    const browser = await engine.launch();
    t.after(() => browser.close());
    const ctx = await browser.newContext({ baseURL: origin, viewport: { width:320, height:760 } });
    const requests = [];
    await ctx.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname.startsWith('/api/')) requests.push(url.pathname);
        return route.continue();
    });
    return { ctx, requests };
}

const snapshot = page => page.evaluate(() => ({
    persistent: { ...localStorage },
    temporary: { ...sessionStorage },
}));

test('checkout retries retain no raw comparison data and payment retires only its own version', async t => {
    const { ctx, requests } = await shop(t, chromium);
    const a = await ctx.newPage();
    await a.goto('/write/');
    await a.getByRole('button', { name:'터치해서 엽서 작성하기' }).click();
    const message = '첫 번째 탭에서 쓰는 엽서';
    await a.locator('[name="message"]').fill(message);
    await a.getByRole('button', { name:/이대로 엽서 보내기/ }).click();
    await a.locator('[name="receiverName"]').fill('수신인');
    await a.locator('[name="receiverPhone"]').fill('0211112222');
    await a.getByRole('button', { name:/다음/ }).click();
    await a.locator('[name="senderName"]').fill('발신인');
    await a.locator('[name="senderPhone"]').fill('01033334444');
    await a.getByRole('button', { name:/결제하기/ }).click();
    await expect(a.getByRole('dialog')).toContainText(message);
    assert.deepEqual(requests, []);
    const privateData = /수신인|발신인|0211112222|01033334444/;
    assert.doesNotMatch(JSON.stringify((await snapshot(a)).persistent), privateData);
    await a.getByRole('button', { name:'3,900원 결제하기' }).click();
    await a.waitForURL('**/pay/');
    const pending = await snapshot(a);
    const retry = pending.temporary['postcard.mock.checkout'];
    assert.ok(retry && !retry.includes(message) && !privateData.test(retry));
    assert.doesNotMatch(JSON.stringify(pending.persistent), privateData);
    assert.ok(!JSON.stringify(pending.persistent).includes(JSON.parse(retry).ownerToken));

    const b = await ctx.newPage();
    await b.goto('/write/');
    const editor = b.locator('[name="message"]');
    await expect(editor).toHaveValue(message);
    assert.doesNotMatch(JSON.stringify(await snapshot(b)), privateData);
    const other = '다른 탭의 엽서는 보존해 주세요';
    await editor.fill(other);
    await b.getByRole('button', { name:/이대로 엽서 보내기/ }).click();
    await expect(b.locator('[name="receiverName"]')).toHaveValue('');
    await expect(b.locator('[name="receiverPhone"]')).toHaveValue('');
    await a.bringToFront();
    await a.getByRole('button', { name:'모의 승인' }).click();
    await a.waitForURL('**/complete/');
    await expect(a.locator('.paid-entry-title')).toBeVisible();
    const after = await snapshot(a);
    assert.ok(!JSON.stringify(after).includes(message));
    assert.doesNotMatch(JSON.stringify(after), privateData);
    assert.equal(after.temporary['postcard.mock.checkout'], undefined);
    assert.ok(!Object.keys(after.persistent).some(key => key.startsWith('postcard.mock.order.')));
    assert.ok(JSON.stringify(after.persistent).includes(other));
    await b.bringToFront();
    await b.reload();
    await b.getByRole('button', { name:/뒤로/ }).click();
    await expect(editor).toHaveValue(other);
    b.once('dialog', d => d.dismiss());
    await b.getByRole('button', { name:'초안 삭제' }).click();
    await expect(editor).toHaveValue(other);
    b.once('dialog', d => d.accept());
    await b.getByRole('button', { name:'초안 삭제' }).click();
    await expect(b.getByRole('button', { name:'터치해서 엽서 작성하기' })).toBeVisible();
    assert.ok(!JSON.stringify(await snapshot(b)).includes(other));
});

test('a dated legacy draft keeps only the message until the original 24-hour deadline', async t => {
    const { ctx, requests } = await shop(t, webkit);
    const page = await ctx.newPage();
    await page.clock.install({ time: new Date('2026-12-12T04:00:00Z') });
    await page.goto('/');
    await page.evaluate(day => {
        const formData = { senderName:'이전이름', senderPhone:'01012341234', message:'오래된 본문' };
        localStorage.setItem('letterave_formData', JSON.stringify(formData));
        localStorage.setItem('postcard.mock.draft.expired', JSON.stringify({
            id:'expired', revision:'1', updated:Date.now()-day, formData,
        }));
        localStorage.setItem('postcard.mock.draft.recent', JSON.stringify({
            id:'recent', revision:'2', updated:Date.now()-day+60_000,
            formData:{ ...formData, message:'남은 시간은 일 분' }, review:formData, legacy:JSON.stringify(formData),
        }));
        localStorage.setItem('postcard.mock.order.legacy', JSON.stringify({ fingerprint:JSON.stringify(formData) }));
        localStorage.setItem('postcard.mock.pending-order.legacy', JSON.stringify(formData));
        sessionStorage.setItem('postcard.mock.checkout', JSON.stringify({ fingerprint:JSON.stringify(formData) }));
    }, day);
    await page.goto('/write/');
    await expect(page.locator('[name="message"]')).toHaveValue('남은 시간은 일 분');
    const after = await snapshot(page);
    assert.doesNotMatch(JSON.stringify(after), /이전이름|01012341234|오래된 본문|fingerprint/);
    assert.deepEqual(Object.keys(JSON.parse(after.persistent['postcard.mock.draft.recent'])).sort(),
        ['id','message','revision','updated']);
    await page.reload();
    await expect(page.locator('[name="message"]')).toHaveValue('남은 시간은 일 분');
    await page.clock.fastForward(61_000);
    await expect(page.getByRole('button', { name:'터치해서 엽서 작성하기' })).toBeVisible();
    assert.ok(!JSON.stringify(await snapshot(page)).includes('남은 시간은 일 분'));
    assert.deepEqual(requests, []);
});

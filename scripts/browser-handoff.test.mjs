import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { createHandoff, instagramOS, readHandoff } from '../mock/handoff.mjs';

const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15';
const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36';
const instagramIOS = iphone + ' Mobile/15E148 Instagram 370.0.0.0 (iPhone)';
const instagramAndroid = android + ' Version/4.0 Chrome/133.0 Mobile Safari/537.36 Instagram 370.0.0 Android';
const safari = iphone + ' Version/18.4 Mobile/15E148 Safari/604.1';
const chrome = android + ' Chrome/133.0 Mobile Safari/537.36';
const campaign = {
    utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: '겨울 엽서', utm_content: 'orange-a',
    utm_term: 'card', campaign_id: '120123456789012345', adset_id: '123456', ad_id: '789012', placement: 'Instagram_Stories',
};
const query = new URLSearchParams({ ...campaign, order: 'private', fbclid: 'private', phone: 'private',
    token: 'private', redirect: 'https://example.invalid/', utm_id: '010-0000-0000', channel: 'a@b.com' });
const ctas = { top: '#hero-cta-button', bottom: 'a.postcard-cta', sticky: 'a.postcard-stamp' };

async function environment(t, engine) {
    const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:' });
    const errors = [];
    let browser;
    t.after(async () => {
        // Stop page requests before the fixture closes its open HTTP connections.
        try { await browser?.close(); } finally { await shop.close(); }
        assert.deepEqual(errors, []);
    });
    const origin = 'http://127.0.0.1:' + shop.port;
    browser = await engine.launch();
    async function device(userAgent, width = 390) {
        const page = await browser.newPage({ userAgent, viewport: { width, height: 760 }, isMobile: true, hasTouch: true });
        page.setDefaultTimeout(5000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', entry => {
            if (['warning', 'error'].includes(entry.type())) errors.push([entry.location().url.split('?')[0], entry.text()]);
        });
        await page.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            if (route.request().resourceType() === 'stylesheet') return route.fulfill({ contentType: 'text/css', body: '' });
            return route.abort();
        });
        await page.addInitScript(() => {
            window.journey = [];
            window.addEventListener('postcard:journey', event => window.journey.push(event.detail));
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
                writeText: async value => { window.copied = value; },
            } });
            const click = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
                if (this.protocol === 'intent:') window.attempted = this.href;
                else click.call(this);
            };
        });
        return page;
    }
    return { device, origin, home: origin + '/?' + query + '#private' };
}

async function prompt(page, home, position) {
    await page.goto(home);
    await expect(page).toHaveTitle('오렌지포스트카드');
    const dialog = page.getByRole('dialog', { name: '오른쪽 위 더보기를 누르고 외부 브라우저에서 열기를 선택해 주세요.' });
    await expect(dialog).toHaveCount(0);
    if (position === 'top') {
        // Exercise the fully visible hero, including the delayed fade-in of its black button.
        await page.locator('#hero-content').evaluate(root => {
            for (const animation of root.getAnimations({ subtree: true })) animation.finish();
        });
        await expect(page.locator('#hero-btn-wrap')).toHaveCSS('opacity', '1');
    }
    if (position === 'sticky') await page.evaluate(() => scrollTo(0, 200));
    await page.locator(ctas[position]).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading')).toBeFocused();
    await expect(page.locator('#home-menu-toggle')).toBeHidden();
    await expect(page.locator('#sticky-cta')).toBeHidden();
    await expect(page.locator('#hero-bg-photo')).toBeVisible();
    await expect(page.locator('#hero-content')).toHaveCSS('visibility', 'hidden');
    await expect(page.locator(ctas.bottom).locator('..')).toHaveCSS('visibility', 'hidden');
    await expect(page.locator(ctas.top)).toBeHidden();
    await expect(page.locator(ctas.bottom)).toBeHidden();
    await expect(dialog).toHaveAccessibleDescription('더 안정적인 작성과 결제를 위해 추천해요.');
    await expect(dialog.getByRole('heading')).toHaveText('오른쪽 위 ⋯를 누르고 외부 브라우저에서 열기를 선택해 주세요.');
    await expect(dialog.getByRole('button')).toHaveCount(3);
    await expect(dialog.getByRole('button', { name: '닫기' })).toBeVisible();
    await expect(dialog.getByText('여기서 계속 작성하기')).toBeVisible();
    await expect(dialog.getByText('작성 링크 복사하기')).toBeVisible();
    assert.doesNotMatch(await dialog.innerText(), /Safari|Chrome|Intent/);
    assert.equal(await page.evaluate(() => window.attempted), undefined);
    const menu = new URL(page.url());
    assert.equal(menu.pathname, '/');
    assert.doesNotMatch(menu.href, /private|token|redirect|fbclid|phone|order|channel|utm_id/);
    for (const [key, value] of Object.entries(campaign)) assert.equal(menu.searchParams.get(key), value);
    assert.deepEqual(readHandoff(menu), {
        handoff_id: await page.evaluate(() => window.journey[0].properties.handoff_id), cta_position: position,
    });
    assert.deepEqual(await page.evaluate(() => window.journey.map(item => item.name)), ['inapp_prompt_viewed']);
    assert.equal(await page.evaluate(() => window.journey[0].properties.cta_position), position);
    return dialog;
}

function checkTransfer(href, origin, position) {
    const url = new URL(href);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, '/write/');
    assert.equal(url.hash, '');
    assert.equal(url.searchParams.get('entry_source'), 'instagram');
    for (const [key, value] of Object.entries(campaign)) assert.equal(url.searchParams.get(key), value);
    assert.equal(readHandoff(url).cta_position, position);
    assert.doesNotMatch(href, /private|token|redirect|fbclid|phone|order|channel|utm_id/);
    return url.searchParams.get('handoff_id');
}

test('광고 출처만으로 인앱을 추정하지 않고 만료·변조된 전환 표시는 무시한다', () => {
    for (const ua of [safari, chrome, 'Instagram 1.0', iphone + ' KAKAOTALK/1.0', android + ' InstagramLink']) {
        assert.equal(instagramOS(ua), null);
    }
    const url = createHandoff(new URL('https://example.invalid/?utm_source=instagram'), 'top');
    assert.ok(readHandoff(url));
    for (const [key, value] of [['handoff_id', 'not-a-key'], ['cta_position', 'token'],
        ['handoff_at', Date.now() - 900001], ['handoff_at', Date.now() + 60000]]) {
        const modified = new URL(url);
        modified.searchParams.set(key, value);
        assert.equal(readHandoff(modified), null);
    }
});

for (const [label, engine, ua] of [['iPhone', webkit, instagramIOS], ['Android', chromium, instagramAndroid]]) {
    test(label + ' 세 CTA는 한 번만 안내하고 닫기, 포커스 복귀, 새로고침과 인앱 계속 작성을 지원한다', async t => {
        const { device, home, origin } = await environment(t, engine);
        for (const [position, action] of [['top', 'escape'], ['bottom', 'button'], ['sticky', 'button'], ['bottom', 'continue']]) {
            const page = await device(ua, 375);
            const dialog = await prompt(page, home, position);
            if (action === 'continue') {
                const next = page.waitForURL(origin + '/write/');
                await dialog.getByText('여기서 계속 작성하기').click();
                await next;
                await expect(page.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
            } else {
                const scroll = await page.evaluate(() => scrollY);
                if (action === 'escape') await page.keyboard.press('Escape');
                else await dialog.getByRole('button', { name: '닫기' }).click();
                await expect(dialog).toHaveCount(0);
                assert.equal(page.url(), home);
                await expect(page.locator(ctas[position])).toBeFocused();
                await expect(page.locator('#home-menu-toggle')).toBeVisible();
                await expect(page.locator(ctas.top)).toBeVisible();
                await expect(page.locator(ctas.bottom)).toBeVisible();
                assert.equal(await page.evaluate(() => scrollY), scroll);
                if (position === 'sticky') {
                    await expect(page.locator('#sticky-cta')).toBeVisible();
                    assert.equal(await page.evaluate(() => scrollY), 200);
                }
                const method = await page.evaluate(() => window.journey.at(-1).properties.close_method);
                assert.equal(method, action);
                await page.reload();
                await page.locator(ctas.top).click();
                await expect(page).toHaveURL(origin + '/write/');
            }
            await page.close();
        }
    });
}

test('iPhone 메뉴와 링크 복사는 안전한 캠페인만 유지하고 Safari에 도착한 같은 ID는 한 번만 연결한다', async t => {
    const { device, home, origin } = await environment(t, webkit);
    const page = await device(instagramIOS);
    const dialog = await prompt(page, home, 'top');
    const arrow = dialog.locator('#browser-arrow');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(arrow).toHaveCSS('animation-iteration-count', '2');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(arrow).toHaveCSS('animation-name', 'none');
    for (const [width, height] of [[320, 550], [375, 650], [390, 760], [395, 650], [430, 900], [667, 320]]) {
        await page.setViewportSize({ width, height });
        await expect.poll(() => dialog.boundingBox()).toEqual({ x: 0, y: 0, width, height });
        const tip = await arrow.boundingBox();
        assert.ok(tip.y < 16 && tip.x + tip.width >= width - 24);
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
        await expect(dialog.getByText('작성 링크 복사하기')).toBeInViewport({ ratio: 1 });
    }
    const menu = page.url();
    assert.doesNotMatch(menu, /private/);
    await dialog.getByText('작성 링크 복사하기').click();
    await expect(dialog.getByRole('status')).toContainText('복사했어요');
    const link = await page.evaluate(() => window.copied);
    const id = checkTransfer(link, origin, 'top');
    const events = await page.evaluate(() => window.journey);
    assert.deepEqual(events.map(e => e.name), ['inapp_prompt_viewed', 'external_open_attempted', 'external_link_copied']);
    assert.deepEqual(events.slice(1).map(e => e.properties.method), ['copy', 'copy']);
    assert.ok(events.every(e => e.properties.handoff_id === id));
    assert.equal(new URL(menu).search, new URL(link).search);
    assert.doesNotMatch(JSON.stringify(events), /private|https?:|utm_|010-|@/);
    await dialog.getByRole('button', { name: '닫기' }).click();
    assert.equal(page.url(), home);
    const external = await device(safari);
    await external.goto(menu);
    await expect(external.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
    const arrived = await external.evaluate(() => window.journey);
    assert.deepEqual(arrived, [{ name: 'external_browser_arrived',
        properties: { handoff_id: id, cta_position: 'top', previous_context: 'instagram', current_context: 'safari' } }]);
    assert.equal(new URL(external.url()).pathname, '/write/');
    assert.doesNotMatch(external.url(), /handoff_|cta_position/);
    for (const [key, value] of Object.entries(campaign)) assert.equal(new URL(external.url()).searchParams.get(key), value);
    await external.goto(link);
    assert.deepEqual(await external.evaluate(() => window.journey), []);
    await external.reload();
    assert.deepEqual(await external.evaluate(() => window.journey), []);
});

test('Android에서 Intent 없이 복사 거부 시 직접 선택과 계속 작성을 제공한다', async t => {
    const { device, home, origin } = await environment(t, chromium);
    const page = await device(instagramAndroid, 320);
    const dialog = await prompt(page, home, 'sticky');
    await page.setViewportSize({ width: 568, height: 280 });
    assert.ok(await dialog.evaluate(el => el.scrollHeight > el.clientHeight));
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('Denied'); }; });
    await dialog.getByText('작성 링크 복사하기').click();
    const field = dialog.getByRole('textbox', { name: '복사할 작성 링크' });
    await expect(field).toBeFocused();
    const link = await field.inputValue();
    const id = checkTransfer(link, origin, 'sticky');
    assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, link.length]);
    assert.equal(new URL(page.url()).search, new URL(link).search);
    assert.equal(await page.evaluate(() => window.attempted), undefined);
    await expect(field).toBeInViewport();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    const events = await page.evaluate(() => window.journey);
    assert.deepEqual(events.map(e => e.name), ['inapp_prompt_viewed', 'external_open_attempted']);
    assert.equal(events[1].properties.method, 'copy');
    const external = await device(chrome);
    await external.goto(link);
    await expect(external.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
    assert.deepEqual(await external.evaluate(() => window.journey), [{ name: 'external_browser_arrived',
        properties: { handoff_id: id, cta_position: 'sticky', previous_context: 'instagram', current_context: 'chrome' } }]);
    await page.evaluate(() => {
        window.addEventListener('postcard:journey', event => { sessionStorage.setItem('lastEvent', event.detail.name); });
    });
    await dialog.getByText('여기서 계속 작성하기').click();
    await expect(page).toHaveURL(origin + '/write/');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('lastEvent')), 'inapp_continue_selected');
});

test('일반 브라우저와 기존 작성자는 바로 작성하고 불명확한 재진입은 전환으로 세지 않는다', async t => {
    const { device, home, origin } = await environment(t, chromium);
    for (const ua of [chrome, safari, iphone + ' KAKAOTALK/1.0', android]) {
        const page = await device(ua);
        await page.goto(home);
        await page.locator(ctas.top).click();
        await expect(page).toHaveURL(origin + '/write/');
        await expect(page.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
        await page.close();
    }
    for (const ua of [instagramAndroid, android + ' Version/4.0 Chrome/123.0 Mobile Safari/537.36', iphone + ' KAKAOTALK/1.0', android]) {
        const page = await device(ua);
        const link = createHandoff(new URL(home), 'top');
        await page.goto(link.href);
        await expect(page.getByRole('button', { name: '터치해서 엽서 작성하기' })).toBeVisible();
        assert.deepEqual(await page.evaluate(() => window.journey), []);
        await page.close();
    }
    const author = await device(instagramAndroid);
    await author.goto(origin + '/write/');
    await author.getByRole('button', { name: '터치해서 엽서 작성하기' }).click();
    await author.getByRole('textbox', { name: '엽서 본문' }).fill('이어서 쓰는 중');
    await author.goto(home);
    await author.locator(ctas.top).click();
    await expect(author).toHaveURL(origin + '/write/');
    await expect(author.getByRole('textbox', { name: '엽서 본문' })).toHaveValue('이어서 쓰는 중');
});

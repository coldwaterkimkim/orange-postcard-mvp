import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { screenEvent } from '../server/analytics.mjs';
import { sanitizeEvent } from '../mock/analytics-schema.mjs';

const orderKey = randomUUID(), shareKey = randomUUID(), inquiryKey = randomUUID(), orderId = randomUUID();
const owner = 'b'.repeat(64), recipient = 'c'.repeat(64);
const secret = /Canary|01000009999|01000008888|https?:|김비밀|이비밀|비밀|1234567890abcdef|주문용원문/;
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });

async function fixture(t, initialStatus = 'pending') {
    const shop = await start({ host: '127.0.0.1', filename: ':memory:', port: 0 });
    t.after(() => shop.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const origin = 'http://127.0.0.1:' + shop.port;
    const events = [], errors = [], checkouts = [], addresses = [];
    let status = initialStatus, registered = false, addressError = false, verified = false;
    const select = name => events.filter(e => e.event === name);
    const count = name => select(name).length;
    async function device(options = {}) {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, ...options });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        page.on('pageerror', error => errors.push(error.message));
        await context.route('**/*', async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.hostname === '127.0.0.1' && url.origin !== origin && url.pathname === '/build/mock-postcode.html') {
                return route.fulfill({ contentType: 'text/html', body: `<button id="select">선택</button><button id="error">오류</button>
                    <script>document.addEventListener('click', e => parent.postMessage({ channel: 'postcard-postcode',
                        type: e.target.id, postcode: '01234', baseAddress: 'CanaryResult' }, '${origin}'))</script>` });
            }
            if (url.origin !== origin) return route.abort();
            const path = url.pathname;
            // Use the built client and CSP. Substitute only the opt-in and the
            // independent telemetry team's server contract with synthetic data.
            if (request.isNavigationRequest()) {
                const response = await route.fetch();
                const html = (await response.text()).replace(/<meta name="postcard-analytics"[^>]*>/g, '')
                    .replace('</head>', '<meta name="postcard-analytics" content="test"></head>');
                return route.fulfill({ response, body: html });
            }
            if (!path.startsWith('/api/')) return route.continue();
            const data = request.postDataJSON();
            if (path === '/api/analytics') {
                events.push(data);
                return route.fulfill({ status: 503 }); // Collection outages never block checkout.
            }
            const result = json => route.fulfill({ json });
            if (path === '/api/orders') {
                checkouts.push(data.analytics);
                status = 'pending';
                return result({ orderId, ownerToken: owner, checkoutUrl: '/pay/' });
            }
            if (path === '/api/lookup/order' && !verified) return route.fulfill({ status: 401 });
            if (path === '/api/order' || path === '/api/lookup/order') return result({ orderId, status, analyticsKey: orderKey, shareKey, amount: 3900,
                addressRegistered: registered, receiverName: '김비밀', senderName: '이비밀', shareToken: recipient });
            if (path === '/api/mock-payment') {
                status = data.outcome === 'approve' ? 'paid' : 'failed';
                return result({ status });
            }
            if (path.endsWith('/order/gift-message')) return result({ giftMessage: data });
            if (path.endsWith('/order/recipient-link-copied')) return result({ recipientLinkCopied: true });
            if (path === '/api/address' && data) {
                addresses.push(data);
                if (!addressError) { addressError = true; return route.fulfill({ status: 409 }); }
                registered = true;
            }
            if (['/api/address', '/api/gift-address'].includes(path)) return result({ registered, analyticsKey: orderKey, shareKey, senderName: '이비밀' });
            if (path === '/api/lookup/orders' || path === '/api/lookup/inquiry-orders') {
                if (!verified) return route.fulfill({ status: 401 });
                return result({ orders: [] });
            }
            if (path === '/api/lookup/start') return result({ challengeId: 'CanaryChallenge' });
            if (path === '/api/lookup/verify') { verified = true; return result({ ok: true }); }
            if (path === '/api/lookup/inquiries/CanaryInquiry') return result({ inquiry: {
                analyticsKey: inquiryKey, status: 'answered', body: 'CanaryQuestion', createdAt: new Date().toISOString(),
                reply: { createdAt: new Date().toISOString(), body: 'CanaryAnswer' },
            } });
            if (path === '/api/lookup/inquiries') return result({ inquiries: [] });
            return route.fulfill({ status: 404 });
        });
        return page;
    }
    t.after(async () => {
        assert.deepEqual(errors, []);
        assert.equal(new Set(events.map(e => e.uuid)).size, events.length);
        for (const data of events) {
            assert.deepEqual((await screenEvent(data)).properties, data.properties);
            assert.deepEqual(data.properties, sanitizeEvent(data.event, data.properties));
            const body = JSON.stringify(data);
            assert.doesNotMatch(body, secret);
            for (const privateValue of [owner, recipient, orderId]) assert.ok(!body.includes(privateValue));
            assert.equal(data.properties.environment, 'test');
            assert.equal(data.properties.traffic_type, 'automation');
        }
    });
    return { origin, device, events, select, count, checkouts, addresses, signIn: () => { verified = true; } };
}

test('home exposure, scroll and gestures, menu, CTA, and unrelated events', async t => {
    const { origin, device, count, select } = await fixture(t);
    const page = await device();
    await page.goto(origin + '/?utm_source=ig&ad_id=120000000000000000&placement=Instagram_Feed&other=Canary');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.ok((await page.title()).length);
    await expect(page.locator('#hero-cta-button')).toBeVisible();
    assert.ok((await page.screenshot()).length > 1000);
    await expect.poll(() => count('section_viewed')).toBeGreaterThan(0);
    assert.equal(count('carousel_interacted'), 0);
    assert.equal(select('landing_viewed')[0].properties.placement, 'instagram_feed');
    await page.locator('#home-menu-toggle').click();
    await page.locator('#home-menu-close').click();
    await page.keyboard.press('End');
    await expect.poll(() => select('scroll_depth_reached').some(e => e.properties.depth === 100)).toBe(true);
    await page.locator('.peeking-carousel').press('ArrowRight');
    await page.locator('.peeking-carousel').scrollIntoViewIfNeeded();
    await page.locator('.peeking-carousel').click();
    await page.locator('#hero-cta-button').scrollIntoViewIfNeeded();
    await expect.poll(() => count('cta_viewed')).toBe(3);
    await page.keyboard.press('End');
    await expect.poll(() => count('carousel_interacted')).toBe(2);
    assert.equal(count('scroll_depth_reached'), 5);
    assert.equal(count('menu_opened'), 1);
    assert.ok(count('section_engaged') >= 1);
    await page.evaluate(() => {
        for (const name of ['payment_succeeded', 'landing_viewed']) {
            window.dispatchEvent(new CustomEvent('postcard:journey', { detail: { name } }));
        }
    });
    await page.locator('#home-menu-toggle').click();
    await page.locator('#home-menu-links a[href="/my-postcards/"]').click();
    await expect.poll(() => count('my_postcards_viewed')).toBe(1);
    assert.equal(count('menu_item_clicked'), 1);
    assert.equal(select('my_postcards_viewed')[0].properties.source, 'menu');
    assert.equal(count('landing_viewed'), 1);
    assert.equal(count('payment_succeeded'), 0);
});

test('handoff connects the Instagram prompt to a separate Safari arrival without an inferred menu choice', async t => {
    const { origin, device, count, select } = await fixture(t);
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15';
    const app = await device({ userAgent: iphone + ' Mobile/15E148 Instagram 370.0' });
    await app.goto(origin + '/?utm_source=ig&other=Canary');
    await app.locator('#hero-cta-button').click();
    await expect.poll(() => count('inapp_prompt_viewed')).toBe(1);
    const menu = new URL(app.url());
    const id = menu.searchParams.get('handoff_id');
    const shown = select('inapp_prompt_viewed')[0].properties;
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(shown.handoff_id, id);
    assert.equal(shown.cta_position, 'top');
    assert.equal(shown.browser_context, 'instagram');
    assert.equal(count('external_browser_arrived'), 0);
    await app.evaluate(id => {
        for (const name of ['inapp_prompt_viewed', 'external_browser_selected', 'external_open_attempted', 'external_browser_arrived']) {
            window.dispatchEvent(new CustomEvent('postcard:journey', {
                detail: { name, properties: { handoff_id: id, method: 'intent', url: 'Canary', token: 'Canary', journey_id: id } },
            }));
        }
    }, id);
    const external = await device({ userAgent: iphone + ' Version/18.4 Mobile/15E148 Safari/604.1' });
    await external.goto(menu.href);
    await expect.poll(() => count('external_browser_arrived')).toBe(1);
    const arrival = select('external_browser_arrived')[0].properties;
    assert.equal(arrival.page, '/write/');
    assert.equal(arrival.handoff_id, id);
    assert.equal(arrival.current_context, 'safari');
    assert.notEqual(arrival.journey_id, shown.journey_id);
    assert.equal(count('inapp_prompt_viewed'), 1);
    assert.equal(count('external_browser_selected'), 0);
    assert.equal(count('external_open_attempted'), 0);
    assert.equal(count('external_link_copied'), 0);

    await app.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } }));
    await button(app, '작성 링크 복사하기').click();
    await expect.poll(() => count('external_link_copied')).toBe(1);
    assert.equal(count('external_open_attempted'), 1);
    assert.equal(select('external_open_attempted')[0].properties.method, 'copy');
    assert.equal(select('external_link_copied')[0].properties.handoff_id, id);
    assert.equal(count('external_browser_arrived'), 1);
});

test('write, restore, edit, failed payment retry, refresh and share across distinct devices despite 503 analytics', async t => {
    const { origin, device, count, select, checkouts, addresses, signIn } = await fixture(t);
    const page = await device();
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });
    });
    await page.goto(origin + '/');
    await page.locator('#hero-cta-button').click();
    await button(page, '터치해서 엽서 작성하기').click();
    assert.equal(count('writing_started'), 0);
    await page.locator('.starter-rail button').first().click();
    await page.locator('textarea[name=message]').fill('주문용원문\nCanary');
    await page.reload();
    await button(page, /이대로 엽서 보내기/).click();
    await page.locator('[name=receiverName]').fill('김비밀');
    await button(page, /다음/).click({ force: true });
    await expect.poll(() => count('validation_failed')).toBe(1);
    await page.locator('[name=receiverPhone]').fill('01000009999');
    await button(page, /다음/).click();
    await page.locator('[name=senderName]').fill('이비밀');
    await page.locator('[name=senderPhone]').fill('01000008888');
    await button(page, /뒤로/).click();
    await button(page, /다음/).click();
    await button(page, /결제하기/).click();
    const dialog = page.getByRole('dialog');
    await button(dialog, '본문 수정').click();
    await dialog.locator('textarea').fill('CanaryMessage');
    await button(dialog, '저장').click();
    await button(dialog, '닫기').click();
    await button(page, /결제하기/).click();
    await button(dialog, /3,900원 결제하기/).click();
    await button(page, '결제 실패').click();
    await button(dialog, /3,900원 결제하기/).click();
    await button(page, '모의 승인').click();
    await expect(page.locator('.paid-order')).toBeVisible();
    assert.equal(checkouts.length, 2);
    const click = select('payment_clicked')[0];
    assert.deepEqual(checkouts[0], { distinct_id: click.distinct_id,
        journey_id: click.properties.journey_id, visit_id: click.properties.visit_id });
    assert.equal(count('writing_started'), 1);
    assert.equal(count('write_cta_clicked'), 1);
    assert.equal(select('writing_started')[0].properties.start_method, 'example');
    assert.equal(select('writing_completed')[0].properties.line_bucket, '2-3');
    assert.equal(select('writing_completed')[0].properties.length_bucket, '1-30');
    assert.equal(count('write_step_back'), 1);
    assert.equal(count('order_review_edited'), 1);
    assert.equal(count('order_review_closed'), 1);
    assert.equal(count('payment_retried'), 1);
    assert.equal(count('payment_window_viewed'), 2);
    assert.equal(count('payment_clicked'), 2);
    assert.notEqual(select('payment_clicked')[1].properties.attempt_id, click.properties.attempt_id);
    for (let i = 0; i < 5; i++) {
        await page.reload();
        await expect(page.locator('.paid-order')).toBeVisible();
        await expect.poll(() => count('paid_order_viewed')).toBe(i + 2);
    }
    assert.equal(count('order_revisited'), 0);
    signIn();
    await page.goto(origin + '/complete/?from=my-postcards#r=' + orderId);
    await expect.poll(() => count('order_revisited')).toBe(1);
    assert.equal(select('order_revisited')[0].properties.source, 'list');
    await button(page, '우편번호 · 주소 검색하기').click();
    await button(dialog, '주소 직접 입력').click();
    await button(dialog, '닫기').click();
    await button(page, /주소 입력 링크 보내기/).click();
    await dialog.locator('[value=address]').click();
    await button(dialog, '다른 방식 고르기').click();
    await dialog.locator('[value=gift-address]').click();
    await button(dialog, '문구 변경').click();
    await dialog.locator('[name=title]').fill('CanaryGift');
    await button(dialog, '취소').click();
    await button(dialog, '문구 변경').click();
    await dialog.locator('[name=title]').fill('CanaryGift');
    await button(dialog, '완료').click();
    await button(dialog, '이 링크 복사하기').click();
    await expect(dialog.locator('.share-copy-success')).toBeVisible();
    await button(dialog, '닫기').click();
    await button(page, /주소 입력 링크 보내기/).click();
    await dialog.locator('[value=address]').click();
    await button(dialog, '이 링크 복사하기').click();
    await expect.poll(() => count('share_link_recopied')).toBe(1);
    assert.equal(count('share_copy_succeeded'), 2);
    assert.equal(count('recipient_link_viewed'), 0);
    assert.equal(count('gift_edit_cancelled'), 1);
    assert.equal(count('gift_edit_completed'), 1);
    assert.equal(count('share_preview_viewed'), 3);
    const bot = await device({ userAgent: 'KakaoTalk-Scrap/1.0' });
    await bot.goto(origin + '/gift-address/#' + recipient);
    await expect(bot.locator('.recipient-screen')).toBeVisible();
    assert.equal(count('recipient_link_viewed'), 0);
    const other = await device({ viewport: { width: 1200, height: 900 } });
    await other.goto(origin + '/gift-address/#' + recipient);
    await expect.poll(() => count('recipient_link_viewed')).toBe(1);
    const link = select('recipient_link_viewed')[0];
    assert.notEqual(link.distinct_id, click.distinct_id);
    assert.equal(link.properties.order_key, orderKey);
    assert.equal(link.properties.share_key, shareKey);
    assert.equal(link.properties.share_key, select('share_copy_succeeded')[0].properties.share_key);
    assert.equal(count('recipient_interacted'), 0);
    await button(other, '주소 직접 입력').click();
    await other.locator('#postcode').fill('01234');
    await other.locator('#baseAddress').fill('CanaryAddress');
    await other.locator('#detailAddress').fill('CanaryDetail');
    await button(other, '주소 등록하기').click();
    await expect(other.locator('.error')).toBeVisible();
    await button(other, '주소 등록하기').click();
    await expect(other.locator('.address-finish')).toBeVisible();
    assert.equal(count('address_submit_failed'), 1);
    assert.equal(count('address_submit_attempted'), 2);
    assert.equal(addresses[0].analytics.share_mode, 'gift');
    assert.equal(addresses[0].analytics.method, 'manual');
    assert.equal(addresses[0].analytics.distinct_id, link.distinct_id);
    assert.equal(addresses[0].submissionId, addresses[1].submissionId);
    assert.equal(count('recipient_interacted'), 1);
    for (const event of ['payment_succeeded', 'payment_failed', 'order_created', 'address_registered', 'shipment_registered']) {
        assert.equal(count(event), 0);
    }
});

test('lookup SMS, verification, polling, and inquiry answer do not transmit the locator, OTP or text', async t => {
    const { origin, device, select, count } = await fixture(t, 'paid');
    const page = await device();
    await page.goto(origin + '/my-postcards/#r=' + orderId);
    await page.locator('#lookup-name').fill('김비밀');
    await page.locator('#lookup-phone').fill('01000009999');
    await button(page, '인증번호 받기').click();
    await button(page, '인증번호 다시 받기').click();
    await page.locator('#lookup-code').fill('098765');
    await button(page, '인증하고 내 엽서 보기').click();
    await expect(page.locator('.paid-order')).toBeVisible();
    await expect.poll(() => count('order_revisited')).toBe(1);
    assert.equal(select('order_revisited')[0].properties.source, 'sms');
    assert.equal(count('verified_session_reused'), 0);
    await page.getByRole('link', { name: '목록으로 돌아가기' }).click();
    await button(page, '새로고침').click();
    await expect.poll(() => count('order_list_viewed')).toBe(1);
    assert.equal(count('verified_session_reused'), 1);
    assert.equal(count('sms_link_opened'), 1);
    assert.equal(count('verification_started'), 1);
    assert.equal(count('verification_resent'), 1);
    await page.goto(origin + '/inquiries/#new');
    await page.locator('#inquiry-body').fill('CanaryQuestion');
    await page.locator('#inquiry-body').fill('CanaryQuestion2');
    await page.goto(origin + '/inquiries/?via=sms#CanaryInquiry');
    await expect(page.locator('.inquiry-reply')).toBeVisible();
    await page.reload();
    await expect(page.locator('.inquiry-reply')).toBeVisible();
    assert.equal(count('inquiry_started'), 1);
    assert.equal(select('sms_link_opened').filter(e => e.properties.message_kind === 'reply').length, 1);
    assert.equal(count('inquiry_answer_viewed'), 1);
    assert.equal(select('inquiry_answer_viewed')[0].properties.inquiry_key, inquiryKey);
    assert.doesNotMatch(JSON.stringify(select('verification_started')), /098765/);
});

test('address search success, fallback and denied clipboard are different observations', async t => {
    const { origin, device, count, select } = await fixture(t, 'paid');
    const page = await device();
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error('CanaryDenied'); } } });
        document.execCommand = () => false;
    });
    await page.addInitScript(token => sessionStorage.setItem('postcard.mock.order-access', token), owner);
    await page.goto(origin + '/complete/');
    await button(page, '우편번호 · 주소 검색하기').click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('#address-search-button').click();
    await page.frameLocator('.postcode-frame').locator('#select').click();
    await expect(dialog.locator('#detailAddress')).toBeFocused();
    await dialog.locator('#address-search-button').click();
    await page.frameLocator('.postcode-frame').locator('#error').click();
    await expect(dialog.locator('input#postcode')).toBeVisible();
    await button(dialog, '닫기').click();
    assert.equal(count('address_search_started'), 2);
    assert.equal(count('address_search_selected'), 1);
    assert.equal(count('address_search_failed'), 1);
    assert.equal(count('address_manual_selected'), 0);
    assert.equal(select('address_modal_closed')[0].properties.last_step, 'manual');
    await button(page, /주소 입력 링크 보내기/).click();
    await dialog.locator('[value=address]').click();
    await button(dialog, '이 링크 복사하기').click();
    await expect(dialog.locator('.link-field')).toBeVisible();
    await expect.poll(() => count('share_copy_failed')).toBe(1);
    assert.equal(count('share_copy_succeeded'), 0);
    assert.equal(count('recipient_link_viewed'), 0);
});

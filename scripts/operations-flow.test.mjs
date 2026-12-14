import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { draft } from '../server/tests/helpers.mjs';

test('a narrow operator screen opens the filtered order, returns to the summary and controls SMS', async t => {
    const password = 'synthetic-only-operations';
    const shop = await start({host:'127.0.0.1',port:0,filename:':memory:',adminPassword:password});
    t.after(() => shop.close());
    const origin = 'http://127.0.0.1:' + shop.port;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ baseURL: origin, viewport: { width: 360, height: 780 } });
    await page.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
    const post = async (path, data, token) => {
        const res = await page.request.post('/api/'+path, { headers: {Origin:origin,
            ...(token && {Authorization:'Bearer '+token})}, data });
        assert.equal(res.status(),200);
        return res.json();
    };
    const order = await post('orders', draft());
    await post('mock-payment', {outcome:'approve'},order.ownerToken);
    await post('inquiries', {requestId:crypto.randomUUID(),senderName:'테스트',senderPhone:'01000000000',body:'접수했나요?'});
    await page.clock.install();
    await page.goto('/admin/');
    await page.locator('input[type=password]').fill(password);
    const click = name => page.getByRole('button',{name}).click({timeout:4000});
    await click('로그인');
    await page.getByRole('tab',{name:'운영 현황'}).click();
    await expect(page.getByText('아직 발송하지 못한 엽서')).toContainText('1장');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
    await click(/주소 대기.*1건/);
    await click(/엽서.*주소 대기/);
    await expect(page.getByRole('heading',{ name:'주문 상세' })).toBeVisible();
    await click('목록으로');
    await click('현황으로');
    await click(/미답변 문의.*1건/);
    await click(/문의번호 끝/);
    await expect(page.getByText('접수했나요?')).toBeVisible();
    await click('목록으로');
    await click('현황으로');
    await page.getByText(/문자 발송 중지·재개/).click();
    await click(/인증번호.*중지/);
    await expect(page.getByText('발송 중지 중 · 인증번호')).toBeVisible();
    await click(/인증번호.*재개/);
    await expect(page.getByText('발송 중지 중 · 인증번호')).toHaveCount(0);
    await page.setViewportSize({width:1120,height:940});
    await page.getByText(/문자 발송 중지·재개/).click();
    await expect(page.getByRole('heading',{name:'오늘의 주문'})).toBeVisible();
    await click(/주소 대기.*1건/);
    await click(/엽서.*주소 대기/);
    const detail = page.getByRole('heading',{ name:'주문 상세' });
    await expect(detail).toBeVisible();
    await page.context().clearCookies();
    await page.clock.fastForward(31_000);
    await expect(page.locator('input[type=password]')).toBeVisible();
    await expect(detail).toHaveCount(0);
});

test('운영 현황에서 결제 확인과 발송 지연 목록을 열고 주문 상세로 이동한다', async t => {
    const password = 'synthetic-attention';
    let now = Date.parse('2026-12-14T12:00:00+09:00');
    const shop = await start({ host:'127.0.0.1', port:0, filename:':memory:', adminPassword:password, clock:() => now });
    t.after(() => shop.close());
    const origin = 'http://127.0.0.1:' + shop.port;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ baseURL:origin, viewport:{ width:360, height:780 } });
    const post = async (path, data, token) => {
        const res = await page.request.post('/api/' + path, { data, headers:{
            Origin:origin, ...(token && { Authorization:'Bearer ' + token }),
        } });
        assert.equal(res.status(), 200, path);
        return res.json();
    };
    const order = await post('orders', draft());
    await post('mock-payment', { outcome:'approve' }, order.ownerToken);
    await post('address', { postcode:'12345', baseAddress:'가상로', detailAddress:'' }, order.ownerToken);
    await post('admin/login', { password });
    await post('admin/orders/' + order.orderId + '/produce', {});
    now += 24 * 3600000;
    await post('admin/login', { password });
    // Supply only the PayApp projection, which exists exclusively in PostgreSQL.
    const attempts = [];
    for (const stage of ['payment_issuing','payment_waiting']) {
        const { orderId } = await post('orders', draft());
        attempts.push({ id:orderId, type:'order', stage, createdAt:new Date(now - 900000).toISOString(), amount:3900 });
    }
    await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname !== '/api/admin/operations') return route.continue();
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        const json = await response.json();
        if (req.method() === 'GET') json.counts.payment_review = attempts.length;
        else if (req.postDataJSON().filter === 'payment_review') json.items = attempts;
        await route.fulfill({ response, json });
    });
    await page.goto('/admin/');
    const click = name => page.getByRole('button', { name }).click({ timeout:4000 });
    await page.getByRole('tab', { name:'운영 현황' }).click({ timeout:4000 });
    await click(/결제 확인 필요.*15분 이상.*2건/);
    await expect(page.getByText(/페이앱 거래 내역/)).toBeVisible();
    await expect(page.getByRole('button', { name:/결제 통보 대기/ })).toBeVisible();
    await click(/결제창 발급 중/);
    await expect(page.getByText(attempts[0].id)).toBeVisible();
    await click('목록으로');
    await click('현황으로');
    await click(/발송 지연.*24시간 이상.*1건/);
    await expect(page.getByText(/우편 접수 여부/)).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await click(/엽서.*발송 지연.*제작 완료/);
    await expect(page.getByText(order.orderId)).toBeVisible();
    await expect(page.getByRole('button', { name:'발송 등록', exact:true })).toBeVisible();
});

test('관리자 알림의 여섯 경로는 인증 후에만 열리고 그 외 경로는 주문 관리로 진입한다', async t => {
    const password = 'synthetic-only-admin-alert';
    const shop = await start({ host:'127.0.0.1', port:0, filename:':memory:', adminPassword:password });
    t.after(() => shop.close());
    const origin = 'http://127.0.0.1:' + shop.port;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ baseURL:origin, viewport:{ width:360, height:780 } });
    await page.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
    const reads = [];
    page.on('request', req => {
        const path = new URL(req.url()).pathname;
        if (path === '/api/admin/operations' || path === '/api/admin/inquiries') {
            reads.push(req.method() === 'POST' ? req.postDataJSON() : path);
        }
    });
    const filters = [
        ['payment_review', '결제 확인 필요'], ['ship_late', '발송 지연'],
        ['produce', '제작할 엽서'], ['today', '신규 결제'],
    ];
    const login = async () => {
        await page.locator('input[type=password]').fill(password, { timeout:4000 });
        await page.getByRole('button', { name:'로그인' }).click({ timeout:4000 });
    };
    const dashboard = page.getByText('아직 발송하지 못한 엽서');
    for (const [filter, label] of filters) {
        await page.goto('/admin/#operations/' + filter);
        if (filter === 'payment_review') {
            await expect(page.locator('input[type=password]')).toBeVisible();
            assert.deepEqual(reads, []);
            await login();
        }
        await expect(page.getByRole('heading', { name:label + ' 0건' })).toBeVisible();
        await expect(page.getByText('이 조건에 해당하는 기록이 없습니다.')).toBeVisible();
    }
    await page.getByRole('tab', { name:'주문 관리' }).click();
    await page.getByRole('tab', { name:'운영 현황' }).click();
    await expect(dashboard).toBeVisible();
    await page.context().clearCookies();
    assert.deepEqual(reads.filter(read => typeof read === 'object'), filters.map(([filter]) => ({ filter, offset:0 })));
    reads.length = 0;
    await page.goto('/admin/#inquiries');
    await expect(page.locator('input[type=password]')).toBeVisible();
    assert.deepEqual(reads, []);
    await login();
    await expect(page.getByRole('region', { name:'문의 목록' })).toBeVisible();
    await page.goto('/admin/#operations');
    await expect(dashboard).toBeVisible();
    reads.length = 0;
    for (const fragment of ['#operations/held', '#operations/today?offset=25', '#__proto__', '']) {
        await page.goto('about:blank');
        await page.goto('/admin/' + fragment);
        await expect(page.getByRole('tab', { name:'주문 관리' })).toHaveAttribute('aria-selected', 'true');
    }
    assert.deepEqual(reads, []);
});

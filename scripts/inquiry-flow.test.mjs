import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { draft } from '../server/tests/helpers.mjs';

async function inquiryShop(t, engine) {
  const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:' });
  t.after(() => shop.close());
  const origin = 'http://127.0.0.1:' + shop.port;
  const browser = await engine.launch();
  t.after(() => browser.close());
  async function customer() {
    const ctx = await browser.newContext({ baseURL: origin, viewport: { width: 375, height: 812 } });
    await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    return ctx;
  }
  return { origin, customer };
}

async function post(ctx, origin, url, data, token) {
  const response = await ctx.request.post(url, {
    headers: { Origin: origin, ...(token && { Authorization: 'Bearer ' + token }) }, data,
  });
  assert.equal(response.status(), 200, url);
  return response.json();
}

async function otp(ctx, phone) {
  const res = await ctx.request.get('/api/inbox');
  assert.equal(res.status(), 200);
  const { messages } = await res.json();
  const code = messages.find(row => row.type === 'lookup-code' && row.phone === phone)?.text.match(/\b\d{6}\b/)?.[0];
  assert.ok(code, '해당 전화번호의 개발용 인증번호가 있어야 한다');
  return code;
}

async function verifyForm(page, sender) {
  await page.getByRole('textbox', { name: /이름/ }).fill(sender.senderName);
  await page.getByRole('textbox', { name: /휴대전화|휴대폰|전화번호/ }).fill(sender.senderPhone);
  await page.getByRole('button', { name: '인증번호 받기', exact: true }).click();
  const code = page.getByRole('textbox', { name: /인증번호/ });
  await expect(code).toBeVisible();
  await code.fill(await otp(page.context(), sender.senderPhone));
  await code.press('Enter');
}

async function ownOrder(ctx, origin, sender, outcome) {
  const order = await post(ctx, origin, '/api/orders', draft({ ...sender, receiverName: outcome === 'approve' ? '선택엽서' : '실패엽서' }));
  await post(ctx, origin, '/api/mock-payment', { outcome }, order.ownerToken);
  return order;
}

test('주문 없는 고객이 문의를 먼저 쓰고 인증한 뒤 내 문의에서 다시 읽는다 (WebKit)', async t => {
  const { customer } = await inquiryShop(t, webkit);
  const ctx = await customer();
  const page = await ctx.newPage();
  const first = '결제 전에도 신청할 수 있나요?';
  const extra = '여기는 상세에서만 읽는 추가 내용입니다.';
  const body = first + '\n' + extra;
  const sender = { senderName: '일반문의', senderPhone: '01000000101' };
  await page.goto('/');
  await page.getByRole('button', { name: '메뉴 열기' }).click();
  await page.getByRole('link', { name: '1:1 문의', exact: true }).click();
  await expect(page.getByRole('heading', { name: '내 문의', exact: true })).toBeVisible();
  await page.getByText('문의 남기기', { exact: true }).click();
  const bodyField = page.getByRole('textbox', { name: /문의 내용/ });
  await bodyField.fill(body);
  const save = page.getByRole('button', { name: /등록/ });
  await save.click();
  await page.getByRole('button', { name: '작성한 문의로 돌아가기' }).click();
  await expect(bodyField).toHaveValue(body);
  await save.click();
  await verifyForm(page, sender);
  await expect(page.locator('.inquiry-detail .inquiry-body')).toHaveText(body);
  const detailPath = '/inquiries/' + new URL(page.url()).hash;
  await page.goto('/inquiries/');
  const item = page.getByRole('link').filter({ hasText: first });
  await expect(item).toContainText('답변 대기');
  const excerpt = await item.innerText();
  await item.click();
  await expect(page.locator('.inquiry-detail .inquiry-body')).toHaveText(body);
  await expect(page.getByRole('textbox', { name: /휴대전화/ })).toHaveCount(0);

  const stranger = await customer();
  const unauthenticated = await stranger.newPage();
  await unauthenticated.goto('/inquiries/');
  await expect(unauthenticated.getByRole('heading', { name: '내 문의', exact: true })).toBeVisible();
  await expect(unauthenticated.getByText(first)).toHaveCount(0);
  await unauthenticated.goto(detailPath);
  await expect(unauthenticated.getByRole('textbox', { name: /이름/ })).toBeVisible();
  await expect(unauthenticated.getByText(first)).toHaveCount(0);
  await verifyForm(unauthenticated, { senderName: '다른사람', senderPhone: '01000000202' });
  await expect(unauthenticated.getByRole('alert')).toBeVisible();
  await expect(unauthenticated.getByText(first)).toHaveCount(0);
  const response = await stranger.request.get('/api/lookup/inquiries/' + detailPath.split('#')[1]);
  assert.ok([403, 404].includes(response.status()));
  assert.equal(excerpt.includes(extra), false, '문의 목록에는 첫 문장만 표시한다');
});

test('주문 상세에서 선택한 엽서를 인증 후 연결하고 유효한 세션으로 실패 주문도 문의한다 (Chromium)', async t => {
  const { origin, customer } = await inquiryShop(t, chromium);
  const ctx = await customer();
  const page = await ctx.newPage();
  await page.goto('/');
  const sender = { senderName: '엽서문의', senderPhone: '01000000303' };
  const paid = await ownOrder(ctx, origin, sender, 'approve');
  const failed = await ownOrder(ctx, origin, sender, 'fail');
  await page.goto('/complete/#' + paid.ownerToken);
  await page.getByRole('link', { name: '이 엽서 문의하기' }).click();
  const field = page.getByRole('textbox', { name: /문의 내용/ });
  const save = page.getByRole('button', { name: /등록/ });
  const linkedBody = '이 엽서를 언제 받아볼 수 있을까요?';
  await expect(page.getByRole('combobox', { name: /관련 엽서/ })).toHaveValue(paid.orderId);
  await field.fill(linkedBody);
  await save.click();
  await verifyForm(page, sender);
  await expect(page.locator('.inquiry-detail .inquiry-body')).toHaveText(linkedBody);
  const id = new URL(page.url()).hash.slice(1);
  const detail = await ctx.request.get('/api/lookup/inquiries/' + id);
  assert.equal((await detail.json()).inquiry.relatedOrder.orderId, paid.orderId);

  await page.goto('/inquiries/#new');
  const select = page.getByRole('combobox', { name: /관련 엽서/ });
  await select.selectOption(failed.orderId);
  const failedBody = '결제에 실패한 주문도 확인 부탁드려요.';
  await field.fill(failedBody);
  await save.click();
  await expect(page.locator('.inquiry-detail .inquiry-body')).toHaveText(failedBody);
  const failedDetail = await ctx.request.get('/api/lookup/inquiries/' + new URL(page.url()).hash.slice(1));
  assert.equal((await failedDetail.json()).inquiry.relatedOrder.orderId, failed.orderId);

  const state = await ctx.request.get('/api/order', { headers: { Authorization: 'Bearer ' + paid.ownerToken } });
  const { shareToken } = await state.json();
  const receiver = await customer();
  for (const token of [shareToken, paid.ownerToken]) {
    const response = await receiver.request.get('/api/lookup/inquiries/' + id, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status(), 401);
    assert.equal((await response.text()).includes(linkedBody), false);
  }
});

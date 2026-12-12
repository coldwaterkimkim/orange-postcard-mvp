import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { draft } from '../server/tests/helpers.mjs';

async function inquiryShop(t, engine, options = {}) {
  const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:', ...options });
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

async function authenticatedCustomer(ctx, origin, sender) {
  const challenge = await post(ctx, origin, '/api/lookup/start', sender);
  await post(ctx, origin, '/api/lookup/verify', { challengeId: challenge.challengeId, code: await otp(ctx, sender.senderPhone) });
}

async function openOperatorInquiries(ctx, password) {
  const page = await ctx.newPage();
  await page.goto('/admin/');
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByRole('tab', { name: '문의 관리' }).click();
  return page;
}

test('비회원은 인증 없이 문의를 접수하고 원할 때 답변 문자를 신청한다 (WebKit)', async t => {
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
  await page.getByLabel('이름', { exact: true }).fill(sender.senderName);
  await page.getByLabel('휴대전화 번호', { exact: true }).fill(sender.senderPhone);
  await page.getByRole('button', { name: /관련 엽서 연결하기/ }).click();
  await page.getByRole('button', { name: '작성한 문의로 돌아가기' }).click();
  await expect(bodyField).toHaveValue(body);
  await expect(page.getByLabel('이름', { exact: true })).toHaveValue(sender.senderName);
  const save = page.getByRole('button', { name: /등록/ });
  await save.click();
  await expect(page.getByRole('heading', { name: '문의가 접수됐어요.' })).toBeVisible();
  await expect(page.getByText(body, { exact: true })).toHaveCount(0);
  assert.equal((await ctx.request.get('/api/lookup/inquiries')).status(), 401);
  const initialInbox = await (await ctx.request.get('/api/inbox')).json();
  assert.equal(initialInbox.messages.length, 0);
  await page.getByRole('button', { name: '답변 문자 받기', exact: true }).click();
  await page.getByRole('button', { name: '인증번호 받기', exact: true }).click();
  const code = page.getByLabel('인증번호', { exact: true });
  await expect(code).toBeVisible();
  await code.fill(await otp(ctx, sender.senderPhone));
  await code.press('Enter');
  await expect(page.getByText('답변 알림 문자를 신청했어요.')).toBeVisible();
  await page.getByRole('link', { name: '1:1 문의', exact: true }).click();
  const item = page.getByRole('link').filter({ hasText: first });
  await expect(item).toContainText('답변 대기');
  const excerpt = await item.innerText();
  await item.click();
  const detailPath = '/inquiries/' + new URL(page.url()).hash;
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

test('관리자가 답변하면 문자가 한 번 기록되고 고객은 유효한 세션이나 재인증으로 같은 답변에 돌아온다', async t => {
  const password = randomUUID();
  let now = Date.now();
  const { customer, origin } = await inquiryShop(t, chromium, { adminPassword: password, clock: () => now });
  const operator = await customer();
  const owner = await customer();
  const sender = { senderName: '회신조회', senderPhone: '01000000404' };
  const order = await ownOrder(owner, origin, sender, 'approve');
  await authenticatedCustomer(owner, origin, sender);
  const question = '제 엽서의 제작 상태를 알고 싶어요.';
  const first = await post(owner, origin, '/api/lookup/inquiries', { requestId: randomUUID(), orderId: order.orderId, body: question });
  now += 60_000;
  const secondQuestion = '다음 엽서는 언제 쓸 수 있나요?';
  await post(owner, origin, '/api/lookup/inquiries', { requestId: randomUUID(), orderId: null, body: secondQuestion });
  await post(owner, origin, '/api/address', { postcode: '04567', baseAddress: '예시로 31', detailAddress: '' }, order.ownerToken);
  const dashboard = await openOperatorInquiries(operator, password);
  const rows = dashboard.getByRole('button').filter({ hasText: /제 엽서의 제작 상태|다음 엽서는 언제/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(question);
  await rows.first().click();
  const reply = '주소를 확인했고 제작을 준비하고 있어요.';
  const inquiry = dashboard.getByRole('region', { name: '문의 상세' });
  await expect(inquiry).toContainText(question);
  await expect(inquiry).toContainText('선택엽서');
  await expect(inquiry).toContainText('제작 단계');
  await dashboard.getByRole('textbox', { name: /답변/ }).fill(reply);
  await dashboard.getByRole('button', { name: '답변 등록', exact: true }).click();
  await expect(dashboard.getByRole('heading', { name: '등록된 답변' })).toBeVisible();

  const mailbox = await owner.newPage();
  await mailbox.goto('/inbox/');
  const notice = '[오렌지포스트카드] 남겨주신 문의에 답변이 등록되었습니다.';
  const message = mailbox.getByRole('listitem').filter({ hasText: notice });
  await expect(message).toHaveCount(1);
  await expect(message).toContainText('010-0000-0404');
  await expect(message).not.toContainText(question);
  await expect(message).not.toContainText(reply);
  const link = message.getByRole('link', { name: '답변 확인하기' });
  const detailLink = new URL(await link.getAttribute('href'), origin);
  assert.equal(detailLink.href, origin + '/inquiries/?via=sms#' + first.id);
  await link.click();
  await expect(mailbox.getByText(reply, { exact: true })).toBeVisible();
  await expect(mailbox).toHaveURL(detailLink.href);
  now += 31 * 60_000;
  await mailbox.goto('/inbox/');
  await link.click();
  await expect(mailbox.getByRole('textbox', { name: /이름/ })).toBeVisible();
  await expect(mailbox.getByText(reply, { exact: true })).toHaveCount(0);
  await verifyForm(mailbox, sender);
  await expect(mailbox.getByText(reply, { exact: true })).toBeVisible();
  await expect(mailbox).toHaveURL(detailLink.href);
  await mailbox.goto('/inquiries/');
  await expect(mailbox.getByRole('link').filter({ hasText: question })).toContainText('답변 완료');

  const stranger = await customer();
  const denied = await stranger.newPage();
  await denied.goto(detailLink.href);
  await verifyForm(denied, { senderName: '다른문의자', senderPhone: '01000000505' });
  await expect(denied.getByRole('alert')).toBeVisible();
  await expect(denied.getByText(reply, { exact: true })).toHaveCount(0);
  const messages = (await (await operator.request.get('/api/inbox')).json()).messages;
  const notices = messages.filter(m => m.type === 'inquiry-answer');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].phone, sender.senderPhone);
  assert.equal(notices[0].text, notice);
  assert.equal(notices[0].ownerToken, undefined);
});

test('주문 상세에서 선택한 엽서를 인증 후 연결하고 유효한 세션으로 실패 주문도 문의한다 (Chromium)', async t => {
  const { origin, customer } = await inquiryShop(t, chromium);
  const ctx = await customer();
  const page = await ctx.newPage();
  await page.goto('/');
  const sender = { senderName: '엽서문의', senderPhone: '01000000303' };
  const paid = await ownOrder(ctx, origin, sender, 'approve');
  const failed = await ownOrder(ctx, origin, sender, 'fail');
  await page.evaluate(token => sessionStorage.setItem('postcard.mock.order-access', token), paid.ownerToken);
  await page.goto('/complete/');
  await page.getByRole('link', { name: '이 엽서 문의하기' }).click();
  const field = page.getByRole('textbox', { name: /문의 내용/ });
  const save = page.getByRole('button', { name: /등록/ });
  const linkedBody = '이 엽서를 언제 받아볼 수 있을까요?';
  await expect(page.getByRole('combobox', { name: /관련 엽서/ })).toHaveCount(0);
  await field.fill(linkedBody);
  await page.getByRole('button', { name: '인증하고 이 엽서 연결하기' }).click();
  await verifyForm(page, sender);
  await expect(page.getByRole('combobox', { name: /관련 엽서/ })).toHaveValue(paid.orderId);
  await expect(field).toHaveValue(linkedBody);
  await save.click();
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

test('문자 기록이 실패해도 등록한 답변을 읽고 관리자가 알림만 재시도한다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'postcard-inquiry-qa-'));
  const filename = join(root, 'test.sqlite');
  const password = randomUUID();
  let db;
  try {
    const { customer, origin } = await inquiryShop(t, chromium, { filename, adminPassword: password });
    const operator = await customer();
    const owner = await customer();
    const sender = { senderName: '문자재시도', senderPhone: '01000000606' };
    await authenticatedCustomer(owner, origin, sender);
    const question = '엽서 안내를 다시 확인할 수 있을까요?';
    const { id } = await post(owner, origin, '/api/lookup/inquiries', { requestId: randomUUID(), orderId: null, body: question });

    db = new DatabaseSync(filename);
    db.exec("CREATE TRIGGER fail_test_sms BEFORE INSERT ON inquiry_answer_messages BEGIN SELECT RAISE(ABORT, 'test SMS unavailable'); END");
    const dashboard = await openOperatorInquiries(operator, password);
    await dashboard.getByRole('button').filter({ hasText: question }).click();
    const reply = '홈의 내 문의에서 다시 확인할 수 있어요.';
    await dashboard.getByRole('textbox', { name: /답변/ }).fill(reply);
    await dashboard.getByRole('button', { name: '답변 등록', exact: true }).click();
    const retry = dashboard.getByRole('button', { name: /알림.*(?:다시|재시도)/ });
    await expect(retry).toBeVisible();
    await expect(dashboard.getByRole('button', { name: '답변 등록', exact: true })).toHaveCount(0);
    const details = await owner.newPage();
    await details.goto('/inquiries/#' + id);
    await expect(details.getByText(reply, { exact: true })).toBeVisible();
    const messages = async () => (await (await operator.request.get('/api/inbox')).json()).messages.filter(m => m.type === 'inquiry-answer');
    assert.equal((await messages()).length, 0);

    const actions = [];
    dashboard.on('request', request => {
      if (request.method() === 'POST') actions.push(new URL(request.url()).pathname);
    });
    db.exec('DROP TRIGGER fail_test_sms');
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect.poll(async () => (await messages()).length).toBe(1);
    assert.deepEqual(actions, ['/api/admin/inquiries/' + id + '/notify']);
    await details.reload();
    await expect(details.getByText(reply, { exact: true })).toBeVisible();
  } finally {
    db?.close();
    t.after(() => rm(root, { recursive: true, force: true }));
  }
});

test('비회원 문의의 답변은 문자 없이도 조회되고, 한 문의에서 신청한 알림은 다른 문의에 적용되지 않는다', async t => {
  const password = randomUUID();
  const { customer, origin } = await inquiryShop(t, chromium, { adminPassword: password });
  const ctx = await customer();
  const sender = { senderName: '개별알림', senderPhone: '01000000707' };
  const create = body => post(ctx, origin, '/api/inquiries', { ...sender, body, requestId: randomUUID() });
  const muted = await create('문자 없이 답변을 읽고 싶어요.');
  const enabled = await create('이 문의만 답변 문자를 받고 싶어요.');
  const operator = await customer();
  const dashboard = await openOperatorInquiries(operator, password);
  await dashboard.getByRole('button').filter({ hasText: '문자 없이 답변을 읽고 싶어요.' }).click();
  const detail = dashboard.getByRole('region', { name: '문의 상세' });
  await expect(detail.getByText('미인증 · 문자 미발송', { exact: true })).toBeVisible();
  await detail.getByRole('textbox', { name: '답변 내용' }).fill('문의 목록에서 답변을 확인하실 수 있어요.');
  await detail.getByRole('button', { name: '답변 등록' }).click();
  await expect(detail.getByRole('heading', { name: '등록된 답변' })).toBeVisible();
  await expect(detail.getByText('미인증 · 문자 미발송', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: /알림 다시/ })).toHaveCount(0);
  const mailbox = await (await ctx.request.get('/api/inbox')).json();
  assert.equal(mailbox.messages.length, 0);
  const page = await ctx.newPage();
  await page.goto('/inquiries/#' + muted.id);
  await verifyForm(page, sender);
  await expect(page.getByText('문의 목록에서 답변을 확인하실 수 있어요.')).toBeVisible();
  await page.goto('/inquiries/#' + enabled.id);
  await page.getByRole('button', { name: '답변 문자 받기', exact: true }).click();
  await expect(page.getByText('답변이 등록되면 문자로 알려드려요.')).toBeVisible();
  const state = async id => (await (await ctx.request.get('/api/lookup/inquiries/' + id)).json()).inquiry.replySmsEnabled;
  assert.equal(await state(muted.id), false);
  assert.equal(await state(enabled.id), true);
});

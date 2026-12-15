import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { start } from '../server/dev.mjs';
import { draft } from '../server/tests/helpers.mjs';

test('제작과 준등기 발송·정정·재발송·도착을 고객 주문과 목록에 실시간으로 반영한다', async t => {
  const password = randomUUID();
  let now = Date.now();
  const shop = await start({ port: 0, filename: ':memory:', adminPassword: password, clock: () => now });
  t.after(() => shop.close());
  const origin = 'http://127.0.0.1:' + shop.port;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function context(width) {
    const ctx = await browser.newContext({ baseURL: origin, viewport: { width, height: 812 } });
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === origin ? route.continue() : route.abort();
    });
    return ctx;
  }
  const admin = await context(1000);
  const customer = await context(375);
  if (shop.share) {
    for (const path of ['/admin/', '/api/admin/orders']) {
      const response = await customer.request.get(shop.share + path);
      assert.equal(response.status(), 403, '같은 Wi-Fi의 고객 기기에는 관리자 화면과 API가 열리지 않아야 한다');
    }
  }
  async function post(path, data, token) {
    const response = await customer.request.post(path, {
      headers: { Origin: origin, ...(token && { Authorization: 'Bearer ' + token }) }, data,
    });
    assert.equal(response.status(), 200, path);
    return response.json();
  }

  const postcard = draft({ receiverName: '제작검증', message: '손으로 옮겨 쓸 첫 문장.\n줄바꿈을 포함한 마지막 문장.' });
  const order = await post('/api/orders', postcard);
  await post('/api/mock-payment', { outcome: 'approve' }, order.ownerToken);
  const envelope = { postcode: '01234', baseAddress: '테스트시 예시로 17', detailAddress: '검증동 102호' };
  await post('/api/address', envelope, order.ownerToken);
  now += 60_000;
  const newer = await post('/api/orders', draft({ receiverName: '다음제작' }));
  await post('/api/mock-payment', { outcome: 'approve' }, newer.ownerToken);
  await post('/api/address', envelope, newer.ownerToken);
  const waiting = await post('/api/orders', draft({ receiverName: '주소미등록' }));
  await post('/api/mock-payment', { outcome: 'approve' }, waiting.ownerToken);

  // The lookup cookie belongs to the customer, even when the operator is on the same Mac.
  const challenge = await post('/api/lookup/start', { senderName: postcard.senderName, senderPhone: postcard.senderPhone });
  const inbox = await admin.request.get('/api/inbox');
  const { messages } = await inbox.json();
  const code = messages.find(row => row.type === 'lookup-code')?.text.match(/\b\d{6}\b/)?.[0];
  assert.ok(code, '인증번호가 로컬 모의 메시지함에 기록돼야 한다');
  await post('/api/lookup/verify', { challengeId: challenge.challengeId, code });
  const denied = await customer.request.get('/api/admin/orders/' + order.orderId);
  assert.ok([401, 403].includes(denied.status()), '고객 세션은 관리자 주문 상세를 열 수 없어야 한다');

  const list = await customer.newPage();
  await list.goto('/my-postcards/');
  const listedOrder = list.getByRole('link', { name: /제작검증/ });
  await expect(listedOrder).toContainText(/제작/);
  const details = await customer.newPage();
  await details.goto(await listedOrder.getAttribute('href'));
  const progress = details.getByRole('list', { name: '엽서 진행 상황' });
  await expect(progress.getByRole('listitem', { name: '제작 현재' })).toBeVisible();
  let customerNavigations = 0;
  for (const page of [list, details]) {
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) customerNavigations++; });
  }

  const dashboard = await admin.newPage();
  await dashboard.goto('/admin/');
  await dashboard.locator('input[type="password"]').fill(password);
  await dashboard.getByRole('button', { name: /로그인/ }).click();
  await expect(dashboard.getByRole('button', { name: /제작할 엽서/ })).toHaveAttribute('aria-pressed', 'true');
  const readyRow = dashboard.getByRole('button', { name: /제작검증/ });
  await expect(readyRow).toBeVisible();
  await expect(dashboard.getByRole('button', { name: /주소미등록/ })).toHaveCount(0);
  const readyRows = dashboard.getByRole('button', { name: /제작검증|다음제작/ });
  await expect(readyRows).toHaveCount(2);
  await expect(readyRows.first()).toHaveAccessibleName(/제작검증/);
  await expect(readyRow).toContainText('→');
  await expect(readyRow.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
  const search = dashboard.getByRole('searchbox', { name: '주문 검색' });
  await search.fill(order.orderId);
  await expect(readyRows).toHaveCount(1);
  await search.fill('다음제작');
  await expect(readyRows).toHaveCount(1);
  await expect(readyRows).toHaveAccessibleName(/다음제작/);
  await search.fill('');
  await readyRow.click();
  await expect(dashboard.getByText(postcard.message, { exact: true })).toBeVisible();
  for (const value of Object.values(envelope)) await expect(dashboard.getByText(value, { exact: false }).first()).toBeVisible();
  await dashboard.getByRole('button', { name: '제작 완료', exact: true }).click();
  await expect(dashboard.getByRole('heading', { name: '주문 상세' })).toHaveCount(0);
  await expect(readyRow).toHaveCount(0);
  await expect(dashboard.getByRole('button', { name: /다음제작/ })).toBeVisible();
  const update = { timeout: 12_000 };
  await expect(progress.getByRole('listitem', { name: '제작 완료' })).toBeVisible(update);
  await expect(progress.getByRole('listitem', { name: '발송 예정' })).toBeVisible();
  await expect(progress.getByRole('listitem', { name: '발송 현재' })).toHaveCount(0);
  await expect(listedOrder).toContainText(/발송 (?:대기|준비)/, update);

  await dashboard.getByRole('button', { name: /발송할 엽서/ }).click();
  await dashboard.getByRole('button', { name: /제작검증/ }).click();
  await dashboard.getByRole('button', { name: '발송 등록', exact: true }).click();
  const confirmation = dashboard.getByRole('dialog');
  await expect(confirmation).toContainText('제작검증');
  await expect(confirmation).toContainText(/번째 엽서/);
  await confirmation.getByRole('button', { name: '취소' }).click();
  await expect(progress.getByRole('listitem', { name: '발송 예정' })).toBeVisible();
  await dashboard.getByRole('button', { name: '발송 등록', exact: true }).click();
  const original = '0012345678901', corrected = '0012345678902', reshipped = '0012345678903';
  const ship = confirmation.getByRole('button', { name: '확인 후 발송 등록' });
  const tracking = confirmation.getByRole('textbox', { name: '준등기 번호' });
  await expect(ship).toBeDisabled();
  for (const value of ['001234567890', '001234567890x', '00123456789012']) {
    await tracking.fill(value);
    await expect(ship).toBeDisabled();
  }
  await tracking.fill(original);
  await ship.click();
  await expect(details.getByRole('heading', { name: '엽서를 발송했어요' })).toBeVisible(update);
  await expect(progress.getByRole('listitem', { name: '발송 완료' })).toBeVisible();
  const arrival = progress.getByRole('listitem', { name: '도착 현재' });
  await expect(arrival).toHaveAttribute('aria-current', 'step');
  const done = await progress.locator('.progress-marker').first().evaluate(el => getComputedStyle(el).backgroundColor);
  await expect(arrival.locator('.progress-marker')).toHaveCSS('border-top-color', done);
  await expect(arrival.locator('.progress-marker')).not.toHaveCSS('background-color', done);
  await expect(details.getByText('우편함에 도착하면 문자로 알려드릴게요.')).toBeVisible();
  await expect(listedOrder).toContainText('배송 중', update);
  const link = details.getByRole('link', { name: '우체국 배송조회' });
  const lookup = number => 'https://service.epost.go.kr/trace.RetrieveDomRigiTraceList.comm?sid1=' + number;
  await expect(link).toHaveAttribute('href', lookup(original));
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  await dashboard.getByRole('button', { name: '준등기 번호 정정' }).click();
  const change = confirmation.getByRole('button', { name: '정정하기' });
  await confirmation.getByLabel('새 준등기 번호').fill(original);
  await expect(change).toBeDisabled();
  await confirmation.getByLabel('새 준등기 번호').fill(corrected);
  await change.click();
  await expect(link).toHaveAttribute('href', lookup(corrected), update);
  await expect(details.locator('.paid-tracking')).toContainText(corrected);
  async function shippingMessages() {
    const { messages } = await (await admin.request.get('/api/inbox')).json();
    return messages.filter(row => row.orderId === order.orderId && ['shipped', 'arrival'].includes(row.type));
  }
  assert.deepEqual((await shippingMessages()).map(row => row.type), ['shipped'], '번호 정정은 발송 문자를 중복 생성하지 않는다');
  await dashboard.getByLabel('처리 구분').selectOption('lost');
  await dashboard.getByLabel('발생 사유').fill('우편물 분실 신고');
  await dashboard.getByLabel('후속 처리 내용').fill('수신처 확인');
  await dashboard.getByRole('button', { name: '처리 이력 저장' }).click();
  await expect(dashboard.locator('.admin-shipping-history ol')).toContainText('수신처 확인');
  const deliver = dashboard.getByRole('button', { name: '수동 도착 확인' });
  await expect(deliver).toHaveCount(0);
  await dashboard.getByLabel('처리 구분').selectOption('reshipped');
  await dashboard.getByLabel('발생 사유').fill('분실 건 확인');
  await dashboard.getByLabel('후속 처리 내용').fill('새 엽서 발송');
  const save = dashboard.getByRole('button', { name: '처리 이력 저장' });
  await expect(save).toBeDisabled();
  await dashboard.getByLabel('재발송 준등기 번호').fill(corrected);
  await expect(save).toBeDisabled();
  await dashboard.getByLabel('재발송 준등기 번호').fill(reshipped);
  await save.click();
  await expect(dashboard.locator('.admin-shipping-history ol li')).toHaveCount(2);
  await dashboard.getByRole('button', { name: /^배송 중/ }).click();
  await readyRow.click();
  await expect(link).toHaveAttribute('href', lookup(reshipped), update);
  await expect(arrival).toBeVisible();
  await deliver.click();
  await expect(confirmation).toContainText(reshipped);
  const confirm = confirmation.getByRole('button', { name: '도착 완료 등록' });
  await expect(confirm).toBeDisabled();
  await confirmation.getByRole('checkbox').check();
  await confirm.click();
  await expect(dashboard.locator('.admin-detail-summary')).toContainText('도착 완료');
  await expect(deliver).toHaveCount(0);
  await expect(dashboard.getByRole('button', { name: '준등기 번호 정정' })).toHaveCount(0);
  await dashboard.getByRole('button', { name: /^도착 완료/ }).click();
  await expect(readyRow).toBeVisible();
  await expect(details.getByRole('heading', { name: '엽서가 우편함에 도착했어요.' })).toBeVisible(update);
  await expect(details.locator('.paid-step')).toHaveText('배달 완료');
  await expect(details.locator('.paid-description time')).toHaveAttribute('datetime', new Date(now).toISOString());
  await expect(progress.locator('li.is-complete')).toHaveCount(6);
  await expect(progress.locator('[aria-current="step"]')).toHaveCount(0);
  await expect(link).toHaveAttribute('href', lookup(reshipped));
  await expect(listedOrder).toContainText('도착 완료', update);
  const notices = await shippingMessages();
  assert.equal(notices.filter(row => row.type === 'shipped').length, 2);
  assert.equal(notices.filter(row => row.type === 'arrival').length, 1);
  assert.equal(customerNavigations, 0, '고객 화면을 새로고침하지 않고 작업 진행을 반영한다');
});

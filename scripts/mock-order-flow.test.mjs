import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';

const draft = {
  message: '하늘이 맑아서 네 생각이 났어.',
  receiverName: '받는분',
  receiverPhone: '0212345678',
  senderName: '보낸분',
  senderPhone: '01000000000',
};

async function fillPostcard(page, origin, message = draft.message) {
  await page.goto(origin + '/write/');
  await page.getByRole('button', { name: '터치해서 엽서 작성하기' }).click();
  await page.getByRole('textbox', { name: '엽서 본문' }).fill(message);
  await fillContacts(page);
}

async function fillContacts(page) {
  await page.getByRole('button', { name: /이대로 엽서 보내기/ }).click();
  await page.locator('[name="receiverName"]').fill(draft.receiverName);
  await expect(page.getByRole('button', { name: /다음/ })).toBeDisabled();
  await page.locator('[name="receiverPhone"]').fill(draft.receiverPhone);
  await page.getByRole('button', { name: /다음/ }).click();
  await page.locator('[name="senderPhone"]').fill(draft.senderPhone);
  await expect(page.getByRole('button', { name: /결제하기/ })).toBeDisabled();
  await page.locator('[name="senderName"]').fill(draft.senderName);
}

async function openReview(page) {
  const launch = page.getByRole('button', { name: /결제하기/ });
  await launch.click();
  const review = page.getByRole('dialog');
  await expect(review).toBeVisible();
  await expect(review).toContainText('3,900');
  await expect(review).toContainText(draft.receiverName);
  return review;
}

async function submitReview(page, review) {
  await review.getByRole('button', { name: /3,900원 결제하기/ }).click();
  await page.waitForURL('**/pay/**');
}

async function paidOrder(request, origin, receiverName) {
  const created = await request.post(origin + '/api/orders', {
    headers: { Origin: origin }, data: { ...draft, requestId: randomUUID(), receiverName },
  });
  assert.equal(created.status(), 200);
  const { ownerToken } = await created.json();
  const headers = { Origin: origin, Authorization: 'Bearer ' + ownerToken };
  const approved = await request.post(origin + '/api/mock-payment', { headers, data: { outcome: 'approve' } });
  assert.equal(approved.status(), 200);
  const order = await request.get(origin + '/api/order', { headers });
  assert.equal(order.status(), 200);
  return { ownerToken, ...await order.json() };
}

async function openSyntheticCheckout(page, origin, token) {
  await page.goto(origin + '/');
  await page.evaluate(value => sessionStorage.setItem('postcard.mock.order-access', value), token);
  await page.goto(origin + '/complete/');
}

async function installOfflineTestRoutes(context, origins) {
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (origins.has(url.origin) || !['http:', 'https:'].includes(url.protocol)) {
      await route.continue();
    } else {
      await route.abort();
    }
  });
}

async function withMockShop(engine, exercise) {
  const { start } = await import('../server/dev.mjs');
  const shop = await start({ port: 0, filename: ':memory:', smsFrom: '01090001111' });
  let browser;
  try {
    browser = await engine.launch();
    const origin = 'http://127.0.0.1:' + shop.port;
    const shareOrigin = shop.share || origin;
    const errors = [];
    async function device(options = {}) {
      const context = await browser.newContext(options);
      await installOfflineTestRoutes(context, new Set([origin, shareOrigin]));
      context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
      return context;
    }
    await exercise({ origin, shareOrigin, device });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await shop.close();
  }
}

async function openMyPostcards(page, origin) {
  await page.goto(origin);
  const menu = page.getByRole('button', { name: /메뉴/ });
  const history = page.getByRole('link', { name: '내 엽서 확인하기', exact: true });
  await expect(page.getByRole('link', { name: /내 엽서 이어서 보기/ })).toHaveCount(0);
  await expect(history).toBeHidden();
  await menu.press('Enter');
  await expect(history).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  await expect(menu).toBeFocused();
  await menu.click();
  await history.click();
  await expect(page).toHaveURL(origin + '/my-postcards/');
}

test('운영 결제는 주문한 번호를 인증하고, 결제창에서 세션이 만료돼도 같은 주문을 이어간다', async () => {
  await withMockShop(webkit, async ({ origin, device }) => {
    const ctx = await device({ viewport: { width: 375, height: 812 } });
    await ctx.addInitScript(() => { window.__POSTCARD_PREVIEW__ = true; });
    const attempts = [], outcomes = [], contacts = [];
    let authenticated = false;
    let status = 'pending';
    const orderId = randomUUID();
    const ownerToken = 'f'.repeat(64);
    await ctx.route(origin + '/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const ok = json => route.fulfill({ json });
      if (path === '/api/lookup/checkout') {
        attempts.push(request.postDataJSON());
        if (!authenticated) return route.fulfill({ status: 401, json: {} });
        return ok({ orderId, ownerToken, checkoutUrl: origin + '/pay/' });
      }
      if (path === '/api/lookup/start') {
        contacts.push(request.postDataJSON());
        return ok({ challengeId: 'fixture' });
      }
      if (path === '/api/lookup/verify') {
        authenticated = request.postDataJSON().code === '012345';
        return authenticated ? ok({}) : route.fulfill({ status: 401, json: {} });
      }
      if (path === '/api/lookup/checkout-payment') {
        outcomes.push(request.postDataJSON().outcome);
        if (!authenticated) return route.fulfill({ status: 401, json: {} });
        status = 'paid';
        return ok({});
      }
      if (path === '/api/order') return ok({ orderId, amount: 3900, status, receiverName: draft.receiverName });
      return route.fulfill({ status: 404, json: {} });
    });
    const page = await ctx.newPage();
    await fillPostcard(page, origin);
    const review = await openReview(page);
    await review.getByRole('button', { name: '3,900원 결제하기' }).click();
    await expect(review.getByRole('heading', { name: '보내는 분 확인' })).toBeVisible();
    assert.deepEqual(contacts, []);
    await review.getByRole('button', { name: '인증번호 받기' }).click();
    await review.getByLabel('인증번호', { exact: true }).fill('012345');
    await review.getByRole('button', { name: '인증하고 결제창 열기' }).click();
    await page.waitForURL('**/pay/**');
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(attempts[1].message, draft.message);
    assert.deepEqual(contacts, [{ senderName: draft.senderName, senderPhone: draft.senderPhone }]);
    authenticated = false;
    await page.getByRole('button', { name: '모의 승인' }).click();
    await page.locator('#lookup-name').fill(draft.senderName);
    await page.locator('#lookup-phone').fill(draft.senderPhone);
    await page.getByRole('button', { name: '인증번호 받기' }).click();
    await page.getByLabel('인증번호', { exact: true }).fill('012345');
    await page.getByRole('button', { name: '인증하고 계속하기' }).click();
    await page.waitForURL('**/complete/**');
    await expect(page.locator('.paid-entry-title')).toBeVisible();
    assert.equal(new URL(page.url()).hash, '');
    assert.deepEqual(outcomes, ['approve', 'approve']);
    assert.deepEqual(contacts[0], contacts[1]);
    status = 'pending';
    await fillPostcard(page, origin);
    await submitReview(page, await openReview(page));
    assert.equal(contacts.length, 2);
    assert.equal(attempts.length, 3);
    await ctx.close();
  });
});

for (const [engine, width] of [[webkit, 395], [chromium, 1100]]) {
  test(`홈 사이드바가 스크롤 위치를 지키고 하단 CTA 위에서 열리고 닫힌다 (${engine.name()})`, async () => {
    await withMockShop(engine, async ({ origin, device }) => {
      const height = 867;
      const context = await device({ viewport: { width, height }, isMobile: width < 500, hasTouch: width < 500 });
      const page = await context.newPage();
      await page.goto(origin);
      const toggle = page.getByRole('button', { name: '메뉴 열기', exact: true });
      const dialog = page.getByRole('dialog');
      const history = page.getByRole('link', { name: '내 엽서 확인하기', exact: true });
      await expect(toggle).toBeVisible();
      const initial = await toggle.boundingBox();
      await page.evaluate(() => window.scrollTo(0, 700));
      await expect(page.locator('#sticky-cta')).toHaveClass(/is-visible/);
      assert.deepEqual(await toggle.boundingBox(), initial);
      const scrolled = await page.evaluate(() => window.scrollY);
      assert.ok(scrolled > 0);

      await toggle.click();
      await expect(dialog).toBeVisible();
      await expect(history).toBeVisible();
      await expect.poll(async () => Math.round((await dialog.boundingBox()).x)).toBe(0);
      const panel = await dialog.boundingBox();
      assert.ok(Math.abs(panel.width - Math.min(width * 0.8, 300)) <= 1);
      assert.ok(Math.abs(panel.y) <= 1 && Math.abs(panel.height - height) <= 1);
      const dismiss = dialog.getByRole('button', { name: /닫기/ });
      const closeBox = await dismiss.boundingBox();
      assert.ok(Math.abs(closeBox.x - initial.x) <= 1 && Math.abs(closeBox.y - initial.y) <= 1);
      await dismiss.click();
      await expect(dialog).not.toBeVisible();
      await expect(toggle).toBeFocused();
      assert.equal(await page.evaluate(() => window.scrollY), scrolled);

      await toggle.press('Enter');
      await history.focus();
      await page.keyboard.press('Escape');
      await expect(toggle).toBeFocused();
      const stamp = await page.locator('#sticky-cta a').boundingBox();
      const outside = { x: stamp.x + stamp.width - 8, y: stamp.y + stamp.height / 2 };
      assert.ok(outside.x > panel.width);
      await toggle.click();
      await expect(dialog).toBeVisible();
      await page.mouse.click(outside.x, outside.y);
      await expect(dialog).not.toBeVisible();
      await expect(page).toHaveURL(origin + '/');
      await expect(toggle).toBeFocused();
      assert.equal(await page.evaluate(() => window.scrollY), scrolled);
      await toggle.click();
      await history.click();
      await expect(page).toHaveURL(origin + '/my-postcards/');
      await page.goBack();
      await expect(dialog).not.toBeVisible();
      await expect(toggle).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrolled);
      await toggle.click();
      await expect(history).toBeVisible();
    });
  });
}

async function verifySender(page, origin, sender) {
  await page.getByRole('textbox', { name: /휴대전화|휴대폰|전화번호/ }).fill(sender.senderPhone);
  const requestCode = page.getByRole('button', { name: '인증번호 받기', exact: true });
  await expect(requestCode).toBeDisabled();
  await page.getByRole('textbox', { name: /이름/ }).fill(sender.senderName);
  await requestCode.click();
  const codeField = page.getByRole('textbox', { name: /인증번호/ });
  await expect(codeField).toBeVisible();
  // In this in-memory shop the desktop-only inbox is the SMS delivery surface.
  const mailbox = await page.context().newPage();
  await mailbox.goto(origin + '/inbox/');
  const sms = mailbox.getByRole('listitem').filter({ hasText: /인증번호/ });
  await expect(sms).toHaveCount(1);
  await expect(sms).toContainText('010-9000-1111');
  await expect(sms).toContainText('010-0000-0000');
  const code = (await sms.innerText()).match(/\b\d{6}\b/);
  assert.ok(code, '개발 메시지함에서 인증번호 6자리를 확인할 수 있어야 한다');
  await mailbox.close();
  await codeField.fill(code[0]);
  await page.getByRole('button', { name: '인증하고 내 엽서 보기' }).click();
}

test('인증한 발신인은 주소 등록 여부와 관계없이 결제 최신순 목록을 보고 주문에서 목록으로 돌아온다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    const browser = await device({ viewport: { width: 375, height: 640 } });
    const page = await browser.newPage();
    async function post(path, data, token) {
      const response = await browser.request.post(origin + path, {
        headers: { Origin: origin, ...(token && { Authorization: 'Bearer ' + token }) }, data,
      });
      assert.equal(response.status(), 200, path);
      return response.json();
    }
    function create(receiverName, changes = {}) {
      return post('/api/orders', { ...draft, receiverName, requestId: randomUUID(), ...changes });
    }
    function pay(order, outcome = 'approve') {
      return post('/api/mock-payment', { outcome }, order.ownerToken);
    }
    await create('결제전');
    const cancelled = await create('취소주문');
    await pay(cancelled, 'cancel');
    const other = await create('다른발신인', { senderName: '별도작성자' });
    await pay(other);
    const sameName = await create('다른번호', { senderPhone: '01099990000' });
    await pay(sameName);
    await openMyPostcards(page, origin);
    assert.equal((await browser.request.get(origin + '/api/lookup/orders')).status(), 401);
    await verifySender(page, origin, draft);
    await expect(page.getByText(/(?:결제한|보낸|조회된) 엽서.*(?:없|찾지 못)/)).toBeVisible();
    await expect(page.getByRole('button', { name: '조회 정보 다시 입력하기' })).toBeVisible();

    const paidLater = await create('최근받는분님');
    const paidFirst = await create('처음받는분');
    await pay(paidFirst);
    await page.reload();
    const listRows = page.getByRole('link', { name: /처음받는분|최근받는분/ });
    await expect(listRows).toHaveCount(1);
    await expect(listRows.first()).toContainText('주소 입력 필요');
    await expect(page).toHaveURL(origin + '/my-postcards/');
    await pay(paidLater);
    await post('/api/address', { postcode: '01234', baseAddress: '모의시 테스트로', detailAddress: '' }, paidFirst.ownerToken);
    await page.reload();
    await expect(listRows).toHaveCount(2);
    await expect(listRows.nth(0).locator('strong')).toHaveText('최근받는분님께');
    await expect(listRows.nth(1)).toContainText('처음받는분');
    await expect(listRows.nth(0)).toContainText('주소 입력 필요');
    await expect(listRows.nth(1)).toContainText('제작 단계');
    await expect(listRows.nth(0)).toContainText(/\d+월 \d+일 \d+번째 엽서/);
    await expect(page.getByRole('main')).not.toContainText(/결제전|취소주문|다른발신인|다른번호/);
    await listRows.nth(0).click();
    await expect(page).toHaveURL(new RegExp('/complete/.*#r=' + paidLater.orderId + '$'));
    await page.getByRole('button', { name: '우편번호 · 주소 검색하기' }).click();
    await fillSyntheticAddress(page);
    await expectAddressProgress(page, true);
    await expect(page.getByRole('heading', { name: '최근받는분님께 엽서를 전달해드릴게요.', exact: true })).toBeVisible();
    await page.getByRole('link', { name: /목록으로/ }).click();
    await expect(listRows.nth(0)).toContainText('최근받는분');
    await expect(listRows.nth(0)).toContainText('제작 단계');
    await expect(listRows.nth(1)).toContainText('처음받는분');
    await page.setViewportSize({ width: 375, height: 240 });
    await listRows.nth(1).scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => window.scrollY);
    assert.ok(scroll > 0, '목록을 스크롤한 뒤 상세 주문을 연다');
    await listRows.nth(1).click();
    await expect(page).toHaveURL(new RegExp('/complete/.*#r=' + paidFirst.orderId + '$'));
    await page.getByRole('link', { name: /목록으로/ }).click();
    await expect(listRows).toHaveCount(2);
    await expect.poll(() => page.evaluate(y => Math.abs(window.scrollY - y), scroll)).toBeLessThanOrEqual(2);
    await page.getByRole('button', { name: '로그아웃' }).click();
    await expect(page.getByRole('button', { name: '인증번호 받기' })).toBeVisible();
    await expect(listRows).toHaveCount(0);
    assert.equal((await browser.request.get(origin + '/api/lookup/orders')).status(), 401);
  });
});

test('주문 확인과 결제 재시도는 작성 내용과 주문 한 건을 보존한다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    const context = await device({ viewport: { width: 395, height: 867 } });
    const page = await context.newPage();
    const orderTokens = [];
    const orderRequests = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/orders') {
        orderRequests.push(request.postDataJSON());
      }
    });
    const message = '너에게 전하고 싶은 이야기 '.repeat(10).slice(0, 144) + '\n잘 지내!';
    await fillPostcard(page, origin, message);
    const dialog = await openReview(page);
    const preview = dialog.locator('.message-preview');
    assert.equal(await preview.innerText(), message);
    assert.ok(await preview.evaluate(p => p.scrollHeight <= p.clientHeight && p.scrollWidth <= p.clientWidth));
    await expect(dialog.getByText('엽서 1장', { exact: true })).toBeVisible();
    for (const line of ['이름: 받는분', '연락처: 02-1234-5678', '이름: 보낸분', '연락처: 010-0000-0000']) {
      await expect(dialog.getByText(line, { exact: true })).toBeVisible();
    }
    assert.equal(orderRequests.length, 0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /결제하기/ })).toBeFocused();
    const editable = await openReview(page);
    await editable.getByRole('button', { name: '받는 분 수정' }).click();
    const name = editable.locator('[name="receiverName"]');
    await expect(name).toBeFocused();
    await name.fill(draft.receiverName + '님');
    const receiverPhone = editable.locator('[name="receiverPhone"]');
    await receiverPhone.fill('010');
    await page.reload();
    await expect(name).toHaveValue(draft.receiverName + '님');
    await expect(receiverPhone).toHaveValue('010');
    const save = editable.getByRole('button', { name: /저장|수정 완료/ });
    await expect(save).toBeDisabled();
    await expect(editable.getByRole('button', { name: /3,900원 결제하기/ })).toBeDisabled();
    await receiverPhone.fill('07012345678');
    await save.click();
    await expect(editable).toContainText('이름: 받는분님');
    await expect(editable).toContainText('연락처: 070-1234-5678');
    await editable.getByRole('button', { name: '보내는 분 수정' }).click();
    await editable.locator('[name="senderName"]').fill('임시');
    await editable.getByRole('button', { name: /취소/ }).click();
    await expect(editable).toContainText('이름: 보낸분');
    await editable.getByRole('button', { name: '보내는 분 수정' }).click();
    await editable.locator('[name="senderName"]').fill('');
    await editable.locator('[name="senderPhone"]').fill('01011112222');
    await expect(save).toBeDisabled();
    await expect(editable.getByRole('button', { name: /3,900원 결제하기/ })).toBeDisabled();
    await editable.locator('[name="senderName"]').fill('수정이름');
    await save.click();
    await expect(editable).toContainText('이름: 수정이름');
    const editBody = editable.getByRole('button', { name: '본문 수정' });
    const editor = editable.getByRole('textbox', { name: '엽서 본문' });
    const dialogHandle = await editable.elementHandle();
    await editBody.click();
    assert.ok(await dialogHandle.evaluate(el => el.isConnected && el.open), '같은 주문 확인 모달에서 편집한다');
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(message);
    await expect(editable.getByRole('button', { name: /3,900원 결제하기/ })).toBeDisabled();
    await editor.fill(' ');
    await expect(save).toBeDisabled();
    await editor.fill('가'.repeat(151));
    await expect(editor).toHaveValue('가'.repeat(150));
    await editor.fill('하나\n둘\n셋\n넷\n다섯\n여섯');
    await expect(editor).toHaveValue('하나\n둘\n셋\n넷\n다섯');
    await editor.fill('취소할 수정😊');
    await expect(editor).toHaveValue('취소할 수정');
    await editable.getByRole('button', { name: '취소', exact: true }).click();
    await expect(editBody).toBeFocused();
    await expect(editable.locator('.message-preview')).toHaveText(message);
    await editBody.click();
    await editor.fill('이전으로 돌아가기');
    await page.goBack();
    await expect(editable.locator('.message-preview')).toHaveText(message);
    await editBody.click();
    const editedMessage = '소식 들려줘서 고마워.\n다음에 만나!';
    await editor.fill(editedMessage);
    await page.reload();
    await expect(editor).toHaveValue(editedMessage);
    await expect(editor).toBeFocused();
    await save.click();
    await expect(editable).toBeVisible();
    await expect(editable.locator('.message-preview')).toHaveText(editedMessage);
    assert.equal(orderRequests.length, 0);
    for (const outcome of ['결제 취소', '결제 실패']) {
      const review = await page.getByRole('dialog').count() ? page.getByRole('dialog') : await openReview(page);
      await submitReview(page, review);
      orderTokens.push(await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')));
      await page.getByRole('button', { name: outcome, exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByRole('dialog')).toContainText(editedMessage);
    }
    await submitReview(page, page.getByRole('dialog'));
    orderTokens.push(await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access')));
    assert.match(orderTokens[0], /^[0-9a-f]{64}$/);
    assert.equal(new Set(orderTokens).size, 1);
    for (const body of orderRequests) {
      assert.deepEqual(body, { requestId: orderRequests[0].requestId, message: editedMessage,
        receiverName: '받는분님', receiverPhone: '07012345678', senderName: '수정이름', senderPhone: '01011112222' });
    }
    await page.getByRole('button', { name: /지연/ }).click();
    await page.waitForURL('**/complete/**');
    await expect(page.getByRole('heading', { name: /받는분님께 엽서를 전달할 주소를\s*입력해 주세요\./ })).toBeVisible();
  });
});

test('모달에서 수정할 때도 작성 엽서의 폭과 최소 글자 크기로 본문을 맞춘다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    for (const width of [320, 375]) {
      const context = await device({ viewport: { width, height: 867 } });
      const page = await context.newPage();
      await page.goto(origin + '/write/');
      await page.getByRole('button', { name: '터치해서 엽서 작성하기' }).click();

      async function settledText(field) {
        // Let the input's React update and font fitting finish before the next edit.
        return field.evaluate(async node => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return node.value;
        });
      }
      async function typeAndPaste(field) {
        const results = [];
        await field.focus();
        await expect(field).toBeFocused();
        await field.evaluate(node => node.ownerDocument.fonts.ready.then(() => true));
        for (const length of [32, 100, 140]) {
          await field.fill('');
          await settledText(field);
          await field.fill('가'.repeat(length));
          const seed = await settledText(field);
          await field.press('End');
          await page.keyboard.insertText('가가가가');
          const typed = await settledText(field);
          await field.evaluate(node => {
            const data = new DataTransfer();
            data.setData('text/plain', '가가가가');
            const pasted = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
            if (node.dispatchEvent(pasted)) document.execCommand('insertText', false, data.getData('text/plain'));
          });
          results.push({ seed, typed, pasted: await settledText(field) });
        }
        return results;
      }

      const original = await typeAndPaste(page.getByRole('textbox', { name: '엽서 본문' }));
      assert.equal(original[0].pasted.length, 40, '여백이 있는 엽서에서는 입력과 붙여넣기가 적용된다');
      const full = original.at(-1);
      assert.equal(full.seed, full.typed, '최소 폰트에서도 넘치는 엽서에서는 입력 증가를 막는다');
      assert.equal(full.typed, full.pasted);
      await fillContacts(page);
      const dialog = await openReview(page);
      await dialog.getByRole('button', { name: '본문 수정' }).click();
      const inline = dialog.getByRole('textbox', { name: '엽서 본문' });
      await expect(inline).toHaveValue(full.pasted);
      assert.deepEqual(await typeAndPaste(inline), original);
      await context.close();
    }
  });
});

async function expectAddressProgress(page, registered) {
  const progress = page.getByRole('list', { name: '엽서 진행 상황' });
  const note = page.locator('.paid-intro .paid-description');
  await expect(note).toBeVisible();
  await expect(note).toHaveCSS('text-align', 'center');
  const [titleBox, stepsBox, noteBox] = await Promise.all([
    page.locator('.paid-intro h1').boundingBox(), progress.boundingBox(), note.boundingBox(),
  ]);
  assert.ok(stepsBox.y >= titleBox.y + titleBox.height, '제목과 단계가 겹치지 않는다');
  assert.ok(noteBox.y >= stepsBox.y + stepsBox.height - 1);
  const items = progress.getByRole('listitem');
  await expect(items).toHaveCount(5);
  const labels = ['작성 완료', '결제 완료', registered ? '주소 등록 완료' : '주소 등록 현재',
    registered ? '제작 현재' : '제작 예정', '발송 예정'];
  for (const [index, label] of labels.entries()) await expect(items.nth(index)).toHaveAccessibleName(label);
  const current = progress.locator('[aria-current="step"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAccessibleName(registered ? '제작 현재' : '주소 등록 현재');
  const currentIndex = registered ? 3 : 2;
  const stages = await items.evaluateAll(elements => elements.map(element => {
    const marker = getComputedStyle(element.querySelector('.progress-marker'));
    return { fill: marker.backgroundColor, stroke: marker.borderTopColor, width: parseFloat(marker.borderTopWidth),
      before: getComputedStyle(element, '::before').backgroundColor };
  }));
  const green = stages[0].fill;
  const ring = stages[currentIndex];
  assert.ok(ring.width > 0);
  assert.equal(ring.stroke, green);
  assert.notEqual(ring.fill, green, '현재 단계는 속이 빈 원으로 보인다');
  for (let i = 1; i <= currentIndex; i++) assert.equal(stages[i].before, green);
  for (let i = currentIndex + 1; i < stages.length; i++) {
    assert.notEqual(stages[i].before, green);
    assert.equal(stages[i].before, stages[i].stroke);
  }
}

async function fillSyntheticAddress(page) {
  await page.getByRole('button', { name: '주소 직접 입력' }).click();
  await expect(page.getByText('등록한 주소는 다시 보거나 수정할 수 없어요.')).toHaveCount(0);
  await page.getByLabel('우편번호', { exact: true }).fill('01234');
  await page.getByLabel('기본주소', { exact: true }).fill('모의시 테스트로 42');
  const detail = page.getByLabel(/상세주소/);
  await detail.fill('엽서동 101호');
  await expect(detail).toBeFocused();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.getByRole('button', { name: '주소 등록하기' }).click();
}

test('좁은 모바일 주문 확인에서 연락처 입력과 저장 버튼이 모달 너비 안에 보인다', async () => {
  await withMockShop(webkit, async ({ origin, device }) => {
    const context = await device({ viewport: { width: 320, height: 600 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await fillPostcard(page, origin);
    const dialog = await openReview(page);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 700 });
      for (const role of ['받는 분', '보내는 분']) {
        await dialog.getByRole('button', { name: role + ' 수정' }).click();
        const form = dialog.locator('form');
        await expect(form.getByRole('button', { name: '저장' })).toBeVisible();
        const clipped = await form.evaluate(editor => {
          const dialog = editor.closest('dialog');
          const box = dialog.getBoundingClientRect();
          return [...editor.querySelectorAll('input, button')].filter(control => {
            const rect = control.getBoundingClientRect();
            return rect.left < box.left || rect.right > box.right;
          }).map(control => control.name || control.textContent);
        });
        assert.deepEqual(clipped, [], width + 'px ' + role);
        await form.getByRole('button', { name: '취소' }).click();
      }
    }
  });
});

test('결제 문자 한 건으로 돌아온 발신인은 나중 입력 안내를 보고 수신인의 등록을 조회한다', async () => {
  await withMockShop(webkit, async ({ origin, shareOrigin, device }) => {
    const sender = await device({ viewport: { width: 900, height: 720 } });
    let ownerPage = await sender.newPage();
    await fillPostcard(ownerPage, origin);
    await submitReview(ownerPage, await openReview(ownerPage));
    await ownerPage.getByRole('button', { name: '모의 승인', exact: true }).click();
    await ownerPage.waitForURL('**/complete/**');
    assert.equal(ownerPage.url(), origin + '/complete/');
    await ownerPage.reload();
    await expect(ownerPage.locator('.paid-entry-title')).toBeVisible();
    const ownerToken = await ownerPage.evaluate(() => sessionStorage.getItem('postcard.mock.order-access'));
    const duplicateApproval = await sender.request.post(origin + '/api/mock-payment', {
      headers: { Origin: origin, Authorization: 'Bearer ' + ownerToken }, data: { outcome: 'approve' },
    });
    assert.equal(duplicateApproval.status(), 200);
    await ownerPage.close();
    const inbox = await sender.newPage();
    await inbox.goto(origin + '/inbox/');
    const paid = inbox.getByRole('listitem').filter({ has: inbox.getByRole('heading', { name: '결제 완료' }) });
    await expect(paid).toHaveCount(1);
    await expect(paid).toContainText('010-0000-0000');
    await expect(paid).toContainText('010-9000-1111');
    const paidTime = await paid.locator('time').getAttribute('datetime');
    const receiptLink = new URL(await paid.getByRole('link', { name: '내 엽서 확인하기' }).getAttribute('href'));
    assert.equal(receiptLink.pathname, '/my-postcards/');
    assert.match(receiptLink.hash, /^#r=[a-f0-9]{64}$/);
    assert.ok(!receiptLink.hash.includes(ownerToken));
    await paid.getByRole('link', { name: '내 엽서 확인하기' }).click();
    ownerPage = inbox;
    await expect(ownerPage.locator('#lookup-name')).toHaveValue('');
    await expect(ownerPage.locator('#lookup-phone')).toHaveValue('');
    await verifySender(ownerPage, origin, draft);
    await ownerPage.waitForURL('**/complete/**');
    const ownerLink = ownerPage.url();
    assert.ok(!ownerLink.includes(ownerToken));
    await expect(ownerPage.getByRole('button', { name: '직접 물어보고 나중에 입력할게요' })).toHaveCount(0);
    const followup = ownerPage.locator('.paid-later-note');
    await expect(followup).toBeVisible();
    assert.deepEqual((await followup.innerText()).split('\n').map(line => line.trim()), [
      '주소는 나중에 입력해도 괜찮아요.',
      '문자 또는 홈의 내 엽서 확인하기에서 이어서 입력할 수 있어요.',
    ]);
    await expect(followup.locator('strong')).toHaveCount(1);
    await expect(followup.locator('strong')).toHaveText('내 엽서 확인하기');
    await expect(ownerPage.getByRole('button', { name: '우편번호 · 주소 검색하기' })).toBeVisible();
    await expect(ownerPage).toHaveURL(ownerLink);
    await expectAddressProgress(ownerPage, false);

    // A second tab reuses the verified lookup session without another code.
    const recovery = await sender.newPage();
    await recovery.goto(origin + '/inbox/');
    const sms = recovery.getByRole('listitem').filter({ has: recovery.getByRole('heading', { name: '결제 완료' }) });
    await expect(sms).toHaveCount(1);
    assert.equal(await sms.locator('time').getAttribute('datetime'), paidTime);
    await expect(sms.getByRole('link', { name: '내 엽서 확인하기' })).toHaveAttribute('href', receiptLink.href);
    await sms.getByRole('link', { name: '내 엽서 확인하기' }).click();
    await expect(recovery.getByRole('button', { name: '우편번호 · 주소 검색하기' })).toBeVisible();
    await recovery.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async url => { window.copiedRecipientURL = url; },
      } });
      // On insecure LAN HTTP the legacy selection path writes the very same URL.
      document.execCommand = command => {
        if (command !== 'copy') return false;
        window.copiedRecipientURL = document.activeElement.value;
        return true;
      };
    });
    await recovery.getByRole('button', { name: '받는 분께 주소 입력 링크 보내기' }).click();
    const shareDialog = recovery.getByRole('dialog');
    await shareDialog.getByRole('button', { name: '깜짝 선물로 보내기' }).click();
    assert.equal(await recovery.evaluate(() => window.copiedRecipientURL), undefined);
    await shareDialog.getByRole('button', { name: '이 링크 복사하기' }).click();
    await expect(shareDialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toBeVisible();
    const shareLink = await recovery.evaluate(() => window.copiedRecipientURL);
    assert.equal(new URL(shareLink).origin, shareOrigin);
    assert.notEqual(new URL(shareLink).hash, receiptLink.hash);
    await recovery.close();
    const receiver = await device({ viewport: { width: 320, height: 600 }, isMobile: true, hasTouch: true });
    const address = await receiver.newPage();
    await address.goto(shareLink);
    assert.equal(new URL(shareLink).pathname, '/gift-address/');
    await expect(address.getByRole('heading', { name: /보낸분님이 보내고 싶은 선물이 있어요/ })).toBeVisible();
    await expect(address.locator('body')).not.toContainText('엽서');
    await expect(address).not.toHaveTitle(/엽서|포스트카드|postcard/i);
    const classicLink = new URL(shareLink);
    classicLink.pathname = '/address/';
    const classic = await receiver.newPage();
    await classic.goto(classicLink.href);
    await expect(classic.getByRole('heading', { name: /보낸분님이 보내고 싶은 엽서가 있어요/ })).toBeVisible();
    await expect(address.locator('body')).not.toContainText(draft.message);
    await expect(address.locator('body')).not.toContainText(/3,900|010-0000/);
    const editing = await sender.newPage();
    await editing.goto(ownerLink);
    await editing.getByRole('button', { name: '우편번호 · 주소 검색하기' }).click();
    const activeDialog = editing.getByRole('dialog', { name: '주소 입력하기' });
    await activeDialog.getByRole('button', { name: '주소 직접 입력' }).click();
    await activeDialog.getByLabel('기본주소').fill('미제출 초안');
    const helperOrigin = await address.evaluate(() => window.__POSTCARD_POSTCODE_ORIGIN__);
    await address.route(helperOrigin + '/build/mock-postcode.html*', route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<button>Choose address</button>',
    }));
    await address.getByRole('button', { name: '우편번호 · 주소 검색' }).click();
    const helper = address.frameLocator('iframe[title="카카오 우편번호 검색"]');
    await helper.getByRole('button', { name: 'Choose address' }).evaluate(() => {
      parent.postMessage({ channel: 'postcard-postcode', type: 'select', postcode: '12345', baseAddress: '선택한 기본주소' }, '*');
    });
    await expect(address.getByLabel(/상세주소/)).toBeFocused();
    await expect(address.getByText('주소를 선택했어요.')).toHaveCount(0);
    const fields = address.locator('.address-fields');
    assert.deepEqual(await fields.locator('input,button').evaluateAll(items => items.map(item => item.id || item.textContent)),
      ['postcode', 'baseAddress', 'detailAddress', '주소 직접 입력', '주소 등록하기']);
    await fillSyntheticAddress(address);
    await editing.bringToFront();
    await expect(activeDialog).toHaveCount(0, { timeout: 12000 });
    await expect(editing).toHaveURL(ownerLink);
    await expectAddressProgress(editing, true);
    await editing.close();
    const thanks = address.getByRole('heading', { name: '주소 입력이 완료되었습니다.' });
    await expect(thanks).toBeVisible();
    await address.reload();
    await expect(thanks).toBeVisible();
    await expect(address.locator('body')).not.toContainText('엽서');
    await classic.reload();
    await expect(classic.getByRole('heading', { name: '주소 입력이 완료되었습니다.' })).toBeVisible();
    for (const recipient of [address, classic]) {
      await expect(recipient.locator('.address-finish .intro')).toHaveText('2~3일 뒤 우편함을 확인해주세요.이제 이 창을 닫아도 돼요.');
      assert.equal(await recipient.locator('.address-finish .intro').innerText(), '2~3일 뒤 우편함을 확인해주세요.\n이제 이 창을 닫아도 돼요.');
    }
    await expect(classic.locator('form')).toHaveCount(0);
    await classic.close();
    await expect(address.getByText('이제 이 창을 닫아도 돼요.')).toBeVisible();
    await expect(address.getByRole('button', { name: '주소 직접 입력' })).toHaveCount(0);
    await expect(address.locator('body')).not.toContainText('엽서동 101호');
    assert.equal((await receiver.request.get(shareOrigin + '/api/lookup/orders')).status(), 401);
    await ownerPage.bringToFront();
    await expect(ownerPage.getByRole('heading', { name: '받는분님께 엽서를 전달해드릴게요.', exact: true })).toBeVisible({ timeout: 12000 });
    await expectAddressProgress(ownerPage, true);
    await expect(ownerPage.locator('body')).not.toContainText('테스트로 42');
    await ownerPage.goto(origin + '/inbox/');
    await expect(ownerPage.getByRole('heading', { name: '주소 등록 완료', exact: true })).toHaveCount(1);
    await expect(ownerPage.getByRole('heading', { name: '결제 완료', exact: true })).toHaveCount(1);
    await openMyPostcards(ownerPage, receiptLink.origin);
    const restoredOrder = ownerPage.getByRole('link', { name: /받는분님께/ });
    await expect(restoredOrder).toContainText('제작 단계');
    await restoredOrder.click();
    await expectAddressProgress(ownerPage, true);
  });
});

test('발신인의 주문에서 직접 등록하고 샘플 알림은 로컬 메시지함에 한 번만 남긴다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    const context = await device({ viewport: { width: 375, height: 812 } });
    const owner = await context.newPage();
    await fillPostcard(owner, origin);
    await submitReview(owner, await openReview(owner));
    const numberOnPayment = await owner.getByText(/^주문번호 [\da-f-]{36}$/).innerText();
    await owner.getByRole('button', { name: '모의 승인' }).click();
    await owner.waitForURL('**/complete/**');
    const home = owner.getByRole('link', { name: '홈으로', exact: true });
    await expect(home).toHaveAttribute('href', '/');
    const originalHome = await home.elementHandle();
    const receipt = owner.getByText('결제 완료 · 엽서 1장', { exact: true });
    await expect(receipt).toBeVisible();
    await expect(owner.getByText('3,900원', { exact: true })).toBeVisible();
    await expect(owner.getByRole('heading', { name: /받는분님께 엽서를 전달할 주소를\s*입력해 주세요\./ })).toBeVisible();
    await expect(owner.getByText('결제는 끝! 주소 입력만 남았어요.', { exact: true })).toBeVisible();
    await expectAddressProgress(owner, false);
    await expect(owner.getByRole('heading', { name: '주소를 아시나요? 바로 입력해주세요!' })).toBeVisible();
    await expect(owner.getByRole('heading', { name: '주소를 모르시나요? 괜찮아요!' })).toBeInViewport();
    const orderNumber = owner.getByText(/^\d{1,2}월 \d{1,2}일 1번째 엽서$/);
    const fullNumber = owner.getByText(numberOnPayment, { exact: true });
    await expect(fullNumber).toBeHidden();
    await orderNumber.press('Enter');
    await expect(fullNumber).toBeVisible();
    await orderNumber.press('Enter');
    await expect(fullNumber).toBeHidden();
    const orderUrl = owner.url();
    const legacy = await context.newPage();
    await legacy.route('**/api/order', async route => {
      const response = await route.fetch();
      const order = await response.json();
      delete order.postcardNumber;
      await route.fulfill({ response, json: order });
    });
    await legacy.goto(orderUrl);
    await expect(legacy.locator('#lookup-name')).toBeVisible();
    const token = await owner.evaluate(() => sessionStorage.getItem('postcard.mock.order-access'));
    await openSyntheticCheckout(legacy, origin, token);
    await legacy.getByText('주문번호 끝 ' + numberOnPayment.slice(-8), { exact: true }).click();
    await expect(legacy.getByText(numberOnPayment, { exact: true })).toBeVisible();
    await legacy.close();
    const inbox = await context.newPage();
    await inbox.goto(origin + '/inbox/');
    const sample = inbox.getByRole('button', { name: '샘플 추가' });
    async function preview(type, heading) {
      await inbox.getByLabel('알림 종류').selectOption(type);
      await sample.click();
      await expect(inbox.getByRole('heading', { name: heading, exact: true })).toHaveCount(1);
    }
    await preview('reminder', '주소 입력 안내');
    await preview('reminder', '주소 입력 안내');
    await preview('resend', '주문 링크 다시 받기');
    await expect(owner.getByRole('button', { name: '주소 직접 입력' })).toHaveCount(0);
    await owner.getByRole('button', { name: '우편번호 · 주소 검색하기' }).click();
    const addressDialog = owner.getByRole('dialog', { name: '주소 입력하기' });
    await expect(addressDialog.getByRole('button', { name: '주소 등록하기' })).toBeDisabled();
    await expect(owner).toHaveURL(orderUrl);
    await fillSyntheticAddress(owner);
    await expect(addressDialog).toHaveCount(0);
    await expect(owner.getByText('모든 단계가 끝났어요!', { exact: true })).toBeVisible();
    await expect(owner.getByRole('heading', { name: '받는분님께 엽서를 전달해드릴게요.', exact: true })).toBeVisible();
    await expect(owner).toHaveURL(orderUrl);
    await expectAddressProgress(owner, true);
    assert.equal(await originalHome.evaluate(node => node.isConnected), true);
    await expect(receipt).toBeVisible();
    await expect(owner.locator('body')).not.toContainText('모의시 테스트로');
    assert.equal(await owner.locator('.paid-description').innerText(),
      '제작 후 전달 완료까지 2~3일이 걸릴 예정이에요.\n완료 시 안내 문자를 보내드릴게요.');
    await owner.getByRole('link', { name: '홈으로 가기' }).click();
    await expect(owner.getByRole('button', { name: /메뉴/ })).toBeVisible();
    await inbox.getByRole('button', { name: '새로고침' }).click();
    await expect(inbox.getByRole('heading', { name: '주소 등록 완료', exact: true })).toHaveCount(1);
    await preview('shipped', '우편 접수 안내');
    await inbox.getByLabel('알림 종류').selectOption('reminder');
    await sample.click();
    await expect(inbox.getByRole('status')).toContainText(/이미|현재 주문 상태/);
    await expect(inbox.getByRole('listitem')).toHaveCount(5);
    await owner.goto(orderUrl);
    await expectAddressProgress(owner, true);
  });
});

test('두 수신인 화면을 미리 본 뒤 고른 링크만 복사하고 HTTP와 수동 복사도 가능하다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    const sender = await device({ viewport: { width: 395, height: 867 } });
    const page = await sender.newPage();
    await fillPostcard(page, origin);
    await submitReview(page, await openReview(page));
    await page.getByRole('button', { name: '모의 승인' }).click();
    await page.waitForURL('**/complete/**');
    const orderUrl = page.url();
    const share = page.getByRole('button', { name: '받는 분께 주소 입력 링크 보내기', exact: true });
    const shareHelp = '(받는 분이 링크를 통해 직접 적을 수 있어요.)';
    await expect(share).toHaveAccessibleDescription(shareHelp);
    await expect(page.getByText('주소가 등록되면 바로 보내드릴게요.', { exact: true })).toBeVisible();
    await expect(share).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    const title = page.getByRole('heading', { name: /받는분님께 엽서를 전달할 주소를\s*입력해 주세요\./ });
    for (const width of [320, 375, 432]) {
      await page.setViewportSize({ width, height: 867 });
      const lines = (await title.innerText()).trim().split(/\s*\n\s*/);
      assert.deepEqual(lines, ['받는분님께 엽서를 전달할 주소를', '입력해 주세요.']);
      const fits = await title.evaluate(heading => {
        const lineHeight = parseFloat(getComputedStyle(heading).lineHeight);
        return Math.round(heading.getBoundingClientRect().height / lineHeight) === 2
          && heading.scrollWidth <= heading.clientWidth;
      });
      assert.ok(fits, width + 'px에서 제목이 지정한 두 줄 안에 들어가야 한다');
    }
    const widths = [320, 375, 395, 432];
    const addressBounds = new Map();
    const addressSearch = page.getByRole('button', { name: '우편번호 · 주소 검색하기' });
    await addressSearch.click();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 720 });
      addressBounds.set(width, await page.getByRole('dialog', { name: '주소 입력하기' }).boundingBox());
    }
    await page.getByRole('button', { name: '닫기' }).click();
    const originalSummary = await page.locator('.paid-number summary').textContent();
    await page.evaluate(() => {
      window.copiedLinks = [];
      window.nativeShareCalls = 0;
      Object.defineProperty(navigator, 'share', { configurable: true, value: async () => { window.nativeShareCalls++; } });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async url => { window.copiedLinks.push(url); },
      } });
    });
    await share.getByText(shareHelp, { exact: true }).click();
    const dialog = page.getByRole('dialog');
    const originalDialog = await dialog.elementHandle();
    const postcard = dialog.getByRole('button', { name: '엽서라고 알려주기' });
    const surprise = dialog.getByRole('button', { name: '깜짝 선물로 보내기' });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 720 });
      const first = await postcard.boundingBox();
      const second = await surprise.boundingBox();
      assert.ok(first && second && second.y >= first.y + first.height - 1);
      const actual = await dialog.boundingBox();
      const expected = addressBounds.get(width);
      assert.ok(Math.abs(actual.x - expected.x) < 1);
      assert.ok(Math.abs((actual.x + actual.width) - (expected.x + expected.width)) < 1);
      assert.ok(actual.x > 0 && actual.x + actual.width < width, width + 'px 모달의 양쪽 여백');
    }
    await expect(dialog.locator('img')).toHaveCount(2);
    await expect.poll(() => dialog.locator('img').evaluateAll(images =>
      images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
    const copyButton = dialog.getByRole('button', { name: '이 링크 복사하기', exact: true });
    const chooseAgain = dialog.getByRole('button', { name: '다른 방식 고르기', exact: true });
    async function expectPreview(recipientTitle, editable = false) {
      const preview = dialog.getByRole('figure');
      await expect(preview.getByText(recipientTitle, { exact: true })).toBeVisible();
      await expect(preview.locator('figcaption')).toHaveText('받는 분이 링크를 열면, 아래 화면으로 보여요.');
      await expect(preview.getByRole('button')).toHaveCount(editable ? 1 : 0);
      if (editable) await expect(preview.getByRole('button', { name: '문구 변경', exact: true })).toBeVisible();
      await expect(copyButton).toBeVisible();
      await expect(chooseAgain).toBeVisible();
      const copyBounds = await copyButton.boundingBox();
      const otherBounds = await chooseAgain.boundingBox();
      assert.ok(otherBounds.y >= copyBounds.y + copyBounds.height - 1);
      assert.ok(await chooseAgain.evaluate(button => parseFloat(getComputedStyle(button).borderTopWidth) > 0));
    }
    async function confirmCopy(title) {
      await copyButton.click();
      await expect(dialog.getByText(title, { exact: true })).toBeVisible();
      await expect(dialog.getByText('카카오톡이나 문자에 붙여넣어 보내주세요.', { exact: true })).toBeVisible();
      assert.ok(await originalDialog.evaluate(element => element.open && element.isConnected));
      await expect(page).toHaveURL(orderUrl);
    }
    await postcard.click();
    await expectPreview('보낸분님이 보내고 싶은 엽서가 있어요.');
    await chooseAgain.click();
    await surprise.click();
    await expectPreview('보낸분님이 보내고 싶은 선물이 있어요.', true);
    assert.deepEqual(await page.evaluate(() => window.copiedLinks), []);
    await chooseAgain.click();
    await postcard.click();
    const entryHeading = page.locator('.paid-entry-title');
    await expect(entryHeading).toHaveText(/받는분님께 엽서를 전달할 주소를\s*입력해 주세요\./);
    await confirmCopy('엽서 링크를 복사했어요');
    const waitingForRecipient = /받는분님의 주소 입력을\s*기다리고 있어요\./;
    await expect(entryHeading).toHaveText(waitingForRecipient);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await share.click();
    await surprise.click();
    await expectPreview('보낸분님이 보내고 싶은 선물이 있어요.', true);
    assert.equal(await page.evaluate(() => window.copiedLinks.length), 1);
    await copyButton.click();
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toBeVisible();
    const clipboard = await page.evaluate(() => ({ urls: window.copiedLinks, shares: window.nativeShareCalls }));
    assert.equal(clipboard.shares, 0);
    assert.equal(clipboard.urls.length, 2);
    const [recipient, copied] = clipboard.urls.map(url => new URL(url));
    assert.equal(recipient.pathname, '/address/');
    assert.equal(copied.pathname, '/gift-address/');
    assert.equal(copied.hash, recipient.hash);
    assert.notEqual(recipient.hash, new URL(orderUrl).hash);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(share).toBeFocused();
    await expect(page.locator('.paid-number summary')).toHaveText(originalSummary);
    await expectAddressProgress(page, false);

    // Open the same synthetic order from the HTTP sharing origin and exercise selection-based copying.
    const checkout = await page.evaluate(() => sessionStorage.getItem('postcard.mock.order-access'));
    await openSyntheticCheckout(page, recipient.origin, checkout);
    await expect(entryHeading).toHaveText(waitingForRecipient);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(recipient.hostname)) {
      assert.equal(await page.evaluate(() => window.isSecureContext), false);
    }
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = command => {
        const field = document.activeElement;
        window.legacyCopy = field.value?.slice(field.selectionStart, field.selectionEnd) || getSelection().toString();
        return command === 'copy' && Boolean(window.legacyCopy);
      };
    });
    await share.click();
    await postcard.click();
    assert.equal(await page.evaluate(() => window.legacyCopy), undefined);
    await copyButton.click();
    await expect(dialog.getByText('엽서 링크를 복사했어요', { exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => window.legacyCopy), recipient.href);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();

    const manualOrder = await paidOrder(sender.request, origin, '직접복사');
    const manualOwnerUrl = recipient.origin + '/complete/';
    const manualRecipientUrl = recipient.origin + '/gift-address/#' + manualOrder.shareToken;
    const manualEntry = /직접복사님께 엽서를 전달할 주소를\s*입력해 주세요\./;
    const manualWaiting = /직접복사님의 주소 입력을\s*기다리고 있어요\./;
    await openSyntheticCheckout(page, recipient.origin, manualOrder.ownerToken);
    await expect(entryHeading).toHaveText(manualEntry);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = () => false;
    });
    await share.click();
    await surprise.click();
    await copyButton.click();
    const manual = dialog.getByRole('textbox', { name: '받는 분 전용 링크', exact: true });
    await expect(manual).toHaveValue(manualRecipientUrl);
    await expect(manual).toBeFocused();
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toHaveCount(0);
    assert.deepEqual(await manual.evaluate(field => [field.selectionStart, field.selectionEnd]), [0, manualRecipientUrl.length]);
    await page.keyboard.press('Escape');
    await expect(share).toBeFocused();
    await expect(page).toHaveURL(manualOwnerUrl);
    await expect(entryHeading).toHaveText(manualEntry);
    await expectAddressProgress(page, false);
    await share.click();
    await surprise.click();
    await copyButton.click();
    await expect(manual).toHaveValue(manualRecipientUrl);
    await manual.dispatchEvent('copy', { bubbles: true, cancelable: true });
    await expect(manual).toBeVisible();
    await manual.evaluate(field => field.setSelectionRange(0, field.value.length - 1));
    await manual.press('ControlOrMeta+c');
    await expect(manual).toBeVisible();
    await expect(entryHeading).toHaveText(manualEntry);
    // The clipboard succeeds even if saving that fact temporarily fails.
    const copyRecordPath = '/api/order/recipient-link-copied';
    await page.route('**' + copyRecordPath, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    const firstRecord = page.waitForResponse(response => new URL(response.url()).pathname === copyRecordPath);
    await manual.press('ControlOrMeta+a');
    await manual.press('ControlOrMeta+c');
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toBeVisible();
    assert.equal((await firstRecord).status(), 503);
    await page.keyboard.press('Escape');
    await expect(share).toBeFocused();
    await expect(entryHeading).toHaveText(manualWaiting);
    await page.reload();
    await expect(entryHeading).toHaveText(manualWaiting);
    await expect.poll(async () => {
      const response = await sender.request.get(origin + '/api/order', { headers: { Authorization: 'Bearer ' + manualOrder.ownerToken } });
      return (await response.json()).recipientLinkCopied;
    }).toBe(true);
    for (const [url, subject, image] of [[recipient, '엽서', 'postcard'], [copied, '선물', 'gift']]) {
      const landing = await sender.newPage();
      await landing.goto(url.href);
      await expect(landing.getByRole('heading', { name: '보낸분님이 보내고 싶은 ' + (image === 'gift' ? '선물이' : '엽서가') + ' 있어요.' })).toBeVisible();
      await expect(landing.locator('meta[property="og:title"]')).toHaveAttribute('content', new RegExp(subject));
      await expect(landing.locator('.recipient-description')).toHaveText(subject + (image === 'gift' ? '을' : '를') + ' 받을 주소를 입력해 주세요.');
      for (const property of ['og:title', 'og:description']) {
        assert.ok(!(await landing.locator('meta[property="' + property + '"]').getAttribute('content')).includes(draft.senderName));
      }
      await expect(landing.locator('meta[property="og:description"]')).toHaveAttribute('content', /주소/);
      const imageURL = new URL(await landing.locator('meta[property="og:image"]').getAttribute('content'));
      assert.equal(imageURL.href, url.origin + '/mock/' + image + '-preview.png');
      const response = await sender.request.get(imageURL.href);
      assert.equal(response.headers()['content-type'], 'image/png');
      await landing.close();
    }
  });
});

test('깜짝 문구는 복사 확정 때 해당 주문에만 저장되고 받는 분 화면에 반영된다', async () => {
  await withMockShop(chromium, async ({ origin, shareOrigin, device }) => {
    const sender = await device({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
    const receiver = await device({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    async function read(path, token) {
      const response = await sender.request.get(origin + '/api/' + path, { headers: { Authorization: 'Bearer ' + token } });
      assert.equal(response.status(), 200, path);
      return response.json();
    }
    const first = await paidOrder(sender.request, origin, '첫번째');
    const second = await paidOrder(sender.request, origin, '두번째');
    const edit = {
      title: '오늘 너를 위한 ' + '아주긴선물이름'.repeat(8),
      description: '받고 싶은 곳을 알려줘.\n\n' + '긴단어도끝까지보여주는설명'.repeat(11) + '\n기다릴게.',
    };
    const giftPage = await receiver.newPage();
    const giftUrl = shareOrigin + '/gift-address/#' + first.shareToken;
    await giftPage.goto(giftUrl);
    const classicPage = await receiver.newPage();
    await classicPage.goto(shareOrigin + '/address/#' + first.shareToken);
    async function metadata(page) {
      return page.locator('meta[property^="og:"]').evaluateAll(tags => tags.map(tag => [tag.getAttribute('property'), tag.content]));
    }
    const giftMetadata = await metadata(giftPage);
    const classicMetadata = await metadata(classicPage);
    const page = await sender.newPage();
    await openSyntheticCheckout(page, origin, first.ownerToken);
    await page.evaluate(() => {
      window.writtenLinks = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async url => { window.writtenLinks.push(url); },
        write: async ([item]) => { window.writtenLinks.push(await (await item.getType('text/plain')).text()); },
      } });
    });
    const writes = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/order/gift-message') {
        writes.push(request.postDataJSON());
      }
    });
    const share = page.getByRole('button', { name: '받는 분께 주소 입력 링크 보내기' });
    const dialog = page.getByRole('dialog');
    const gift = dialog.getByRole('button', { name: '깜짝 선물로 보내기' });
    const confirm = dialog.getByRole('button', { name: '이 링크 복사하기' });
    const title = dialog.getByRole('textbox', { name: /제목/ });
    const description = dialog.getByRole('textbox', { name: /설명/ });
    const preview = dialog.getByRole('figure');
    const editButton = preview.getByRole('button', { name: '문구 변경', exact: true });
    const done = preview.getByRole('button', { name: '완료', exact: true });
    const cancel = preview.getByRole('button', { name: '취소', exact: true });
    async function expectGiftControl(button) {
      const box = await button.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
      const frame = await button.locator('span').evaluate(span => {
        const rect = span.getBoundingClientRect();
        const scale = rect.height / span.offsetHeight;
        const css = getComputedStyle(span);
        return {
          padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft].map(p => parseFloat(p) * scale),
          bottom: rect.bottom,
        };
      });
      for (const [i, expected] of [6, 12, 6, 12].entries()) assert.ok(Math.abs(frame.padding[i] - expected) < 0.4);
      const touchPoint = { x: box.x + box.width / 2, y: box.y + box.height - 2 };
      assert.ok(touchPoint.y > frame.bottom);
      assert.ok(await button.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), touchPoint));
    }
    await share.click();
    await dialog.getByRole('button', { name: '엽서라고 알려주기' }).click();
    await expect(title).toHaveCount(0);
    await dialog.getByRole('button', { name: '다른 방식 고르기' }).click();
    await gift.click();
    const imageBox = await preview.locator('img').boundingBox();
    await expectGiftControl(editButton);
    const editBox = await editButton.boundingBox();
    assert.ok(editBox.x >= imageBox.x + imageBox.width && Math.abs(editBox.y - imageBox.y) < 1);
    const readTitle = await preview.locator('h1').boundingBox();
    const readDescription = await preview.locator('.recipient-description').boundingBox();
    await editButton.click();
    await expect(title).toBeFocused();
    assert.ok(await title.evaluate(el => el.selectionStart === el.value.length && el.selectionEnd === el.value.length));
    for (const [field, expected] of [[title, readTitle], [description, readDescription]]) {
      const rect = await field.boundingBox();
      assert.ok(Math.abs(rect.x - expected.x) < 1 && Math.abs(rect.y - expected.y) < 1);
      assert.equal(await field.getAttribute('maxlength'), null);
      await expect(field).toHaveCSS('outline-style', 'dashed');
    }
    const cancelBox = await cancel.boundingBox();
    const doneBox = await done.boundingBox();
    await expectGiftControl(cancel);
    await expectGiftControl(done);
    assert.ok(cancelBox.x >= imageBox.x + imageBox.width && doneBox.x - (cancelBox.x + cancelBox.width) >= 8);
    assert.ok(Math.abs(cancelBox.y - imageBox.y) < 1 && Math.abs(doneBox.y - imageBox.y) < 1);
    await title.fill('가나다');
    await title.press('End');
    await title.press('Enter');
    await expect(title).toHaveValue('가나다');
    await description.fill('첫째 줄');
    await description.press('End');
    await description.press('Enter');
    await description.press('Enter');
    await description.pressSequentially('ABC');
    await expect(description).toHaveValue('첫째 줄\n\nABC');
    await title.fill('');
    await expect(confirm).toBeDisabled();
    await description.fill('미리 바꾼 설명');
    await expect(preview.getByRole('button', { name: '기본 문구로 되돌리기' })).toHaveCount(0);
    await cancel.click();
    await expect(editButton).toBeFocused();
    await expect(preview.getByText('보낸분님이 보내고 싶은 선물이 있어요.', { exact: true })).toBeVisible();
    await expect(preview.locator('.recipient-description')).toHaveText('선물을 받을 주소를 입력해 주세요.');
    await editButton.click();
    await title.fill(edit.title);
    await description.fill(edit.description);
    for (const field of [title, description]) {
      assert.ok(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1));
    }
    await done.click();
    await expect(editButton).toBeFocused();
    await expect(preview.getByRole('textbox')).toHaveCount(0);
    await expect(preview.getByText(edit.title, { exact: true })).toBeVisible();
    assert.equal(await preview.locator('.recipient-description').textContent(), edit.description);
    await editButton.click();
    await title.fill('취소할 제목');
    await description.fill('취소할 설명');
    await cancel.click();
    await expect(preview.getByText(edit.title, { exact: true })).toBeVisible();
    assert.equal(await preview.locator('.recipient-description').textContent(), edit.description);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.deepEqual(writes, []);
    assert.deepEqual(await page.evaluate(() => window.writtenLinks), []);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await giftPage.reload();
    await expect(giftPage.getByRole('heading', { name: '보낸분님이 보내고 싶은 선물이 있어요.' })).toBeVisible();
    assert.equal((await read('order', first.ownerToken)).giftMessage, undefined);
    await share.click();
    await gift.click();
    await editButton.click();
    await title.fill(edit.title);
    await description.fill(edit.description);
    await page.route('**/api/order/gift-message', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await confirm.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(title).toHaveValue(edit.title);
    await expect(description).toHaveValue(edit.description);
    assert.deepEqual(await page.evaluate(() => window.writtenLinks), []);
    assert.equal((await read('gift-address', first.shareToken)).giftMessage, undefined);
    const oversized = { ...edit, description: '가'.repeat(2800) };
    await description.fill(oversized.description);
    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('제목이나 설명을 줄여 주세요');
    await expect(page.locator('.paid-entry-title')).toHaveText(/첫번째님께 엽서를 전달할 주소를\s*입력해 주세요\./);
    assert.deepEqual(await page.evaluate(() => window.writtenLinks), []);
    await description.fill(edit.description);
    await confirm.click();
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toBeVisible();
    await expect(page.locator('.paid-entry-title')).toHaveText(/첫번째님의 주소 입력을\s*기다리고 있어요\./);
    assert.deepEqual(writes, [edit, oversized, edit]);
    assert.deepEqual(await page.evaluate(() => window.writtenLinks), [giftUrl]);
    assert.deepEqual((await read('order', first.ownerToken)).giftMessage, edit);
    await giftPage.reload();
    await expect(giftPage.getByRole('heading', { name: edit.title, exact: true })).toBeVisible();
    assert.equal(await giftPage.locator('.recipient-description').textContent(), edit.description);
    await expect(giftPage.locator('.recipient-description')).toHaveCSS('white-space', 'pre-wrap');
    await classicPage.reload();
    await expect(classicPage.getByRole('heading', { name: '보낸분님이 보내고 싶은 엽서가 있어요.' })).toBeVisible();
    await expect(classicPage.getByText(edit.title)).toHaveCount(0);
    assert.deepEqual(await metadata(giftPage), giftMetadata);
    assert.deepEqual(await metadata(classicPage), classicMetadata);
    assert.deepEqual(await read('address', first.shareToken), { registered: false, senderName: draft.senderName });
    assert.equal((await read('order', second.ownerToken)).giftMessage, undefined);
    assert.equal((await read('gift-address', second.shareToken)).giftMessage, undefined);
    const otherGift = await receiver.newPage();
    await otherGift.goto(shareOrigin + '/gift-address/#' + second.shareToken);
    await expect(otherGift.getByRole('heading', { name: '보낸분님이 보내고 싶은 선물이 있어요.' })).toBeVisible();
    await expect(otherGift.getByText(edit.description)).toHaveCount(0);
    await otherGift.close();
    const forbiddenChange = await receiver.request.post(shareOrigin + '/api/order/gift-message', {
      headers: { Origin: shareOrigin, Authorization: 'Bearer ' + first.shareToken },
      data: { title: '다른 문구', description: '수신 화면에서는 수정할 수 없어야 해.' },
    });
    assert.ok([401, 403, 404].includes(forbiddenChange.status()));
    assert.deepEqual((await read('order', first.ownerToken)).giftMessage, edit);

    await page.reload();
    await share.click();
    await gift.click();
    await editButton.click();
    await expect(title).toHaveValue(edit.title);
    await expect(description).toHaveValue(edit.description);
    const writesBeforeCancel = writes.length;
    await title.fill('재방문 후 취소할 제목');
    await description.fill('재방문 후 취소할 설명');
    await cancel.click();
    await expect(editButton).toBeFocused();
    await expect(preview.getByText(edit.title, { exact: true })).toBeVisible();
    assert.equal(await preview.locator('.recipient-description').textContent(), edit.description);
    assert.equal(writes.length, writesBeforeCancel);
    await editButton.click();
    const revised = { title: '어제 준비한 선물이야.', description: '지금 받고 싶은 주소를 적어 줘.' };
    await title.fill(revised.title);
    await description.fill(revised.description);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = () => false;
    });
    await confirm.click();
    await expect(dialog.getByRole('textbox', { name: '받는 분 전용 링크' })).toHaveValue(giftUrl);
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toHaveCount(0);
    await giftPage.reload();
    await expect(giftPage.getByRole('heading', { name: revised.title, exact: true })).toBeVisible();
    await expect(giftPage.getByText(revised.description, { exact: true })).toBeVisible();
    await fillSyntheticAddress(giftPage);
    await expect(giftPage.getByRole('heading', { name: '주소 입력이 완료되었습니다.' })).toBeVisible();
    await classicPage.reload();
    await expect(classicPage.getByRole('heading', { name: '주소 입력이 완료되었습니다.' })).toBeVisible();
    assert.deepEqual(await read('gift-address', first.shareToken), { registered: true });

    // While A is viewing the default preview, B confirms different wording for the same order.
    await openSyntheticCheckout(page, origin, second.ownerToken);
    await expect(page.locator('.paid-entry-title')).toHaveText(/두번째님께 엽서를 전달할 주소를\s*입력해 주세요\./);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async url => { window.lastLink = url; },
    } }));
    const aWrites = writes.length;
    await share.click();
    await gift.click();
    const shownTitle = await preview.locator('h1').innerText();
    const shownDescription = await preview.locator('.recipient-intro p').innerText();
    assert.equal(shownTitle, '보낸분님이 보내고 싶은 선물이 있어요.');
    const otherSender = await device();
    const fromB = await otherSender.request.post(origin + '/api/order/gift-message', {
      headers: { Origin: origin, Authorization: 'Bearer ' + second.ownerToken }, data: edit,
    });
    assert.equal(fromB.status(), 200);
    assert.deepEqual((await read('gift-address', second.shareToken)).giftMessage, edit);
    await expect(preview.getByText(shownTitle, { exact: true })).toBeVisible();
    await expect(preview.getByText(shownDescription, { exact: true })).toBeVisible();
    assert.equal(writes.length, aWrites);
    assert.equal(await page.evaluate(() => window.lastLink), undefined);
    await confirm.click();
    await expect(dialog.getByText('깜짝 선물 링크를 복사했어요', { exact: true })).toBeVisible();
    const copiedUrl = await page.evaluate(() => window.lastLink);
    assert.equal(copiedUrl, shareOrigin + '/gift-address/#' + second.shareToken);
    await giftPage.goto(copiedUrl);
    await expect(giftPage.getByRole('heading', { name: shownTitle, exact: true })).toBeVisible();
    await expect(giftPage.getByText(shownDescription, { exact: true })).toBeVisible();
    assert.deepEqual(await read('gift-address', second.shareToken), { registered: false, senderName: draft.senderName });
    assert.equal((await read('order', second.ownerToken)).giftMessage, undefined);
    await classicPage.goto(shareOrigin + '/address/#' + second.shareToken);
    await expect(classicPage.getByRole('heading', { name: '보낸분님이 보내고 싶은 엽서가 있어요.' })).toBeVisible();
    assert.deepEqual(await metadata(classicPage), classicMetadata);
    assert.deepEqual(await metadata(giftPage), giftMetadata);
    await otherSender.close();
  });
});

test('발신인은 주소 폼에서 검색을 시작하고 검색을 취소해도 입력한 값을 보존한다', async () => {
  await withMockShop(chromium, async ({ origin, device }) => {
    const context = await device();
    const page = await context.newPage();
    await fillPostcard(page, origin);
    await submitReview(page, await openReview(page));
    await page.getByRole('button', { name: '모의 승인' }).click();
    await page.waitForURL('**/complete/**');
    const helper = await page.evaluate(() => window.__POSTCARD_POSTCODE_ORIGIN__);
    assert.notEqual(helper, origin);
    // Exercise the real helper and postMessage boundary with an offline replacement for the public SDK.
    await page.route(helper + '/build/mock-postcode.*', route => route.continue());
    const sdk = 'https://t1.kakaocdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
    const searchRequests = [];
    page.on('request', request => {
      if (request.url().startsWith(helper + '/build/mock-postcode.html') || request.url() === sdk) {
        searchRequests.push(request.url());
      }
    });
    await page.route(sdk, route => route.fulfill({ contentType: 'text/javascript', body: `
      window.kakao = { Postcode: class {
        constructor(options) { this.options = options; }
        embed(container) {
          const frame = document.createElement('iframe');
          container.appendChild(frame);
          const button = frame.contentDocument.createElement('button');
          button.textContent = '테스트 주소 선택';
          button.onclick = () => this.options.oncomplete({zonecode:'04524',address:'서울 중구 세종대로 110'});
          frame.contentDocument.body.appendChild(button);
          this.options.onresize();
        }
      }};
    ` }));
    const open = page.getByRole('button', { name: '우편번호 · 주소 검색하기', exact: true });
    const orderUrl = page.url();
    await open.click();
    const dialog = page.getByRole('dialog', { name: '주소 입력하기' });
    const postcode = dialog.getByRole('textbox', { name: '우편번호', exact: true });
    const base = dialog.getByRole('textbox', { name: '기본주소', exact: true });
    const postcodeSearch = dialog.getByRole('button', { name: /우편번호/ });
    const baseSearch = dialog.getByRole('button', { name: /기본주소/ });
    const detail = dialog.getByLabel(/상세주소/);
    const search = dialog.getByRole('button', { name: /^주소 (?:다시 )?검색$/ });
    const register = dialog.getByRole('button', { name: '주소 등록하기' });
    const back = dialog.getByRole('button', { name: /뒤로/ });
    const result = dialog.frameLocator('iframe[title="카카오 우편번호 검색"]')
      .frameLocator('iframe').getByRole('button', { name: '테스트 주소 선택' });
    await expect(dialog.getByRole('heading', { name: '주소 입력하기' })).toBeFocused();
    await expect(postcodeSearch).toHaveText('우편번호 찾기');
    await expect(baseSearch).toHaveText('도로명·건물명·지번으로 검색');
    await expect(detail).toBeVisible();
    await expect(register).toBeDisabled();
    await dialog.getByRole('button', { name: '닫기', exact: true }).focus();
    for (const control of [postcodeSearch, search, baseSearch]) {
      await page.keyboard.press('Tab');
      await expect(control).toBeFocused();
    }
    assert.deepEqual(searchRequests, []);
    for (const [field, key] of [[postcodeSearch, 'Enter'], [baseSearch, 'Space']]) {
      const before = searchRequests.length;
      await field.press(key);
      await expect(result).toBeVisible();
      assert.equal(searchRequests.length - before, 2, '검색 프레임과 SDK 각각 한 건');
      await back.click();
      await expect(field).toBeFocused();
    }
    const requestsBeforeManual = searchRequests.length;
    await dialog.getByRole('button', { name: '주소 직접 입력' }).click();
    await expect(postcode).toBeFocused();
    await expect(postcode).toHaveAttribute('placeholder', '숫자 5자리');
    await expect(base).toHaveAttribute('placeholder', '예) 서울 중구 세종대로 110');
    await postcode.click();
    await postcode.fill('04500');
    await base.click();
    await base.fill('미제출 테스트 주소');
    await detail.fill('101호');
    await expect(register).toBeEnabled();
    assert.equal(searchRequests.length, requestsBeforeManual);

    await search.click();
    await expect(result).toBeVisible();
    await back.click();
    await expect(search).toBeFocused();
    await expect(base).toBeEditable();
    await expect(base).toHaveValue('미제출 테스트 주소');
    await expect(postcode).toHaveValue('04500');
    await expect(detail).toHaveValue('101호');

    await search.click();
    await expect(result).toBeVisible();
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    const requestsBeforeReopen = searchRequests.length;
    await open.click();
    await expect(dialog.locator('iframe')).toHaveCount(0);
    await expect(base).toHaveValue('미제출 테스트 주소');
    await expect(detail).toHaveValue('101호');
    assert.equal(searchRequests.length, requestsBeforeReopen);

    await search.click();
    await result.click();
    await expect(postcodeSearch).toHaveText('04524');
    await expect(baseSearch).toHaveText('서울 중구 세종대로 110');
    await expect(detail).toBeFocused();
    await detail.fill('202호');
    await dialog.getByRole('button', { name: '닫기' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await expect(page).toHaveURL(orderUrl);
    await open.click();
    await expect(detail).toHaveValue('202호');
    await expect(register).toBeEnabled();
    await page.route(sdk, route => route.abort());
    await baseSearch.click();
    await expect(page.getByText('주소 검색을 불러오지 못했어요. 주소를 직접 입력해 주세요.')).toBeVisible();
    await expect(base).toBeEditable();
    await expect(base).toHaveValue('서울 중구 세종대로 110');
    await expect(detail).toHaveValue('202호');
    await postcode.fill('12');
    await expect(register).toBeDisabled();
    await postcode.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await open.click();
    await expect(postcode).toHaveValue('12');
    await expect(register).toBeDisabled();
  });
});

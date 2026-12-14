import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';
import { expect } from 'playwright/test';
import { customerPolicy } from '../mock/customer-policy.mjs';
import { start } from '../server/dev.mjs';
import { salesIssues } from '../server/sales-policy.mjs';
import { withCustomerFooter } from './customer-footer.mjs';

const topics = ['개인정보 처리방침', '배송·취소·환불', '이용약관', '사업자 정보'];

test('홈 푸터 네 항목은 판매 전 초안이며, 최초 주문과 재조회·모의 결제와 페이앱을 구분한다', () => {
    const notices = customerPolicy();
    assert.deepEqual(notices.map(item => item.title), topics);
    for (const item of notices) assert.match(item.paragraphs[0], /초안|확정 전/);
    const [privacy, shipping, terms] = notices.map(item => item.paragraphs.join(' '));
    assert.match(terms, /휴대전화 인증 없이 주문/);
    assert.match(terms, /내 엽서 확인하기.*본인 확인/);
    assert.match(terms, /모의 결제.*청구되지 않아요.*모의 승인 후에도.*발송될 수 있어요/);
    assert.match(terms, /페이앱 결제창/);
    assert.match(privacy, /마지막으로 본문을 수정한 뒤 최대 24시간/);
    assert.match(privacy, /편지 원문과 주소를 언제까지 보관.*확정 전/);
    assert.match(privacy, /손으로 옮겨/);
    for (const partner of ['솔라피', '페이앱', 'PostHog']) assert.ok(privacy.includes(partner));
    assert.match(shipping, /주문제작이라는 이유만으로 철회가 제한되지는 않아요/);
    assert.match(shipping, /반송·분실/);
    assert.match(shipping, /제안 단계/);
    assert.match(shipping, /국내 우편료 포함 3,900원/);
    assert.match(shipping, /주소 등록 후 1~2영업일.*제작.*발송.*목표.*우편 배달.*별도/);
    assert.match(shipping, /잘못 제작.*재발송 비용은 저희가 부담/);
    assert.match(shipping, /원래 결제 수단.*취소.*결제사에 요청/);
    assert.match(shipping, /1:1 문의.*본인 확인 후.*관련 엽서.*선택.*주문번호를 직접 적지 않아도/);
    assert.match(shipping, /환급 기한.*3영업일/);
    assert.doesNotMatch(shipping, /환불 불가|철회 불가|취소 불가|동의한 것으로/);

    const footer = withCustomerFooter('<!-- customer-notices -->', { env: {} });
    for (const topic of topics) assert.ok(footer.includes('<summary>' + topic + '</summary>'));
    assert.doesNotMatch(footer, /\/inquiries\//);
});

test('판매자 정보는 공개용 항목만 사용하고 신고값이 없으면 해당 문단을 생략한다', () => {
    const sellerText = seller => customerPolicy(seller).find(item => item.id === 'seller').paragraphs.join('\n');
    const initial = sellerText();
    assert.match(initial, /서비스명 · 오렌지포스트카드/);
    assert.match(initial, /운영자 · 김찬수/);
    assert.doesNotMatch(initial, /통신판매업|신고|면제/);
    assert.equal(sellerText({ report: '   ' }), initial);
    assert.match(initial, /1:1 문의/);
    assert.doesNotMatch(initial, /대표자 · 김찬수|@|\d{2,3}-\d{2,4}-\d{4}/);
    assert.equal(sellerText(null), initial);
    assert.equal(sellerText({ company: '  ', registration: 123, report: null, phone: {}, email: ['비공개'] }), initial);
    assert.equal(sellerText(Object.create({ address: '비공개' })), initial);
    const supplied = sellerText({
        company: '  예시상호  ', registration: '예시등록', report: '예시신고', address: '예시사업장',
        phone: '예시대표번호', email: 'support@example.invalid', personalPhone: '비공개', home: '비공개',
    });
    for (const line of ['상호 · 예시상호', '사업자등록번호 · 예시등록', '통신판매업 신고 · 예시신고',
        '사업장 주소 · 예시사업장', '고객 문의 전화 · 예시대표번호', '고객 문의 이메일 · support@example.invalid']) {
        assert.ok(supplied.split('\n').includes(line));
    }
    assert.match(supplied, /초안/);
    assert.doesNotMatch(supplied, /공개 정보 준비 중|비공개/);
    assert.equal(sellerText(), initial);
});

const paidEnv = {
    POSTCARD_PAYMENT_PROVIDER: 'payapp', POSTCARD_POLICY_APPROVED: '1',
    PAYAPP_USERID: 'private-test-user', PAYAPP_LINKKEY: 'private-test-key',
    PAYAPP_LINKVAL: 'private-test-link', PAYAPP_REQUESTKEY: 'private-test-request',
    POSTCARD_SELLER_COMPANY: '예시상호 <공개> $&', POSTCARD_SELLER_REGISTRATION: '예시등록',
    POSTCARD_SELLER_ADDRESS: '예시사업장',
    POSTCARD_SELLER_PHONE: '예시대표번호', POSTCARD_SELLER_EMAIL: 'support@example.invalid',
};

function renderFooter(env) {
    const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const footer = home.match(/<footer class="policy-footer">[\s\S]*?<\/footer>/)[0];
    return withCustomerFooter(footer, { inquiries: true, env });
}

test('홈 푸터는 기본 판매 조건을 지키고 통신판매업 신고값이 없으면 신고 문단만 생략한다', () => {
    const paid = renderFooter(paidEnv);
    assert.doesNotMatch(paid, /판매 준비|판매 전|초안|확정 전|확정되지|미확정|제안 단계|검토 중|준비 중|확인 중|모의|private-test|customer-notices/);
    assert.match(paid, /예시상호 &lt;공개&gt; \$&amp;/);
    for (const value of ['예시등록', '예시사업장', '예시대표번호', 'support@example.invalid']) {
        assert.ok(paid.includes(value));
    }
    assert.doesNotMatch(paid, /통신판매업|신고|면제/);
    assert.deepEqual(salesIssues(paidEnv), []);
    for (const report of ['', '   ']) {
        const env = { ...paidEnv, POSTCARD_SELLER_REPORT: report };
        assert.deepEqual(salesIssues(env), []);
        assert.equal(renderFooter(env), paid);
    }
    const withReport = renderFooter({ ...paidEnv, POSTCARD_SELLER_REPORT: ' 예시신고 ' });
    const paragraph = '<p>통신판매업 신고 · 예시신고</p>';
    assert.ok(withReport.includes(paragraph));
    assert.equal(withReport.replace(paragraph, ''), paid);
    assert.match(paid, /페이앱 결제창/);
    assert.match(paid, /국내 우편료 포함 3,900원/);
    assert.match(paid, /1~2영업일/);
    assert.match(paid, /PostHog 미국 수집 서버/);
    assert.match(paid, /href="\/inquiries\/"/);
    assert.equal((paid.match(/<details>/g) || []).length, 4);
    const eu = renderFooter({ ...paidEnv, POSTCARD_POSTHOG_REGION: 'eu' });
    assert.match(eu, /PostHog 유럽연합\(EU\) 수집 서버/);
    assert.doesNotMatch(eu, /PostHog 미국/);

    const drafts = [
        {}, { ...paidEnv, POSTCARD_PAYMENT_PROVIDER: 'mock' }, { ...paidEnv, POSTCARD_POLICY_APPROVED: '0' },
        ...Object.keys(paidEnv).map(key => ({ ...paidEnv, [key]: undefined })),
    ];
    for (const env of drafts) {
        assert.ok(salesIssues(env).length > 0);
        const draft = renderFooter(env);
        assert.match(draft, /판매 준비 중/);
        assert.match(draft, /검토 중인 초안/);
        assert.match(draft, /모의 결제는 실제 금액이 청구되지 않아요/);
        assert.doesNotMatch(draft, /private-test/);
    }
});

test('홈 푸터는 정책 승인과 명시적인 등록번호 보류가 함께 있을 때만 번호 없이 판매용 안내를 보여 준다', () => {
    const pending = { ...paidEnv, POSTCARD_SELLER_REGISTRATION: '', POSTCARD_SELLER_REGISTRATION_PENDING: '1' };
    const paid = renderFooter(paidEnv);
    const noNumber = paid.replace('<p>사업자등록번호 · 예시등록</p>', '');
    assert.doesNotMatch(noNumber, /사업자등록번호|신고|면제|준비 중/);
    for (const value of [undefined, '', '   ']) {
        const env = { ...pending, POSTCARD_SELLER_REGISTRATION: value };
        assert.deepEqual(salesIssues(env), []);
        assert.equal(renderFooter(env), noNumber);
    }
    assert.equal(renderFooter({ ...paidEnv, POSTCARD_SELLER_REGISTRATION_PENDING: '1' }), paid);
    const reported = renderFooter({ ...pending, POSTCARD_SELLER_REPORT: '예시신고' });
    assert.match(reported, /통신판매업 신고 · 예시신고/);
    assert.doesNotMatch(reported, /사업자등록번호|판매 준비/);

    for (const key of ['POSTCARD_SELLER_REGISTRATION_PENDING', 'POSTCARD_POLICY_APPROVED']) {
        for (const value of [undefined, '', '0', 'true', ' 1', '1 ']) {
            const env = { ...pending, [key]: value };
            assert.ok(salesIssues(env).some(issue => issue.includes('registration')));
            assert.match(renderFooter(env), /사업자등록번호 · 공개 정보 준비 중/);
        }
    }
    for (const field of ['company', 'address', 'phone', 'email']) {
        const env = { ...pending, ['POSTCARD_SELLER_' + field.toUpperCase()]: '  ' };
        assert.ok(salesIssues(env).some(issue => issue.includes(field)));
        assert.match(renderFooter(env), /판매 준비 중/);
    }
});

async function expectNoPolicies(page) {
    await expect(page.locator('.policy-footer, .customer-notices, .policy-choices, .policy-copy')).toHaveCount(0);
    for (const title of topics) await expect(page.locator('body')).not.toContainText(title);
    await expect(page.getByText('1:1 문의하기 (새 탭)', { exact: true })).toHaveCount(0);
}

for (const [engine, width] of [[webkit, 320], [chromium, 390]]) {
    test('정책은 홈에서만 펼치고 주문 확인과 두 주소 화면에는 미리보기 단문만 남긴다 (' + engine.name() + ')', async t => {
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
        await expect(footer.locator('summary')).toHaveText(topics);
        for (const title of topics) {
            const summary = footer.getByText(title, { exact: true });
            await summary.click();
            const copy = footer.locator('details[open] .policy-copy');
            await expect(copy).toBeVisible();
            await expect(copy.locator('p')).toHaveText(customerPolicy().find(item => item.title === title).paragraphs);
            await summary.click();
            await expect(copy).toHaveCount(0);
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
        await expect(review.locator('.policy-note')).toHaveText('지금은 판매 준비 중이에요. 모의 결제라 실제로 청구되지 않아요.');
        await expectNoPolicies(page);
        const pay = review.getByRole('button', { name: '3,900원 결제하기' });
        await pay.scrollIntoViewIfNeeded();
        await expect(pay).toBeInViewport({ ratio: 1 });
        await expect(review.locator('.message-preview')).toHaveText('안내 테스트');
        await expect(pay).toBeEnabled();

        for (const name of ['address', 'gift-address']) {
            await page.goto(origin + '/' + name + '/#' + 'a'.repeat(64));
            await expect(page.locator('.policy-note')).toHaveText('주소는 우편 발송에 쓰며, 보관 기간은 미정이에요. 미리보기에서는 예시 주소를 입력해 주세요.');
            await expectNoPolicies(page);
            if (name === 'gift-address') await expect(page.locator('body')).not.toContainText(/엽서|포스트카드|3,?900/);
            await page.getByRole('button', { name: '주소 직접 입력' }).click();
            await page.getByLabel('기본주소', { exact: true }).fill('모의시 테스트로');
            await expectNoPolicies(page);
            await expect(page.getByLabel('기본주소', { exact: true })).toHaveValue('모의시 테스트로');
        }
        assert.deepEqual(submissions, []);
    });
}

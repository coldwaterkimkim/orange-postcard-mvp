import { publicSeller, salesIssues } from '../server/sales-policy.mjs';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { customerPolicy } from '../mock/customer-policy.mjs';

// The static landing build has no inquiry route. Keep these disclosures usable without JS.
export function withCustomerFooter(html, { inquiries = false, env = process.env } = {}) {
    const marker = '<!-- customer-notices -->';
    if (!html.includes(marker)) throw new Error('홈의 고객 안내 위치를 확인해 주세요.');
    const mode = salesIssues(env).length === 0 ? 'paid' : 'draft';
    const policy = customerPolicy(publicSeller(env), { mode, region: env.POSTCARD_POSTHOG_REGION });
    const notices = policy.map(({ id, title, paragraphs }) =>
        h('details', { key: id },
            h('summary', null, title),
            h('div', { className: 'policy-copy' }, paragraphs.map(text => h('p', { key: text }, text)))));
    notices.unshift(h('p', { key: 'status' }, mode === 'paid'
        ? '아래 항목을 눌러 이용 조건과 배송·환불 기준을 확인해 주세요.'
        : '판매 준비 중이에요. 사업자 정보와 이용 조건은 아직 확정되지 않았어요.'));
    if (inquiries) notices.push(h('a', { key: 'inquiry', href: '/inquiries/' }, '고객 문의하기'));
    return html.replace(marker, () => renderToStaticMarkup(notices));
}

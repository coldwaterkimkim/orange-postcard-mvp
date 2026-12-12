import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { customerPolicy } from '../mock/customer-policy.mjs';

// The static landing build has no inquiry route. Keep these disclosures usable without JS.
export function withCustomerFooter(html, { inquiries = false } = {}) {
    const marker = '<!-- customer-notices -->';
    if (!html.includes(marker)) throw new Error('홈의 고객 안내 위치를 확인해 주세요.');
    const notices = customerPolicy().map(({ id, title, paragraphs }) =>
        h('details', { key: id },
            h('summary', null, title),
            h('div', { className: 'policy-copy' }, paragraphs.map(text => h('p', { key: text }, text)))));
    if (inquiries) notices.push(h('a', { key: 'inquiry', href: '/inquiries/' }, '고객 문의하기'));
    return html.replace(marker, renderToStaticMarkup(notices));
}

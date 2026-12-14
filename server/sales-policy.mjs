import { merchant } from './payapp.mjs';

// Public disclosures are distinct from the seller's private credentials.
// Draft copy is never, in itself, the seller's approval to open checkout.
export const salesBlockers = Object.freeze([
    '상호·사업장 주소·문의 전화와 이메일, 사업자등록번호 또는 등록번호 입력 보류',
    '이용약관과 결제·공급 시기, 주소 미등록 처리 기준',
    '취소·청약철회·환불·반송·재발송 기준',
    '개인정보 처리방침, 수신인 정보 처리 근거와 위탁·국외 이전 검토',
    '거래 증빙과 제작용 원문·주소의 구분 보관 및 파기 기준',
]);

const requiredSellerFields = ['company', 'address', 'phone', 'email'];

export function publicSeller(env = process.env) {
    return Object.fromEntries([...requiredSellerFields, 'registration', 'report'].map(field =>
        [field, env['POSTCARD_SELLER_' + field.toUpperCase()]?.trim() || '']));
}

export function isMockProvider(provider = process.env.POSTCARD_PAYMENT_PROVIDER) {
    return provider === undefined || provider === 'mock';
}

export function salesIssues(env = process.env) {
    const issues = [];
    if (env.POSTCARD_PAYMENT_PROVIDER !== 'payapp') issues.push('결제 수단을 payapp으로 지정해 주세요.');
    if (!merchant(env)) issues.push('페이앱 판매자 연동 정보를 확인해 주세요.');
    const approved = env.POSTCARD_POLICY_APPROVED === '1';
    if (!approved) issues.push(...salesBlockers);
    const seller = publicSeller(env);
    const missing = requiredSellerFields.filter(field => !seller[field]);
    const registrationPending = approved && env.POSTCARD_SELLER_REGISTRATION_PENDING === '1';
    if (!seller.registration && !registrationPending) missing.push('registration');
    if (missing.length) issues.push('판매자 공개 정보 확인 필요 (' + missing.join(', ') + ')');
    return issues;
}

export function assertSalesBuild() {
    if (isMockProvider()) return;
    const issues = salesIssues();
    if (issues.length) throw Error('유료 판매 설정을 확인해 주세요.\n- ' + issues.join('\n- '));
}

// Preview only. A provider setting cannot approve a draft policy or enable sales.
// Revisit this allowlist with the approved disclosures and actual checkout integration.
export const salesBlockers = Object.freeze([
    '사업자 정보·문의처와 통신판매업 신고 여부',
    '이용약관과 결제·공급 시기, 주소 미등록 처리 기준',
    '취소·청약철회·환불·반송·재발송 기준',
    '개인정보 처리방침, 수신인 정보 처리 근거와 위탁·국외 이전 검토',
    '거래 증빙과 제작용 원문·주소의 구분 보관 및 파기 기준',
]);

export function isMockProvider(provider = process.env.POSTCARD_PAYMENT_PROVIDER) {
    return provider === undefined || provider === 'mock';
}

export function assertMockBuild() {
    if (!isMockProvider()) {
        throw new Error('판매 정책 승인 전에는 모의 결제만 허용됩니다. 미확정 항목\n- ' + salesBlockers.join('\n- '));
    }
}

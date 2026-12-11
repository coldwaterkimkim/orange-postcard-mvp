const brand = '[오렌지포스트카드] ';
export const orderLinkLabel = '내 주문 보기';
export const replyLinkLabel = '답변 확인하기';

export function paidNotice(amount) {
    return brand + `엽서 1장(${amount.toLocaleString('ko-KR')}원) 결제가 완료되었습니다.\n` +
        '내 주문에서 주소를 입력하거나, 받는 분께 보낼 주소 입력 링크를 복사해 주세요.';
}
export const addressNotice = brand + '받는 분의 주소가 등록되었습니다.';
export const shippedNotice = brand + '엽서를 우편으로 발송했습니다.';
export const replyNotice = brand + '남겨주신 문의에 답변이 등록되었습니다.';

export function verificationNotice(code) {
    return brand + `인증번호는 ${code}입니다. 3분 안에 입력해 주세요.`;
}

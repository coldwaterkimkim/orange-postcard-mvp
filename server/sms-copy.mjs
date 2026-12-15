const brand = '[오렌지포스트카드] ';
export const orderLinkLabel = '내 엽서 확인하기';
export const replyLinkLabel = '답변 확인하기';

export function paidNotice(amount) {
    return brand + `엽서 1장(${amount.toLocaleString('ko-KR')}원) 결제가 완료되었습니다.\n` +
        '받는 분의 주소를 입력하거나 주소 입력 링크를 공유해 주세요.';
}
export const reminder24Notice = brand + '결제하신 엽서의 주소가 아직 등록되지 않았습니다.';
export const reminder72Notice = brand + '엽서 제작을 위해 받는 분의 주소를 등록해 주세요.';
export const orderLookupPath = locator => '/my-postcards/#r=' + encodeURIComponent(locator);
export const addressNotice = brand + '받는 분의 주소가 등록되었습니다.';
// Old local inbox rows may have only shippedAt, with no number or arrival notification.
export const legacyShippedNotice = brand + '엽서를 우편으로 발송했습니다.';
export const shippedNotice = brand + '엽서를 발송했습니다.\n우편함에 도착하면 다시 안내해 드리겠습니다.';
export const shippedLinkLabel = '배송 확인하기';
export const arrivalNotice = brand + '엽서가 받는 분의 우편함에 도착했습니다.';
export const arrivalLookupPath = locator => '/my-postcards/?via=arrival#r=' + encodeURIComponent(locator);
export const replyNotice = brand + '남겨주신 문의에 답변이 등록되었습니다.';

export function verificationNotice(code) {
    return brand + `인증번호는 ${code}입니다. 3분 안에 입력해 주세요.`;
}

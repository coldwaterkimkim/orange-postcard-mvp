export function orderNumberLabel({ orderId, postcardNumber }) {
    if (postcardNumber) {
        const [, month, day] = postcardNumber.day.split('-');
        return `${Number(month)}월 ${Number(day)}일 ${postcardNumber.sequence}번째 엽서`;
    }
    return `주문번호 끝 ${orderId.slice(-8)}`;
}

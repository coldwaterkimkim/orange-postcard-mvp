export function orderNumberLabel({ orderId, postcardNumber }) {
    if (postcardNumber) {
        const [, month, day] = postcardNumber.day.split('-');
        return `${Number(month)}월 ${Number(day)}일 ${postcardNumber.sequence}번째 엽서`;
    }
    return `주문번호 끝 ${orderId.slice(-8)}`;
}

export function recipientLabel(name, particle = '께') {
    const recipient = name?.trim();
    if (!recipient) return '받는 분' + particle;
    return (recipient.endsWith('님') ? recipient : recipient + '님') + particle;
}

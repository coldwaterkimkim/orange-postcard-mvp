export const fulfillmentStates = ['awaiting_address', 'ready_to_produce', 'ready_to_ship', 'shipped', 'delivered'];

export const customerStageLabels = {
    awaiting_address: '주소 입력 필요',
    ready_to_produce: '제작 단계',
    ready_to_ship: '발송 대기',
    shipped: '배송 중',
    delivered: '도착 완료',
};

export function fulfillmentState(order) {
    if (fulfillmentStates.includes(order.fulfillmentStatus)) return order.fulfillmentStatus;
    return order.addressRegistered ? 'ready_to_produce' : 'awaiting_address';
}

export function validTrackingNumber(value) {
    return typeof value === 'string' && /^[0-9]{13}$/.test(value);
}

export function trackingURL(number) {
    return validTrackingNumber(number)
        ? 'https://service.epost.go.kr/trace.RetrieveDomRigiTraceList.comm?sid1=' + number : null;
}

// Older shipments have no postal registration number or subsequent arrival event.
export function legacyShipment(order) {
    return order.fulfillmentStatus === 'shipped' && !validTrackingNumber(order.trackingNumber);
}

export function fulfillmentFinished(order) {
    return order.fulfillmentStatus === 'delivered' || legacyShipment(order);
}

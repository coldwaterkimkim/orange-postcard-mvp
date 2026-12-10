export const fulfillmentStates = ['awaiting_address', 'ready_to_produce', 'ready_to_ship', 'shipped'];

export const customerStageLabels = {
    awaiting_address: '주소 입력 필요',
    ready_to_produce: '제작 단계',
    ready_to_ship: '발송 대기',
    shipped: '발송 완료',
};

export function fulfillmentState(order) {
    if (fulfillmentStates.includes(order.fulfillmentStatus)) return order.fulfillmentStatus;
    return order.addressRegistered ? 'ready_to_produce' : 'awaiting_address';
}

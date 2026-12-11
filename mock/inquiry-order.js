import { orderNumberLabel, recipientLabel } from './order-label.mjs';
import { customerStageLabels } from './fulfillment.js';

const paymentLabels = {
    pending: '결제 대기', processing: '결제 확인 중', paid: '결제 완료', failed: '결제 실패', cancelled: '결제 취소',
};

export function inquiryOrderLabel(order) {
    return [recipientLabel(order.receiverName), orderNumberLabel(order), paymentLabels[order.status],
        customerStageLabels[order.fulfillmentStatus]].filter(Boolean).join(' · ');
}

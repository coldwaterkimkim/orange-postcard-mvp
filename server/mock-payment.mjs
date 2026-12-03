import { HttpError, fields } from './input.mjs';

const outcomes = { approve: 'paid', cancel: 'cancelled', fail: 'failed', delay: 'processing' };

export const mockPayment = {
    checkoutUrl(order) {
        const page = order.status === 'paid' ? 'complete' : 'pay';
        return '/' + page + '/#' + order.ownerToken;
    },
    result(body) {
        fields(body, ['outcome']);
        if (typeof body.outcome !== 'string' || !Object.hasOwn(outcomes, body.outcome)) {
            throw new HttpError(400, '결제 결과를 확인해 주세요.');
        }
        const status = outcomes[body.outcome];
        return { status, dueAt: status === 'processing' ? Date.now() + 2000 : null };
    },
};

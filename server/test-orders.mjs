import { randomInt, randomUUID } from 'node:crypto';
import { fields, HttpError } from './input.mjs';
import { atPort } from './postcode.mjs';

const stages = ['awaiting_address', 'ready_to_produce', 'ready_to_ship', 'shipped', 'delivered', 'failed', 'cancelled'];

// Follow the same approvals, number allocation, message and fulfillment rules as manual checkout.
// This function is bound only to the disposable shop. No client-supplied contact or address fields.
function seedOrder(store, stage) {
    const { orderId, ownerToken } = store.create({
        requestId: randomUUID(), message: '테스트용 엽서입니다. 실제로 발송하지 않아요.',
        senderName: '테스트발신', senderPhone: '01000000000',
        receiverName: '테스트수신', receiverPhone: '01000000001',
    });
    const paid = stage !== 'failed' && stage !== 'cancelled';
    store.applyPaymentResult(ownerToken, { status: paid ? 'paid' : stage, dueAt: null });
    if (paid && stage !== 'awaiting_address') {
        store.registerAddress(ownerToken, { postcode: '00000', baseAddress: '가상시 테스트로', detailAddress: '테스트동' });
        if (['ready_to_ship', 'shipped', 'delivered'].includes(stage)) store.fulfillment.advance(orderId, 'produce', {});
        if (stage === 'shipped' || stage === 'delivered') {
            const trackingNumber = String(randomInt(10 ** 13)).padStart(13, '0');
            store.fulfillment.advance(orderId, 'ship', { trackingNumber });
            if (stage === 'delivered') store.fulfillment.advance(orderId, 'deliver', { expectedTrackingNumber: trackingNumber });
        }
    }
    const order = store.order(ownerToken);
    return {
        orderId, stage: order.fulfillmentStatus ?? order.status, ownerToken,
        ...(order.shareToken && { shareToken: order.shareToken }),
    };
}

// Only the isolated server can exchange a sample ID for one tab's checkout access.
// Do not return owner tokens to the parent admin page, URLs or the general order list.
export function testSamples(store) {
    const tokens = new Map();
    return {
        seed(stage) {
            const { ownerToken, ...sample } = seedOrder(store, stage);
            tokens.set(sample.orderId, ownerToken);
            return sample;
        },
        access(orderId) {
            const ownerToken = tokens.get(orderId);
            if (!ownerToken) throw new HttpError(404, '테스트 주문을 찾을 수 없어요.');
            return { ownerToken, status: store.order(ownerToken).status };
        },
    };
}

// One on-demand, loopback-only shop per dev server. Discard its entire SQLite connection
// and origin on reset. Neither the local file DB nor its SMS relay can see this shop.
export function testOrders(startShop) {
    let current;
    async function close() {
        const previous = current;
        current = undefined;
        if (previous) await (await previous).close();
    }
    return {
        close,
        async handle(action, body, origin) {
            fields(body, action === 'create' ? ['stage'] : []);
            if (action === 'reset') {
                await close();
                return { ok: true };
            }
            if (action === 'create' && !stages.includes(body.stage)) {
                throw new HttpError(400, '시작할 단계를 선택해 주세요.');
            }
            const pending = current ??= startShop();
            let shop;
            try { shop = await pending; }
            catch (error) {
                if (current === pending) current = undefined;
                throw error;
            }
            if (pending !== current) throw new HttpError(409, '테스트 주문을 초기화했어요.');
            return { origin: atPort(origin, shop.port), ...(action === 'create' && shop.seed(body.stage)) };
        },
    };
}

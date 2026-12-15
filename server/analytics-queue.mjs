import { randomUUID } from 'node:crypto';
import { capture, isAnalyticsId } from './analytics.mjs';

// The DB and SQLite producers have the same result vocabulary. A field allowed
// for one event (e.g. purchase amount) must not leak through a different one.
const purchase = ['order_key', 'provider', 'amount'];
const failure = ['order_key', 'provider', 'reason_code'];
const order = ['order_key'];
const message = ['message_kind', 'message_key'];
const delivered = [...message, 'delivery_duration'];
const required = {
    order_created: purchase, payment_succeeded: purchase, payment_failed: failure, payment_cancelled: failure,
    address_registered: ['order_key', 'actor', 'version', 'method', 'share_mode'],
    production_ready: ['order_key', 'version'], production_completed: order, shipment_registered: order,
    shipment_delivered: order, shipment_exception: order,
    order_held: order, address_correction_requested: order, shipment_returned: order, shipment_resent: order,
    verification_succeeded: ['purpose', 'duration'], verification_failed: ['purpose', 'reason_code'],
    inquiry_submitted: ['inquiry_key', 'guest', 'linked_order'], reply_notification_enabled: ['inquiry_key'],
    inquiry_answered: ['inquiry_key', 'response_duration'], reply_sms_delivered: [...delivered, 'inquiry_key'],
    sms_queued: message, sms_delivered: delivered, sms_failed: message,
};
const visit = ['journey_id', 'visit_id'];
const reference = ['order_key', 'inquiry_key'];
const optional = {
    order_created: visit, payment_succeeded: visit, payment_failed: visit, payment_cancelled: visit,
    address_registered: [...visit, 'share_key', 'elapsed'], inquiry_submitted: order,
    sms_queued: reference, sms_delivered: reference, sms_failed: reference,
};

const enums = {
    provider: ['mock', 'other', 'payapp'],
    actor: ['sender', 'verified_sender', 'recipient_link', 'unknown'],
    method: ['manual', 'search', 'unknown'],
    share_mode: ['postcard', 'gift', 'none', 'unknown'],
    purpose: ['lookup', 'inquiry', 'reply_notification', 'link_order', 'unknown'],
    reason_code: ['failed', 'cancelled', 'invalid_or_expired'],
    message_kind: ['otp', 'paid', 'address', 'shipped', 'arrival', 'reply', 'reminder', 'reminder24', 'reminder72', 'other'],
};
function safeProperty([name, value]) {
    if (Object.hasOwn(enums, name)) return enums[name].includes(value);
    if (['order_key', 'inquiry_key', 'message_key', 'share_key', 'journey_id', 'visit_id'].includes(name)) return isAnalyticsId(value);
    if (['guest', 'linked_order'].includes(name)) return typeof value === 'boolean';
    return ['elapsed', 'duration', 'response_duration', 'delivery_duration', 'amount', 'version'].includes(name)
        && Number.isSafeInteger(value) && value >= 0;
}

// Fail closed if a future producer accidentally queues an unreviewed property.
// Do not expose or log the rejected event. The row remains available for repair.
export function safeResult({ event, uuid, properties, distinct_id, timestamp }) {
    return typeof event === 'string' && Object.hasOwn(required, event) && isAnalyticsId(uuid) && isAnalyticsId(distinct_id) &&
        typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString() === timestamp &&
        properties && typeof properties === 'object' && !Array.isArray(properties) &&
        required[event].every(key => Object.hasOwn(properties, key)) &&
        Object.entries(properties).every(entry =>
            (required[event].includes(entry[0]) || optional[event]?.includes(entry[0])) && safeProperty(entry));
}

export async function drainAnalytics(queue, deliver, limit = 25) {
    const counts = { sent: 0, retry: 0, rejected: 0, stale: 0 };
    for (let i = 0; i < limit; i++) {
        const item = await queue.claim();
        if (!item) break;
        let result = 'rejected';
        if (safeResult(item)) {
            try {
                // A policy exclusion is permanent. Only transport errors need a retry.
                result = await deliver(item) === false ? 'rejected' : 'sent';
            } catch { result = 'retry'; }
        }
        const applied = await queue.finish(item.uuid, item.lease, result);
        counts[applied ? result : 'stale']++;
        if (result === 'retry') break;
    }
    return counts;
}

// Local queues deliberately have no network transport. Tests inject an in-memory receipt.
export function sqliteQueue(db, clock = Date.now) {
    const claim = db.prepare(`UPDATE analytics_outbox SET lease=?, nextMs=?, attempts=attempts+1
        WHERE rowid=(SELECT rowid FROM analytics_outbox WHERE nextMs<=? ORDER BY nextMs,rowid LIMIT 1)
        RETURNING uuid, event, properties, distinctId AS distinct_id, occurredMs, lease`);
    const finish = db.prepare(`UPDATE analytics_outbox SET lease=NULL,
        nextMs=CASE WHEN ?='retry' THEN ?+min(3600000,5000*(1 << min(attempts-1,10))) END,
        sentMs=CASE WHEN ?='sent' THEN ? END, rejected=(?='rejected') WHERE uuid=? AND lease=?`);
    return {
        claim() {
            const now = clock();
            const row = claim.get(randomUUID(), now + 60000, now);
            if (!row) return null;
            const { occurredMs, properties, ...item } = row;
            return { ...item, properties: JSON.parse(properties), timestamp: new Date(occurredMs).toISOString() };
        },
        finish(uuid, lease, result) {
            const now = clock();
            return finish.run(result, now, result, now, result, uuid, lease).changes === 1;
        },
    };
}

export function productionDelivery(config, send) {
    return item => {
        if (item.production !== true || item.properties.provider === 'mock') return false;
        return capture(config, item, 'server', send);
    };
}

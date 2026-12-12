import { randomUUID } from 'node:crypto';
import { capture, isAnalyticsId } from './analytics.mjs';

const resultNames = new Set(`
    order_created payment_succeeded payment_failed payment_cancelled address_registered
    production_ready production_completed shipment_registered order_held address_correction_requested
    shipment_returned shipment_resent verification_succeeded verification_failed inquiry_submitted
    reply_notification_enabled inquiry_answered reply_sms_delivered sms_queued sms_delivered sms_failed
`.trim().split(/\s+/));

const enums = {
    provider: ['mock', 'other'],
    actor: ['sender', 'verified_sender', 'recipient_link', 'unknown'],
    method: ['manual', 'search', 'unknown'],
    share_mode: ['postcard', 'gift', 'none', 'unknown'],
    purpose: ['lookup', 'inquiry', 'reply_notification', 'link_order', 'unknown'],
    reason_code: ['failed', 'cancelled', 'invalid_or_expired'],
    message_kind: ['otp', 'paid', 'address', 'shipped', 'reply', 'reminder', 'reminder24', 'reminder72', 'other'],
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
    return resultNames.has(event) && isAnalyticsId(uuid) && isAnalyticsId(distinct_id) &&
        typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString() === timestamp &&
        properties && typeof properties === 'object' && !Array.isArray(properties) &&
        (!event.includes('sms_') || isAnalyticsId(properties.message_key)) &&
        Object.entries(properties).every(safeProperty);
}

export async function drainAnalytics(queue, deliver, limit = 25) {
    const counts = { sent: 0, retry: 0, rejected: 0, stale: 0 };
    for (let i = 0; i < limit; i++) {
        const item = await queue.claim();
        if (!item) break;
        let result = 'rejected';
        if (safeResult(item)) {
            try {
                await deliver(item);
                result = 'sent';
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
        if (!item.production || item.properties.provider === 'mock') throw Error('Test event');
        return capture(config, item, 'server', send);
    };
}

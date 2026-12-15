import { randomUUID } from 'node:crypto';
import { safeResult } from './analytics-queue.mjs';

const seconds = (from, to) => Math.max(0, Math.floor((to - from) / 1000));

// TEMP triggers belong to this application connection. Older DBs, imports and
// read-only tools need no custom SQLite functions and never replay past results.
export function openAnalytics(db, clock) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_orders (
            orderId TEXT PRIMARY KEY REFERENCES orders(orderId) ON DELETE CASCADE,
            orderKey TEXT NOT NULL UNIQUE, shareKey TEXT NOT NULL UNIQUE, distinctId TEXT NOT NULL, visitId TEXT, journeyId TEXT,
            addressVersion INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS analytics_inquiries (
            inquiryId TEXT PRIMARY KEY REFERENCES inquiries(id) ON DELETE CASCADE,
            inquiryKey TEXT NOT NULL UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS analytics_outbox (
            uuid TEXT PRIMARY KEY, event TEXT NOT NULL, properties TEXT NOT NULL CHECK(json_valid(properties)),
            distinctId TEXT NOT NULL, occurredMs INTEGER NOT NULL, nextMs INTEGER, lease TEXT,
            attempts INTEGER NOT NULL DEFAULT 0, sentMs INTEGER, rejected INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX IF NOT EXISTS analytics_due ON analytics_outbox(nextMs) WHERE nextMs IS NOT NULL;
    `);
    let context = {};
    const byOrder = db.prepare('SELECT * FROM analytics_orders WHERE orderId=?');
    const byInquiry = db.prepare('SELECT inquiryKey FROM analytics_inquiries WHERE inquiryId=?');
    const addOrder = db.prepare('INSERT INTO analytics_orders(orderId,orderKey,shareKey,distinctId,visitId,journeyId) VALUES (?,?,?,?,?,?)');
    const addInquiry = db.prepare('INSERT INTO analytics_inquiries(inquiryId,inquiryKey) VALUES (?,?) ON CONFLICT(inquiryId) DO NOTHING');
    const insert = db.prepare('INSERT INTO analytics_outbox(uuid,event,properties,distinctId,occurredMs,nextMs) VALUES (?,?,?,?,?,?)');
    function order(id) {
        const found = byOrder.get(id);
        if (found) return found;
        const orderKey = randomUUID();
        const { distinct_id = randomUUID(), visit_id = null, journey_id = null } = context;
        addOrder.run(id, orderKey, randomUUID(), distinct_id, visit_id, journey_id);
        return byOrder.get(id);
    }
    function inquiryKey(id) {
        const found = byInquiry.get(id);
        if (found) return found.inquiryKey;
        const key = randomUUID();
        return addInquiry.run(id, key).changes ? key : byInquiry.get(id).inquiryKey;
    }
    function record(event, properties, distinct_id = randomUUID(), now = clock()) {
        const uuid = randomUUID();
        if (!safeResult({ event, properties, distinct_id, uuid, timestamp: new Date(now).toISOString() })) throw Error('Invalid result');
        insert.run(uuid, event, JSON.stringify(properties), distinct_id, now, clock());
    }
    function orderResult(id, event, props = {}, now = clock()) {
        const row = order(id);
        const properties = { order_key: row.orderKey, ...props };
        const purchase = event === 'order_created' || event.startsWith('payment_');
        const ids = purchase ? { distinct_id: row.distinctId, visit_id: row.visitId, journey_id: row.journeyId } :
            event === 'address_registered' ? context : {};
        if (ids.visit_id) properties.visit_id = ids.visit_id;
        if (ids.journey_id) properties.journey_id = ids.journey_id;
        record(event, properties, ids.distinct_id, now);
    }
    db.function('analytics_purchase', (id, status, amount, at) => {
        const event = { pending: 'order_created', paid: 'payment_succeeded', cancelled: 'payment_cancelled', failed: 'payment_failed' }[status];
        orderResult(id, event, ['paid', 'pending'].includes(status) ? { amount, provider: 'mock' } :
            { reason_code: status, provider: 'mock' }, at ?? clock());
    });
    db.function('analytics_registered', (id, readyAt) => {
        const now = readyAt ?? clock();
        const { approvedAt } = db.prepare('SELECT approvedAt FROM order_approvals WHERE orderId=?').get(id) ?? {};
        order(id);
        const { version } = db.prepare(`UPDATE analytics_orders SET addressVersion=addressVersion+1
            WHERE orderId=? RETURNING addressVersion AS version`).get(id);
        const actor = context.actor ?? 'unknown';
        orderResult(id, 'address_registered', { actor, method: context.method ?? 'unknown', version,
            share_mode: actor === 'recipient_link' ? context.share_mode ?? 'unknown' : 'none',
            ...(actor === 'recipient_link' && { share_key: context.share_key ?? order(id).shareKey }),
            ...(approvedAt != null && { elapsed: seconds(approvedAt, now) }) }, now);
        orderResult(id, 'production_ready', { version }, now);
    });
    db.function('analytics_fulfillment', (id, event, at) => {
        orderResult(id, event, {}, at);
    });
    db.function('analytics_inquiry', (id, event, at) => {
        const { createdAt, orderId, replySmsEnabled } = db.prepare('SELECT createdAt,orderId,replySmsEnabled FROM inquiries WHERE id=?').get(id);
        const props = { inquiry_key: inquiryKey(id) };
        if (event === 'inquiry_submitted') {
            props.guest = !replySmsEnabled;
            props.linked_order = !!orderId;
            if (orderId) props.order_key = order(orderId).orderKey;
        }
        if (event === 'inquiry_answered') props.response_duration = seconds(createdAt, at);
        record(event, props, undefined, at ?? clock());
    });
    function messageProps(kind, ref, message_key) {
        const props = { message_kind: kind, message_key };
        if (kind === 'reply') props.inquiry_key = inquiryKey(ref);
        else if (kind === 'shipped' || kind === 'arrival') {
            const shipment = db.prepare('SELECT orderId FROM shipments WHERE id=?').get(ref);
            props.order_key = order(shipment.orderId).orderKey;
        } else if (kind !== 'otp') props.order_key = order(ref).orderKey;
        return props;
    }
    db.exec(`
        CREATE TEMP TRIGGER analytics_created AFTER INSERT ON main.orders BEGIN
            SELECT analytics_purchase(new.orderId,'pending',new.amount,new.createdAt);
        END;
        CREATE TEMP TRIGGER analytics_result AFTER UPDATE OF status ON main.orders
            WHEN old.status<>new.status AND new.status IN ('failed','cancelled') BEGIN
            SELECT analytics_purchase(new.orderId,new.status,new.amount,new.paymentUpdatedAt);
        END;
        CREATE TEMP TRIGGER analytics_paid AFTER INSERT ON main.order_approvals BEGIN
            SELECT analytics_purchase(new.orderId,'paid',amount,new.approvedAt) FROM orders WHERE orderId=new.orderId;
        END;
        CREATE TEMP TRIGGER analytics_registered AFTER INSERT ON main.addresses BEGIN
            SELECT analytics_registered(new.orderId,new.readyAt);
        END;
        CREATE TEMP TRIGGER analytics_corrected AFTER UPDATE OF readyAt ON main.addresses
            WHEN new.readyAt IS NOT NULL AND old.readyAt IS NOT new.readyAt BEGIN
            SELECT analytics_registered(new.orderId,new.readyAt);
        END;
        CREATE TEMP TRIGGER analytics_produced AFTER UPDATE OF producedAt ON main.addresses
            WHEN old.producedAt IS NULL AND new.producedAt IS NOT NULL BEGIN
            SELECT analytics_fulfillment(new.orderId,'production_completed',new.producedAt);
        END;
        CREATE TEMP TRIGGER analytics_shipped AFTER UPDATE OF shippedAt ON main.addresses
            WHEN old.shippedAt IS NULL AND new.shippedAt IS NOT NULL BEGIN
            SELECT analytics_fulfillment(new.orderId,'shipment_registered',new.shippedAt);
        END;
        CREATE TEMP TRIGGER analytics_submitted AFTER INSERT ON main.inquiries BEGIN
            SELECT analytics_inquiry(new.id,'inquiry_submitted',new.createdAt);
        END;
        CREATE TEMP TRIGGER analytics_enrolled AFTER UPDATE OF replySmsEnabled ON main.inquiries
            WHEN old.replySmsEnabled=0 AND new.replySmsEnabled=1 BEGIN
            SELECT analytics_inquiry(new.id,'reply_notification_enabled',NULL);
        END;
        CREATE TEMP TRIGGER analytics_answered AFTER INSERT ON main.inquiry_replies BEGIN
            SELECT analytics_inquiry(new.inquiryId,'inquiry_answered',new.createdAt);
        END;
    `);
    const table = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    if (table('address_events')) {
        db.function('analytics_address_action', (id, action, at) => {
            if (action === 'reissue') db.prepare('UPDATE analytics_orders SET shareKey=? WHERE orderId=?').run(randomUUID(), id);
            orderResult(id, action === 'hold' ? 'order_held' : 'address_correction_requested', {}, at);
        });
        db.exec(`CREATE TEMP TRIGGER analytics_address_action AFTER INSERT ON main.address_events
            WHEN new.kind IN ('hold','reissue') BEGIN
                SELECT analytics_address_action(new.orderId,new.kind,new.at);
            END;`);
    }
    if (table('fulfillment_incidents')) {
        db.exec(`CREATE TEMP TRIGGER analytics_incident AFTER INSERT ON main.fulfillment_incidents
            WHEN new.kind IN ('returned','reshipped') BEGIN
                SELECT analytics_fulfillment(new.orderId,
                    CASE new.kind WHEN 'returned' THEN 'shipment_returned' ELSE 'shipment_resent' END,new.at);
            END;`);
    }
    if (table('shipments')) {
        db.exec(`CREATE TEMP TRIGGER analytics_postal_delivery AFTER UPDATE OF deliveredAt ON main.shipments
            WHEN old.deliveredAt IS NULL AND new.deliveredAt IS NOT NULL BEGIN
                SELECT analytics_fulfillment(new.orderId,'shipment_delivered',new.deliveredAt);
            END;
            CREATE TEMP TRIGGER analytics_postal_exception AFTER UPDATE OF problem ON main.shipments
            WHEN old.problem=0 AND new.problem=1 BEGIN
                SELECT analytics_fulfillment(new.orderId,'shipment_exception',new.lastTrackedAt);
            END;`);
    }
    if (table('local_sms_events')) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('local_sms_events') WHERE name='analyticsMessageKey'").get()) {
            db.exec('ALTER TABLE local_sms_events ADD COLUMN analyticsMessageKey TEXT');
        }
        const assign = db.prepare('UPDATE local_sms_events SET analyticsMessageKey=? WHERE rowid=?');
        db.function('analytics_sms', (rowid, kind, ref, state, created, existing) => {
            const key = existing ?? randomUUID();
            if (!existing) assign.run(key, rowid);
            const props = messageProps(kind, ref, key);
            if (state === 'queued') return record('sms_queued', props);
            if (state === 'delivered') {
                props.delivery_duration = seconds(created, clock());
                if (kind === 'reply') record('reply_sms_delivered', props);
            }
            record(state === 'delivered' ? 'sms_delivered' : 'sms_failed', props);
        });
        db.exec(`CREATE TEMP TRIGGER analytics_sms_created AFTER INSERT ON main.local_sms_events BEGIN
                SELECT analytics_sms(new.rowid,new.kind,new.ref,'queued',new.createdAt,NULL);
            END;
            CREATE TEMP TRIGGER analytics_receipt AFTER UPDATE OF state ON main.local_sms_events
            WHEN old.state<>new.state AND new.state IN ('delivered','failed') BEGIN
                SELECT analytics_sms(new.rowid,new.kind,new.ref,new.state,new.createdAt,new.analyticsMessageKey);
            END;`);
    } else {
        db.function('analytics_queued', (ref, kind) => record('sms_queued', messageProps(kind, ref, randomUUID())));
        // Pre-delivery-state local schema. Preview messages are never real deliveries.
        db.exec(`
            CREATE TEMP TRIGGER analytics_reply_queued AFTER INSERT ON main.inquiry_answer_messages BEGIN
                SELECT analytics_queued(new.inquiryId,'reply');
            END;
            CREATE TEMP TRIGGER analytics_otp_queued AFTER INSERT ON main.lookup_challenges BEGIN
                SELECT analytics_queued(NULL,'otp');
            END;
            CREATE TEMP TRIGGER analytics_order_queued AFTER INSERT ON main.inbox_messages
                WHEN new.type IN ('paid','address') BEGIN
                SELECT analytics_queued(new.orderId,new.type);
            END;
        `);
    }
    return {
        keys(id, paid = true) {
            const { orderKey, shareKey } = order(id);
            return { analyticsKey: orderKey, ...(paid && { shareKey }) };
        },
        inquiryKey, record,
        withContext(value, run) {
            const prior = context;
            context = value ?? {};
            try { return run(); } finally { context = prior; }
        },
    };
}

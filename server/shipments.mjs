import { fields, HttpError } from './input.mjs';

// A dispatch survives number corrections. A reshipment gets its own notification keys.
export function openShipments(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS shipments (
        id INTEGER PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(orderId),
        trackingNumber TEXT NOT NULL UNIQUE CHECK(length(trackingNumber)=13 AND trackingNumber NOT GLOB '*[^0-9]*'),
        shippedAt INTEGER NOT NULL, deliveredAt INTEGER CHECK(deliveredAt>=shippedAt), lastTrackedAt INTEGER,
        problem INTEGER NOT NULL DEFAULT 0 CHECK(problem IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shipment_corrections (
        id INTEGER PRIMARY KEY, shipmentId INTEGER NOT NULL REFERENCES shipments(id),
        previousNumber TEXT NOT NULL, correctedAt INTEGER NOT NULL
    ) STRICT`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('addresses') WHERE name='shipmentId'").get()) {
        // Pre-tracking shipments retain their original shippedAt and have no synthetic number or alerts.
        db.exec('ALTER TABLE addresses ADD COLUMN shipmentId INTEGER REFERENCES shipments(id)');
    }
}

const validNumber = value => typeof value === 'string' && /^[0-9]{13}$/.test(value);

export function trackingNumber(value) {
    if (!validNumber(value)) {
        throw new HttpError(400, '준등기 번호 13자리를 확인해 주세요.');
    }
    return value;
}

export function shipmentInput(action, body) {
    if (action === 'ship') {
        fields(body, ['addressRevision', 'trackingNumber']);
    } else if (action === 'deliver' || action === 'correct-tracking') {
        fields(body, action === 'deliver' ? ['expectedTrackingNumber'] : ['expectedTrackingNumber', 'trackingNumber']);
        trackingNumber(body.expectedTrackingNumber);
    } else throw new HttpError(400, '배송 처리 요청을 확인해 주세요.');
    if (action !== 'deliver') trackingNumber(body.trackingNumber);
    return body;
}

export function shipmentInfo({ trackingNumber, deliveredAt, lastTrackedAt }) {
    if (!trackingNumber) return {};
    return { trackingNumber, deliveredAt: deliveredAt === null ? null : new Date(deliveredAt).toISOString(),
        lastTrackedAt: lastTrackedAt === null ? null : new Date(lastTrackedAt).toISOString() };
}

function requireUnused(db, number) {
    if (db.prepare('SELECT 1 FROM shipments WHERE trackingNumber=?').get(number)) {
        throw new HttpError(409, '이미 사용한 준등기 번호예요.');
    }
}

// Called inside the same BEGIN IMMEDIATE as the admin action, incident and SMS event.
export function dispatch(db, order, number, now) {
    requireUnused(db, number);
    const stamp = Math.max(now, Date.parse(order.shippedAt ?? order.producedAt));
    const { lastInsertRowid } = db.prepare('INSERT INTO shipments(orderId,trackingNumber,shippedAt) VALUES(?,?,?)')
        .run(order.orderId, number, stamp);
    db.prepare('UPDATE addresses SET shipmentId=?,shippedAt=coalesce(shippedAt,?) WHERE orderId=?')
        .run(lastInsertRowid, stamp, order.orderId);
}

export function updateShipment(db, order, action, body, now) {
    shipmentInput(action, body);
    if (order.status !== 'paid' || order.onHold || !order.shippedAt || order.trackingNumber !== body.expectedTrackingNumber) {
        throw new HttpError(409, '현재 배송 상태와 준등기 번호를 다시 확인해 주세요.');
    }
    if (action === 'correct-tracking') {
        if (order.deliveredAt) throw new HttpError(409, '도착한 엽서의 준등기 번호는 변경할 수 없어요.');
        if (order.trackingNumber === body.trackingNumber) return;
        requireUnused(db, body.trackingNumber);
        // Keep the history private. It must never resolve a shipment or reserve a mistyped number.
        db.prepare(`INSERT INTO shipment_corrections(shipmentId,previousNumber,correctedAt)
            SELECT id,trackingNumber,? FROM shipments WHERE orderId=? AND trackingNumber=?`)
            .run(now, order.orderId, order.trackingNumber);
        db.prepare('UPDATE shipments SET trackingNumber=?,lastTrackedAt=NULL,problem=0 WHERE orderId=? AND trackingNumber=?')
            .run(body.trackingNumber, order.orderId, order.trackingNumber);
        return;
    }
    if (!recordTracking(db, order.orderId, body.expectedTrackingNumber, 'delivered', null, now, true)) {
        throw new HttpError(409, '현재 배송 상태에서는 도착으로 표시할 수 없어요.');
    }
}

// No carrier access from SQLite. A local result and an admin confirmation share the
// same stale-number and incident guards, but only a human can clear carrier trouble.
export function recordTracking(db, orderId, expected, outcome, at, now, manual = false) {
    if (!validNumber(expected)) return false;
    const current = db.prepare(`SELECT s.id,s.shippedAt,s.deliveredAt,s.problem,
            (SELECT kind FROM fulfillment_incidents WHERE orderId=a.orderId ORDER BY id DESC LIMIT 1) AS incident
        FROM addresses a JOIN shipments s ON s.id=a.shipmentId JOIN address_links l ON l.orderId=a.orderId
        JOIN orders o ON o.orderId=a.orderId
        WHERE a.orderId=? AND s.trackingNumber=? AND o.status='paid' AND l.heldAt IS NULL`).get(orderId, expected);
    if (!current || ['returned','lost'].includes(current.incident) || (current.problem && !manual)) return false;
    if (current.deliveredAt !== null) return manual && outcome === 'delivered';
    let deliveredAt = null;
    if (outcome === 'delivered') {
        deliveredAt = at ?? now;
        if (!Number.isSafeInteger(deliveredAt) || deliveredAt < current.shippedAt || deliveredAt > now) return false;
    } else if (!['pending','unavailable','problem'].includes(outcome) || at !== null) return false;
    db.prepare('UPDATE shipments SET deliveredAt=?,lastTrackedAt=?,problem=? WHERE id=?')
        .run(deliveredAt, now, Number(outcome === 'problem'), current.id);
    return true;
}

import { dispatch, recordTracking, shipmentInfo, shipmentInput, updateShipment } from './shipments.mjs';
import { openIncidents, openOrderQueue } from './fulfillment-ops.mjs';
import { addressFlags, changeAddressControl, checkRevision } from './address-control.mjs';
import { createHash } from 'node:crypto';
import { fields, HttpError } from './input.mjs';

export function fulfillmentStatus(payment, registered, producedAt, shippedAt, deliveredAt) {
    if (payment !== 'paid') return null;
    if (!registered) return 'awaiting_address';
    if (shippedAt !== null) return deliveredAt == null ? 'shipped' : 'delivered';
    if (producedAt !== null) return 'ready_to_ship';
    return 'ready_to_produce';
}

function maskPhone(phone) {
    const area = phone.startsWith('02') ? 2 : 3;
    return /^0\d{8,10}$/.test(phone)
        ? phone.slice(0, area) + '-' + '*'.repeat(phone.length - area - 4) + '-' + phone.slice(-4)
        : '번호 미확인';
}

const iso = time => time === null ? null : new Date(time).toISOString();

// Snapshot dated records once, before openInbox can synthesize rows for older orders.
function restoreRecordedTimes(db, now) {
    const exists = db.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?');
    if (!exists.get('table', 'inbox_messages') || !exists.get('trigger', 'inbox_on_paid')) return;
    const opened = new Date(now).toISOString();
    db.prepare(`
        WITH paid AS (
            SELECT *,first_value(createdAt) OVER (ORDER BY id) AS firstStamp,
                count(*) OVER (PARTITION BY createdAt) AS sameStamp
            FROM inbox_messages WHERE type='paid'
        )
        UPDATE orders AS o SET recordedPaidAt=round(unixepoch(m.createdAt,'subsec')*1000)
        FROM paid m LEFT JOIN postcard_numbers p ON p.orderId=m.orderId
        WHERE o.orderId=m.orderId AND o.status='paid'
            AND NOT EXISTS (SELECT 1 FROM order_approvals approval WHERE approval.orderId=m.orderId)
            AND m.createdAt=strftime('%Y-%m-%dT%H:%M:%fZ',m.createdAt) AND m.createdAt<=?
            AND (p.day=date(m.createdAt,'+9 hours') OR (m.createdAt>m.firstStamp AND m.sameStamp=1))
    `).run(opened);
    if (!exists.get('trigger', 'inbox_on_address')) return;
    db.prepare(`
        WITH registrations AS (
            SELECT *,count(*) OVER (PARTITION BY createdAt) AS sameStamp FROM inbox_messages WHERE type='address'
        )
        UPDATE addresses AS a SET readyAt=round(unixepoch(m.createdAt,'subsec')*1000)
        FROM registrations m JOIN orders o ON o.orderId=m.orderId
        LEFT JOIN inbox_messages p ON p.orderId=m.orderId AND p.type='paid'
        LEFT JOIN order_approvals approval ON approval.orderId=m.orderId
        WHERE a.orderId=m.orderId AND a.readyAt IS NULL AND o.status='paid' AND m.sameStamp=1
            AND m.createdAt=strftime('%Y-%m-%dT%H:%M:%fZ',m.createdAt) AND m.createdAt<=?
            AND (p.id IS NULL OR (m.id>p.id AND m.createdAt>p.createdAt))
            AND (approval.approvedAt IS NOT NULL OR p.createdAt=strftime('%Y-%m-%dT%H:%M:%fZ',p.createdAt))
            AND (approval.approvedAt IS NULL OR approval.approvedAt<=round(unixepoch(m.createdAt,'subsec')*1000))
    `).run(opened);
}

export function openFulfillment(db, clock, transaction) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='createdAt'").get()) {
        db.exec('ALTER TABLE orders ADD COLUMN createdAt INTEGER');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='paymentUpdatedAt'").get()) {
        db.exec('ALTER TABLE orders ADD COLUMN paymentUpdatedAt INTEGER');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='recordedPaidAt'").get()) {
        db.exec('ALTER TABLE orders ADD COLUMN recordedPaidAt INTEGER');
        restoreRecordedTimes(db, clock());
    }
    db.exec(`CREATE TABLE IF NOT EXISTS admin_phone_audit (
        id INTEGER PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(orderId),
        party TEXT NOT NULL CHECK(party IN ('sender','receiver')), viewedAt INTEGER NOT NULL, actor TEXT NOT NULL
    ) STRICT`);
    const summary = `o.orderId,o.senderName,o.receiverName,o.status,o.createdAt,o.paymentUpdatedAt,
        p.day,p.sequence,coalesce(approval.approvedAt,o.recordedPaidAt) AS paidAt,a.orderId IS NOT NULL AS registered,
        a.readyAt,a.producedAt,a.shippedAt,s.trackingNumber,s.deliveredAt,s.lastTrackedAt,l.addressRevision,l.heldAt,l.rework`;
    const tables = `FROM orders o LEFT JOIN address_links l ON l.orderId=o.orderId LEFT JOIN addresses a ON a.orderId=o.orderId
        LEFT JOIN shipments s ON s.id=a.shipmentId
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId LEFT JOIN order_approvals approval ON approval.orderId=o.orderId`;
    const incidents = openIncidents(db);
    const list = openOrderQueue(db, summary, tables, project);
    const one = db.prepare(`SELECT ${summary},l.shareToken,o.message,o.senderPhone,o.receiverPhone,a.postcode,a.baseAddress,a.detailAddress
        ${tables} WHERE o.orderId=?`);
    const produce = db.prepare('UPDATE addresses SET producedAt=max(?,coalesce(readyAt,?)) WHERE orderId=? AND producedAt IS NULL');

    function project(row) {
        const { day, sequence, registered, addressRevision, heldAt, rework, shareToken, createdAt, paymentUpdatedAt, paidAt, readyAt, producedAt, shippedAt,
            trackingNumber, deliveredAt, lastTrackedAt, ...order } = row;
        return { ...order, ...addressFlags(row, true), ...shipmentInfo({ trackingNumber, deliveredAt, lastTrackedAt }),
            ...(shareToken && rework && !registered && heldAt === null && { replacementToken: shareToken }),
            ...(day && { postcardNumber: { day, sequence } }),
            fulfillmentStatus: fulfillmentStatus(row.status, registered, producedAt, shippedAt, deliveredAt),
            createdAt: iso(createdAt), paymentUpdatedAt: iso(paymentUpdatedAt ?? paidAt), paidAt: iso(paidAt),
            readyAt: iso(readyAt), producedAt: iso(producedAt), shippedAt: iso(shippedAt) };
    }
    function detail(orderId) {
        const row = one.get(orderId);
        if (!row) throw new HttpError(404, '주문을 찾을 수 없어요.');
        row.senderPhone = maskPhone(row.senderPhone);
        row.receiverPhone = maskPhone(row.receiverPhone);
        const order = project(row);
        if (row.addressRevision) {
            order.addressHistory = db.prepare('SELECT kind,at,mode FROM address_events WHERE orderId=? ORDER BY revision DESC')
                .all(orderId).map(event => ({ ...event, at: iso(event.at) }));
        }
        if (order.shippedAt) {
            const history = incidents.history(orderId);
            if (history.length) order.incidents = history;
        }
        return { order };
    }
    return {
        list(body = {}) { return list(body); },
        detail,
        postalResult(orderId, expectedTrackingNumber, outcome, at = null) {
            return transaction(() => recordTracking(db, orderId, expectedTrackingNumber, outcome, at, clock()));
        },
        contact(orderId, body, session) {
            fields(body, ['party']);
            const { party } = body;
            if (!['sender', 'receiver'].includes(party)) throw new HttpError(400, '조회할 연락처를 선택해 주세요.');
            return transaction(() => {
                const row = db.prepare(`SELECT CASE WHEN ?='sender' THEN senderPhone ELSE receiverPhone END AS phone
                    FROM orders WHERE orderId=?`).get(party, orderId);
                if (!row) throw new HttpError(404, '주문을 찾을 수 없어요.');
                const actor = createHash('sha256').update('audit:' + session).digest('hex').slice(0, 16);
                db.prepare('INSERT INTO admin_phone_audit(orderId,party,viewedAt,actor) VALUES (?,?,?,?)')
                    .run(orderId, party, clock(), actor);
                return { phone: row.phone };
            });
        },
        advance(orderId, action, body) {
            return transaction(() => {
                const result = detail(orderId);
                if (action === 'incident') {
                    incidents.record(result.order, body, clock());
                    return detail(orderId);
                }
                if (['hold', 'resume', 'reissue'].includes(action)) {
                    changeAddressControl(db, result.order, action, body, clock());
                    return detail(orderId);
                }
                if (action === 'correct-tracking' || action === 'deliver') {
                    updateShipment(db, result.order, action, body, clock());
                    return detail(orderId);
                }
                if (action === 'ship') shipmentInput(action, body);
                else fields(body, ['addressRevision']);
                checkRevision(body, result.order.addressRevision ?? 0);
                if (result.order.onHold) throw new HttpError(409, '처리 보류 중인 주문이에요.');
                const { fulfillmentStatus: status } = result.order;
                if (status === null || status === 'awaiting_address') {
                    throw new HttpError(409, '결제와 주소 등록이 끝난 주문만 처리할 수 있어요.');
                }
                if (action === 'produce') {
                    if (status !== 'ready_to_produce') return result;
                    const now = clock();
                    produce.run(now, now, orderId);
                } else if (action === 'ship') {
                    if (result.order.trackingNumber === body.trackingNumber) return result;
                    if (result.order.shippedAt) throw new HttpError(409, '이미 발송한 주문이에요. 준등기 번호를 확인해 주세요.');
                    if (status !== 'ready_to_ship') throw new HttpError(409, '제작 완료 후 발송할 수 있어요.');
                    dispatch(db, result.order, body.trackingNumber, clock());
                } else throw new HttpError(404, '지원하지 않는 작업이에요.');
                return detail(orderId);
            });
        },
    };
}

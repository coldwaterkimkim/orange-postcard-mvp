import { dispatch, trackingNumber } from './shipments.mjs';
import { fields, HttpError, singleLine } from './input.mjs';

const queues = ['all','ready_to_produce','ready_to_ship','shipped','delivered','awaiting_address','held','unpaid'];

export function queueInput(body) {
    fields(body, ['filter','search','page','pageSize','selectedId']);
    const { filter = 'all', page = 1, pageSize = 30, selectedId = null } = body;
    const search = singleLine(body.search ?? '', 100, false).toLowerCase();
    if (!queues.includes(filter) || !Number.isInteger(page) || page < 1 || page > 1000000 ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        (selectedId !== null && (typeof selectedId !== 'string' || !/^[a-f0-9-]{36}$/.test(selectedId)))) {
        throw new HttpError(400, '주문 목록 조회 조건을 확인해 주세요.');
    }
    return { filter, search, page, pageSize, selectedId };
}

export function openOrderQueue(db, summary, tables, project) {
    const queue = `WITH queue AS (SELECT ${summary},o.rowid AS ordinal,
        CASE WHEN o.status<>'paid' THEN 'unpaid'
            WHEN l.heldAt IS NOT NULL THEN 'held'
            WHEN a.orderId IS NULL THEN 'awaiting_address'
            WHEN s.deliveredAt IS NOT NULL THEN 'delivered'
            WHEN a.shippedAt IS NOT NULL THEN 'shipped'
            WHEN a.producedAt IS NOT NULL THEN 'ready_to_ship'
            ELSE 'ready_to_produce' END AS stage
        ${tables}
        WHERE $search='' OR instr(lower(o.orderId),$search)>0 OR instr(lower(o.senderName),$search)>0
            OR instr(lower(o.receiverName),$search)>0 OR instr(s.trackingNumber,$search)>0 OR instr(CASE WHEN p.day IS NULL
                THEN '주문번호 끝 ' || substr(o.orderId,-8)
                ELSE printf('%d월 %d일 %d번째 엽서',substr(p.day,6,2),substr(p.day,9,2),p.sequence) END,$search)>0)`;
    const count = db.prepare(queue + ' SELECT stage,count(*) AS n FROM queue GROUP BY stage');
    const list = db.prepare(queue + ` SELECT * FROM queue WHERE $filter='all' OR stage=$filter
        ORDER BY (stage='ready_to_produce') DESC,
            CASE WHEN stage='ready_to_produce' THEN readyAt END ASC NULLS LAST, ordinal
        LIMIT $size OFFSET $offset`);
    const selected = db.prepare(`SELECT ${summary} ${tables} WHERE o.orderId=?`);
    return body => {
        const { filter, search, page, pageSize, selectedId } = queueInput(body);
        const counts = { all: 0 };
        for (const { stage, n } of count.all({ search })) {
            counts[stage] = n;
            counts.all += n;
        }
        const total = counts[filter] || 0;
        const current = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
        const orders = list.all({ search, filter, size: pageSize, offset: (current - 1) * pageSize })
            .map(({ ordinal, stage, ...row }) => project(row));
        const row = selectedId && selected.get(selectedId);
        return { orders, counts, total, page: current, pageSize, ...(row && { selected: project(row) }) };
    };
}

export function incidentInput(body) {
    const allowed = ['requestId','kind','reason','followUp','expectedCount'];
    if (body?.kind === 'reshipped') allowed.push('trackingNumber');
    fields(body, allowed);
    const { requestId, kind, expectedCount } = body;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(requestId) ||
        !['returned','lost','reshipped'].includes(kind) || !Number.isSafeInteger(expectedCount) || expectedCount < 0) {
        throw new HttpError(400, '처리 이력을 확인해 주세요.');
    }
    return { requestId, kind, expectedCount, reason: singleLine(body.reason, 200), followUp: singleLine(body.followUp, 300),
        ...(kind === 'reshipped' && { trackingNumber: trackingNumber(body.trackingNumber) }) };
}

export function openIncidents(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS fulfillment_incidents (
        id INTEGER PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(orderId),
        requestId TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('returned','lost','reshipped')),
        reason TEXT NOT NULL, followUp TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(orderId,requestId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS incidents_order ON fulfillment_incidents(orderId,id)`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('fulfillment_incidents') WHERE name='trackingNumber'").get()) {
        db.exec('ALTER TABLE fulfillment_incidents ADD COLUMN trackingNumber TEXT');
    }
    const rows = db.prepare('SELECT kind,reason,followUp,at FROM fulfillment_incidents WHERE orderId=? ORDER BY id DESC');
    return {
        history(orderId) {
            return rows.all(orderId).map(row => ({ ...row, at: new Date(row.at).toISOString() }));
        },
        record(order, body, now) {
            const { orderId, incidents = [] } = order;
            const { requestId, kind, reason, followUp, expectedCount, trackingNumber: number = null } = incidentInput(body);
            if (!['shipped','delivered'].includes(order.fulfillmentStatus)) throw new HttpError(409, '발송 완료 후에만 기록할 수 있어요.');
            const prior = db.prepare('SELECT * FROM fulfillment_incidents WHERE orderId=? AND requestId=?').get(orderId, requestId);
            if (prior) {
                if (prior.kind === kind && prior.reason === reason && prior.followUp === followUp && prior.trackingNumber === number) return;
                throw new HttpError(409, '이미 다른 내용으로 저장된 이력이에요.');
            }
            if (incidents.length !== expectedCount || (kind === 'reshipped' && (!incidents.length || incidents[0].kind === 'reshipped'))) {
                throw new HttpError(409, '가장 최근의 반송·분실 이력을 확인해 주세요.');
            }
            if (kind === 'reshipped') dispatch(db, order, number, now);
            db.prepare('INSERT INTO fulfillment_incidents(orderId,requestId,kind,reason,followUp,at,trackingNumber) VALUES (?,?,?,?,?,?,?)')
                .run(orderId, requestId, kind, reason, followUp, now, number);
        },
    };
}

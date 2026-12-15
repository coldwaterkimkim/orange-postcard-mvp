import { fields, HttpError } from './input.mjs';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const iso = stamp => stamp === null ? null : new Date(stamp).toISOString();
const localDay = stamp => Math.floor((stamp + 9 * HOUR) / DAY);
const stages = {
    waiting: [], over24: ['waiting'], over72: ['waiting'], over7: ['review'],
    undated: ['review'], held: ['review'], late: ['produce'], produce: [], ship: [], shipped: [], delivered: [],
};
const smsStates = ['queued', 'held', 'failed', 'unknown', 'expired', 'accepted', 'delivered', 'simulated'];

export function opsFilter(input) {
    fields(input, ['filter', 'offset']);
    if (!['total', 'review', 'today', 'pending', 'registration', 'payment_review', 'ship_late', ...Object.keys(stages),
        ...smsStates.map(state => 'sms_' + state)].includes(input.filter) ||
        !Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > 9999999) {
        throw new HttpError(400, '목록 조건을 확인해 주세요.');
    }
    return input;
}

function stage(row, now) {
    if (row.deliveredAt !== null) return 'delivered';
    if (row.shippedAt !== null) return 'shipped';
    if (row.blocked) return 'held';
    if (!row.approvedAt || row.approvedAt > now) return 'undated';
    if (row.registered) {
        if (row.producedAt !== null) return 'ship';
        return row.readyAt !== null && row.readyAt <= now - 2 * DAY ? 'late' : 'produce';
    }
    const elapsed = now - row.approvedAt;
    if (elapsed >= 7 * DAY) return 'over7';
    if (elapsed >= 3 * DAY) return 'over72';
    if (elapsed >= DAY) return 'over24';
    return 'waiting';
}

const reminderCopy = {
    reminder24: '결제하신 엽서의 주소가 아직 등록되지 않았습니다.',
    reminder72: '엽서 제작을 위해 받는 분의 주소를 등록해 주세요.',
};

export function openOperations(db, clock, transaction, settleDue, sms) {
    // Older local stores may predate address holds or non-authorizing locators.
    const has = (table, name) => db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE lower(name)=?').get(table, name);
    const held = has('address_links', 'heldat') ? 'l.heldAt IS NOT NULL' : '0';
    const locator = has('orders', 'locator') ? 'o.locator' : 'NULL';
    const orders = db.prepare(`SELECT o.orderId AS id,o.amount,n.day,n.sequence,p.approvedAt,
            a.orderId IS NOT NULL AS registered,a.readyAt,a.producedAt,a.shippedAt,s.deliveredAt,
            (l.orderId IS NULL OR ${held}) AS blocked
        FROM orders o LEFT JOIN order_approvals p USING(orderId) LEFT JOIN address_links l USING(orderId)
        LEFT JOIN addresses a USING(orderId) LEFT JOIN postcard_numbers n USING(orderId)
        LEFT JOIN shipments s ON s.id=a.shipmentId
        WHERE o.status='paid' ORDER BY p.approvedAt,o.orderId`);
    const inquiries = db.prepare(`SELECT i.id,i.createdAt,CASE WHEN i.status='pending' THEN 'pending' ELSE 'registration' END AS stage
        FROM inquiries i LEFT JOIN inquiry_replies r ON r.inquiryId=i.id
        WHERE i.status='pending' OR r.notificationStatus='failed' ORDER BY i.createdAt,i.id`);
    const events = db.prepare(`SELECT id,kind,CASE WHEN kind IN ('arrival','shipped')
            THEN (SELECT orderId FROM shipments WHERE id=e.ref) WHEN kind<>'otp' THEN ref END AS ref,createdAt,state,attempts,reason
        FROM local_sms_events e ORDER BY createdAt DESC,id`);
    const reminder = db.prepare(`INSERT OR IGNORE INTO local_sms_events(id,kind,ref,createdAt,state)
        SELECT lower(hex(randomblob(32))),?,?,?,'simulated' WHERE NOT EXISTS (
            SELECT 1 FROM local_sms_events WHERE ref=? AND kind IN ('reminder24','reminder72') AND createdAt>?)`);
    const reminderRows = db.prepare(`SELECT e.id,e.kind AS type,e.ref AS orderId,e.createdAt,o.senderPhone AS phone,${locator} AS locator
        FROM local_sms_events e JOIN orders o ON o.orderId=e.ref
        WHERE kind IN ('reminder24','reminder72') AND state='simulated'`);

    // No background connections or clock timers in the simulator. Advance on reads.
    function advance(now, rows, stops) {
        const hour = new Date(now + 9 * HOUR).getUTCHours();
        if (hour < 10 || hour >= 18 || stops.includes('all')) return;
        for (const row of rows ?? orders.all()) {
            const current = stage(row, now);
            const kind = current === 'over24' ? 'reminder24' : current === 'over72' ? 'reminder72' : null;
            // A local legacy backfill without an allocated date is not evidence of an actual checkout.
            if (kind && row.day && !stops.includes(kind)) reminder.run(kind, row.id, now, row.id, now - DAY);
        }
    }
    function read(input) {
        if (input !== undefined) opsFilter(input);
        return transaction(() => {
            settleDue();
            const now = clock();
            const rows = orders.all();
            const paused = sms.paused();
            advance(now, rows, paused);
            // Local checkout has no PayApp ledger. Unpaid mock orders are never payment incidents.
            const counts = { amount: 0, payment_review: 0, ship_late: 0 };
            const items = [];
            const showDelay = input?.filter === 'ship_late';
            let oldestSeconds = 0;
            function record(keys, item) {
                for (const key of keys) counts[key] = (counts[key] || 0) + 1;
                if (input && keys.includes(input.filter)) items.push(item);
            }
            for (const row of rows) {
                const current = stage(row, now);
                const keys = [current, ...stages[current]];
                if (current !== 'shipped' && current !== 'delivered') keys.push('total');
                if (row.approvedAt && row.approvedAt <= now && localDay(row.approvedAt) === localDay(now)) {
                    keys.push('today');
                    counts.amount += row.amount;
                }
                if (current === 'ship' && row.producedAt <= now - DAY) keys.push('ship_late');
                record(keys, { id: row.id, type: 'order', stage: showDelay ? 'ship_late' : current,
                    amount: row.amount, day: row.day, sequence: row.sequence,
                    createdAt: iso(showDelay ? row.producedAt : row.approvedAt) });
            }
            for (const row of inquiries.all()) {
                record([row.stage], { id: row.id, type: 'inquiry', createdAt: iso(row.createdAt) });
            }
            for (const row of events.all()) {
                if (['queued', 'held'].includes(row.state)) oldestSeconds = Math.max(oldestSeconds, Math.floor((now - row.createdAt) / 1000));
                record(['sms_' + row.state], { ...row, type: 'sms', createdAt: iso(row.createdAt) });
            }
            if (showDelay) {
                items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
            }
            if (input) return { items: items.slice(input.offset, input.offset + 25) };
            return { asOf: iso(now), counts, system: {
                local: true, enabled: false, paused, oldestSeconds, alerts: [], cost: 0,
            } };
        });
    }
    function reminders() {
        const now = clock();
        advance(now, null, sms.paused());
        return reminderRows.all().map(({ locator: key, ...row }) => ({
            ...row, createdAt: iso(row.createdAt), text: '[오렌지포스트카드] ' + reminderCopy[row.type],
            link: '/my-postcards/' + (key ? '#r=' + encodeURIComponent(key) : ''),
        }));
    }
    return { read, reminders };
}

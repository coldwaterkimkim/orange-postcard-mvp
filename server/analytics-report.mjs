// A read-only local counterpart to postcard.analytics_report. SQLite is always
// synthetic. Customer grouping stays inside SQL and returns counts only.
function dayStart(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new RangeError('Invalid KST day');
    const stamp = Date.parse(day + 'T00:00:00Z');
    if (new Date(stamp).toISOString().slice(0, 10) !== day) throw new RangeError('Invalid KST day');
    return stamp - 9 * 3600000;
}

function timing(values) {
    const seconds = values.filter(ms => ms != null && ms >= 0).map(ms => ms / 1000).sort((a, b) => a - b);
    if (!seconds.length) return null;
    const percentile = p => {
        const index = (seconds.length - 1) * p;
        const lo = Math.floor(index);
        return seconds[lo] + (seconds[Math.ceil(index)] - seconds[lo]) * (index - lo);
    };
    return { count: seconds.length, median: percentile(.5), p90: percentile(.9) };
}

export function sqliteAnalyticsReport(db, first_day, last_day, measured = Date.now()) {
    const from = dayStart(first_day);
    const through = dayStart(last_day);
    if (from > through || !Number.isSafeInteger(measured)) throw new RangeError('Invalid reporting period');
    const end = Math.min(through + 86400000, measured + 1);
    if (db.isTransaction) return snapshot(db, first_day, last_day, measured, from, end);
    db.exec('BEGIN');
    try { return snapshot(db, first_day, last_day, measured, from, end); }
    finally { db.exec('ROLLBACK'); } // End this read snapshot only.
}

function snapshot(db, first_day, last_day, measured, from, end) {
    const table = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    const history = table('address_events') ? 'SELECT * FROM address_events' :
        'SELECT NULL orderId,NULL kind,NULL at,NULL previousReadyAt,NULL previousProducedAt WHERE 0';
    const incidents = table('fulfillment_incidents') ? 'SELECT orderId,kind,at FROM fulfillment_incidents' :
        'SELECT NULL orderId,NULL kind,NULL at WHERE 0';
    const ctes = `WITH history AS (${history}), incidents AS (${incidents}),
        registrations AS (
            SELECT orderId,readyAt,producedAt FROM addresses
            UNION ALL SELECT orderId,previousReadyAt,previousProducedAt FROM history WHERE kind='reissue'
        ), first_address AS (SELECT orderId,min(readyAt) registered FROM registrations GROUP BY orderId),
        paid AS (
            SELECT o.orderId,o.amount,o.senderName,o.senderPhone,p.approvedAt,a.readyAt,a.producedAt,a.shippedAt,f.registered
            FROM orders o JOIN order_approvals p USING(orderId) LEFT JOIN addresses a USING(orderId)
                LEFT JOIN first_address f USING(orderId)
            WHERE p.approvedAt>=?1 AND p.approvedAt<?2 AND o.status='paid'
        )`;
    const params = { 1: from, 2: end };
    const run = sql => db.prepare(ctes + sql).all(params);
    const [sales] = run(`, customers AS (
            SELECT count(*) n FROM paid WHERE senderName<>'' AND senderPhone<>'' GROUP BY senderName,senderPhone
        ) SELECT (SELECT count(*) FROM paid) paid_orders,(SELECT coalesce(sum(amount),0) FROM paid) revenue_krw,
            (SELECT count(*) FROM orders WHERE status='cancelled' AND paymentUpdatedAt>=?1 AND paymentUpdatedAt<?2) cancelled_orders,
            (SELECT count(*) FROM orders WHERE status='refunded' AND paymentUpdatedAt>=?1 AND paymentUpdatedAt<?2) refunded_orders,
            count(*) estimated_customers,count(*) FILTER(WHERE n>1) estimated_repeat_customers,
            1.0*count(*) FILTER(WHERE n>1)/nullif(count(*),0) estimated_repeat_rate FROM customers`);
    const cohort = run(' SELECT approvedAt,registered,readyAt,producedAt,shippedAt FROM paid');
    const address_windows = {};
    for (const hours of [24, 72, 168]) {
        const delay = hours * 3600000;
        const mature = cohort.filter(row => row.approvedAt + delay <= measured);
        const missing = mature.filter(row => row.registered == null || row.registered > row.approvedAt + delay).length;
        address_windows[hours] = { eligible: mature.length, missing, missing_rate: mature.length ? missing / mature.length : null };
    }
    const inquiries = run(` SELECT i.createdAt,r.createdAt answered FROM inquiries i
        LEFT JOIN inquiry_replies r ON r.inquiryId=i.id WHERE i.createdAt>=?1 AND i.createdAt<?2`);
    const seconds = {};
    for (const [name, rows, start, finish] of [
        ['approval_to_address', cohort, 'approvedAt', 'registered'],
        ['address_to_production', cohort, 'readyAt', 'producedAt'],
        ['production_to_shipment', cohort, 'producedAt', 'shippedAt'],
        ['inquiry_to_answer', inquiries, 'createdAt', 'answered'],
    ]) {
        const stat = timing(rows.map(row => row[start] != null && row[finish] != null && row[finish] <= measured
            ? row[finish] - row[start] : null));
        if (stat) seconds[name] = stat;
    }
    const comparison = run(`, source(event,id,stamp,amount) AS (
            SELECT 'order_created',orderId,createdAt,amount FROM orders
            UNION ALL SELECT 'payment_succeeded',orderId,approvedAt,amount FROM order_approvals JOIN orders USING(orderId)
            UNION ALL SELECT 'address_registered',orderId,readyAt,0 FROM registrations
            UNION ALL SELECT 'production_completed',orderId,producedAt,0 FROM registrations
            UNION ALL SELECT 'shipment_registered',orderId,shippedAt,0 FROM addresses
            UNION ALL SELECT CASE kind WHEN 'hold' THEN 'order_held' ELSE 'address_correction_requested' END,orderId,at,0
                FROM history WHERE kind IN ('hold','reissue')
            UNION ALL SELECT CASE kind WHEN 'returned' THEN 'shipment_returned' ELSE 'shipment_resent' END,orderId,at,0
                FROM incidents WHERE kind IN ('returned','reshipped')
            UNION ALL SELECT 'inquiry_submitted',id,createdAt,0 FROM inquiries
            UNION ALL SELECT 'inquiry_answered',inquiryId,createdAt,0 FROM inquiry_replies
        ), expected AS (
            SELECT event,CASE WHEN event LIKE 'inquiry_%' THEN i.inquiryKey ELSE o.orderKey END key,
                count(*) n,sum(amount) amount FROM source s
                LEFT JOIN analytics_orders o ON o.orderId=s.id LEFT JOIN analytics_inquiries i ON i.inquiryId=s.id
            WHERE stamp>=?1 AND stamp<?2 GROUP BY 1,2
        ), receipts AS (
            SELECT event,coalesce(properties->>'inquiry_key',properties->>'order_key') key,
                count(*) n,count(sentMs) sent,sum(coalesce(properties->>'amount',0)) amount
            FROM analytics_outbox WHERE occurredMs>=?1 AND occurredMs<?2
                AND event IN ('order_created','payment_succeeded','address_registered','production_completed','shipment_registered',
                    'order_held','address_correction_requested','shipment_returned','shipment_resent','inquiry_submitted','inquiry_answered')
            GROUP BY 1,2
        ) SELECT event,coalesce(sum(e.n),0) AS "database",coalesce(sum(r.n),0) recorded,coalesce(sum(r.sent),0) sent,
            count(*) FILTER(WHERE e.n IS NOT r.n OR e.amount IS NOT r.amount) mismatched_keys
        FROM expected e FULL JOIN receipts r USING(event,key) GROUP BY event`);
    const sms = table('local_sms_events') ? db.prepare(`SELECT count(*) queued,
        count(*) FILTER(WHERE state='delivered') delivered,count(*) FILTER(WHERE state='failed') failed,
        count(*) FILTER(WHERE kind='reply') replies,count(*) FILTER(WHERE kind='reply' AND state='delivered') replies_delivered
        FROM local_sms_events WHERE createdAt>=? AND createdAt<?`).get(from, end) : null;
    const queue = db.prepare('SELECT count(nextMs) pending,count(*) FILTER(WHERE rejected=1) rejected FROM analytics_outbox').get();
    return {
        environment: 'test', time_zone: 'Asia/Seoul', first_day, last_day, sales: { ...sales }, address_windows, seconds,
        inquiries: { submitted: inquiries.length, answered: inquiries.filter(row => row.answered != null && row.answered <= measured).length },
        sms: sms && { ...sms }, queue: { ...queue }, reconciliation: Object.fromEntries(comparison.map(({ event, ...counts }) => [event, counts])),
    };
}

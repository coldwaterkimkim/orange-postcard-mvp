import { fields, HttpError } from './input.mjs';
import { arrivalLookupPath, arrivalNotice, orderLinkLabel, orderLookupPath, shippedLinkLabel, shippedNotice } from './sms-copy.mjs';

const kinds = ['all', 'paid', 'address', 'shipped', 'arrival', 'otp', 'reply', 'reminder24', 'reminder72'];

export function smsCommand(body) {
    const invalid = () => { throw new HttpError(400, '문자 처리 요청을 확인해 주세요.'); };
    if (['pause', 'resume'].includes(body?.action)) {
        fields(body, ['action', 'kind']);
        if (!kinds.includes(body.kind)) invalid();
    } else {
        fields(body, ['action', 'id', 'attempts', 'messageId']);
        if (!['retry', 'check'].includes(body.action) || typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id)
            || !Number.isSafeInteger(body.attempts) || body.attempts < 0 ||
            (body.messageId !== undefined && (body.action !== 'check' || typeof body.messageId !== 'string'
                || !/^M[A-Za-z0-9_-]{8,95}$/.test(body.messageId)))) invalid();
    }
    return body;
}

// Local simulations never call an SMS transport. A row is a durable event in the
// development inbox. Its simulated processing state is kept separately from the reply.
export function openSmsControl(db, transaction, clock) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS local_sms_pauses(kind TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS local_sms_events(
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, createdAt INTEGER NOT NULL,
            state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, UNIQUE(kind,ref)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS local_reply_event AFTER INSERT ON inquiry_answer_messages
        BEGIN
            INSERT INTO local_sms_events(id,kind,ref,createdAt,state)
            VALUES(lower(hex(randomblob(32))),'reply',NEW.inquiryId,NEW.createdAt,
                CASE WHEN EXISTS(SELECT 1 FROM local_sms_pauses WHERE kind IN ('all','reply')) THEN 'held' ELSE 'simulated' END)
            ON CONFLICT(kind,ref) DO NOTHING;
        END;
    `);
    for (const [kind, table, ref, stamp, event = 'INSERT', condition = ''] of [
        ['otp', 'lookup_challenges', 'NEW.id', 'NEW.issuedAt'],
        ['paid', 'order_approvals', 'NEW.orderId', 'NEW.approvedAt'],
        ['shipped', 'shipments', 'NEW.id', 'NEW.shippedAt'],
        ['arrival', 'shipments', 'NEW.id', 'NEW.deliveredAt', 'UPDATE OF deliveredAt',
            'WHEN OLD.deliveredAt IS NULL AND NEW.deliveredAt IS NOT NULL'],
        ['address', 'addresses', 'NEW.orderId', "CAST(unixepoch('subsec')*1000 AS INTEGER)"],
    ]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS local_${kind}_event AFTER ${event} ON ${table} ${condition}
            BEGIN
              INSERT OR IGNORE INTO local_sms_events(id,kind,ref,createdAt,state,reason)
                SELECT lower(hex(randomblob(32))),'${kind}',${ref},coalesce(${stamp},0),
                    CASE WHEN stopped THEN 'held' ELSE 'simulated' END,
                    CASE WHEN stopped THEN 'paused' END
                FROM (SELECT EXISTS(SELECT 1 FROM local_sms_pauses WHERE kind IN ('all','${kind}')) AS stopped);
            END;`);
    }
    const shipmentRows = db.prepare(`SELECT e.id,e.kind AS type,e.createdAt,s.orderId,o.senderPhone AS phone,o.locator
        FROM local_sms_events e JOIN shipments s ON s.id=e.ref JOIN orders o ON o.orderId=s.orderId
        WHERE e.kind IN ('shipped','arrival') AND e.state='simulated' ORDER BY e.rowid DESC`);
    // A paused notice can lose its meaning before it is resumed. Match this shipment,
    // not just the order, and never release an obsolete dispatch after arrival.
    const currentShipment = `EXISTS (
        SELECT 1 FROM shipments s JOIN addresses a ON a.shipmentId=s.id
        JOIN orders o ON o.orderId=a.orderId
        WHERE s.id=local_sms_events.ref AND o.status='paid' AND s.problem=0
            AND (local_sms_events.kind='arrival')=(s.deliveredAt IS NOT NULL)
            AND coalesce((SELECT kind FROM fulfillment_incidents WHERE orderId=s.orderId ORDER BY id DESC LIMIT 1),'')
                NOT IN ('returned','lost'))`;
    const expireShipment = db.prepare(`UPDATE local_sms_events SET state='expired',reason='superseded'
        WHERE kind IN ('shipped','arrival') AND state='held' AND NOT ${currentShipment}`);
    const expire = db.prepare(`UPDATE local_sms_events SET state='expired',reason='expired'
        WHERE kind='otp' AND state='held' AND NOT EXISTS (
            SELECT 1 FROM lookup_challenges c WHERE c.id=ref AND c.remaining>0 AND c.issuedAt>?)`);
    const pauses = db.prepare('SELECT kind FROM local_sms_pauses ORDER BY kind');
    const withheld = db.prepare(`SELECT kind,CASE WHEN kind='otp' THEN 'lookup-'||c.rowid ELSE ref END AS ref
        FROM local_sms_events e LEFT JOIN lookup_challenges c ON e.kind='otp' AND e.ref=c.id
        WHERE state<>'simulated'`);
    const find = db.prepare("SELECT * FROM local_sms_events WHERE kind='reply' AND ref=?");
    function decorate(item) {
        if (item.notificationStatus !== 'sent') return item;
        const event = find.get(item.id);
        if (!event || event.state === 'simulated') return item;
        return { ...item, deliveryStatus: event.state, smsId: event.id, smsAttempts: event.attempts };
    }
    function command(input) {
        const { action, kind, id, attempts } = smsCommand(input);
        return transaction(() => {
            expire.run(clock()-180000);
            expireShipment.run();
            if (action === 'pause') db.prepare('INSERT OR IGNORE INTO local_sms_pauses VALUES(?)').run(kind);
            else if (action === 'resume') {
                db.prepare('DELETE FROM local_sms_pauses WHERE kind=?').run(kind);
                db.exec(`UPDATE local_sms_events SET state='simulated',reason=NULL WHERE state='held'
                    AND NOT EXISTS (SELECT 1 FROM local_sms_pauses p WHERE p.kind IN ('all',local_sms_events.kind))`);
            } else if (action !== 'retry' || !db.prepare(`
                    UPDATE local_sms_events SET state=CASE WHEN EXISTS
                        (SELECT 1 FROM local_sms_pauses p WHERE p.kind IN ('all',local_sms_events.kind))
                        THEN 'held' ELSE 'simulated' END, attempts=attempts+1,reason=NULL
                    WHERE id=? AND state='failed' AND attempts=? AND (
                        (kind='reply' AND EXISTS(SELECT 1 FROM inquiries WHERE inquiries.id=local_sms_events.ref AND replySmsEnabled=1))
                        OR (kind IN ('shipped','arrival') AND ${currentShipment}))
                `).run(id, attempts).changes) {
                throw new HttpError(409, '문자 상태를 다시 확인해 주세요.');
            }
            return { ok: true };
        });
    }
    return {
        command, decorate, paused() {
            expire.run(clock()-180000);
            expireShipment.run();
            return pauses.all().map(row => row.kind);
        },
        shipmentMessages() {
            return shipmentRows.all().map(({ createdAt, locator, ...row }) => {
                const arrived = row.type === 'arrival';
                return { ...row, createdAt: new Date(createdAt).toISOString(),
                    text: arrived ? arrivalNotice : shippedNotice,
                    linkLabel: arrived ? orderLinkLabel : shippedLinkLabel,
                    link: arrived ? arrivalLookupPath(locator) : orderLookupPath(locator) };
            });
        },
        projectInbox({ messages }) {
            const hidden = new Set(withheld.all().map(row => row.kind + ':' + row.ref));
            if (!hidden.size) return { messages };
            return { messages: messages.filter(row => {
                if (row.type === 'lookup-code') return !hidden.has('otp:' + row.id);
                if (row.type === 'inquiry-answer') return !hidden.has('reply:' + row.inquiryId);
                return !hidden.has(row.type + ':' + row.orderId);
            }) };
        },
    };
}

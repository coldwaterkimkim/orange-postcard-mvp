import { HttpError, fields } from './input.mjs';
import { addressNotice, legacyShippedNotice, orderLinkLabel, orderLookupPath, paidNotice,
    reminder24Notice, replyLinkLabel, replyNotice, shippedLinkLabel, shippedNotice } from './sms-copy.mjs';

const messages = {
    saved: '나중에 주소를 입력하려면 내 주문 링크를 열어 주세요.',
    address: addressNotice,
    reminder: reminder24Notice,
    resend: '엽서 주문 링크를 다시 보내드려요. 링크를 열어 진행 상황을 확인해 주세요.',
    shipped: legacyShippedNotice,
};
const previews = ['reminder', 'resend', 'shipped'];

export function openInquiryInbox(db, clock, smsFrom) {
    db.exec(`CREATE TABLE IF NOT EXISTS inquiry_answer_messages (
        inquiryId TEXT PRIMARY KEY REFERENCES inquiry_replies(inquiryId),
        phone TEXT NOT NULL, fromPhone TEXT, createdAt INTEGER NOT NULL
    ) STRICT`);
    const insert = db.prepare(`INSERT INTO inquiry_answer_messages(inquiryId,phone,fromPhone,createdAt)
        VALUES (?,?,?,?) ON CONFLICT(inquiryId) DO NOTHING`);
    const rows = db.prepare(`SELECT m.inquiryId,m.phone,m.fromPhone,m.createdAt,i.origin FROM inquiry_answer_messages m
        JOIN inquiries i ON i.id=m.inquiryId ORDER BY m.createdAt DESC,m.rowid DESC`);
    return {
        record(inquiryId, phone) { insert.run(inquiryId, phone, smsFrom, clock()); },
        messages() {
            return rows.all().map(({ inquiryId, phone, fromPhone, createdAt, origin }) => ({
                id: 'inquiry-answer-' + inquiryId, type: 'inquiry-answer', inquiryId, phone, fromPhone,
                createdAt: new Date(createdAt).toISOString(), text: replyNotice,
                link: (origin ?? '') + '/inquiries/?via=sms#' + inquiryId, linkLabel: replyLinkLabel,
            }));
        },
    };
}

// This provider only records SQLite rows. Changing order state and recording its event commit together.
export function openInbox(db, smsFrom) {
    // SQLite CHECK constraints require a table rebuild. The store holds BEGIN IMMEDIATE
    // until every original message and both event triggers are in place again.
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='inbox_messages'").get();
    const upgrade = table && !table.sql.includes("'saved'");
    if (upgrade) db.exec(`
        DROP TRIGGER IF EXISTS inbox_on_paid;
        DROP TRIGGER IF EXISTS inbox_on_address;
        ALTER TABLE inbox_messages RENAME TO inbox_messages_before_saved;
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS inbox_messages (
            id INTEGER PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(orderId),
            type TEXT NOT NULL CHECK(type IN ('paid','address','reminder','resend','shipped','saved')),
            createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            UNIQUE(orderId,type)
        ) STRICT;
    `);
    if (upgrade) db.exec(`
        INSERT INTO inbox_messages(id,orderId,type,createdAt)
            SELECT id,orderId,type,createdAt FROM inbox_messages_before_saved;
        DROP TABLE inbox_messages_before_saved;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('inbox_messages') WHERE name='fromPhone'").get()) {
        db.exec('ALTER TABLE inbox_messages ADD COLUMN fromPhone TEXT');
    }
    db.exec(`
        CREATE TRIGGER IF NOT EXISTS inbox_on_paid AFTER UPDATE OF status ON orders
            WHEN OLD.status <> 'paid' AND NEW.status = 'paid'
            BEGIN
                INSERT INTO inbox_messages(orderId,type) VALUES (NEW.orderId,'paid')
                    ON CONFLICT(orderId,type) DO NOTHING;
            END;
        CREATE TRIGGER IF NOT EXISTS inbox_on_address AFTER INSERT ON addresses
            BEGIN
                INSERT INTO inbox_messages(orderId,type) VALUES (NEW.orderId,'address')
                    ON CONFLICT(orderId,type) DO NOTHING;
            END;
        -- On first opening an older dev database, capture its already-completed events once.
        INSERT INTO inbox_messages(orderId,type) SELECT orderId,'paid' FROM orders WHERE status='paid'
            ON CONFLICT(orderId,type) DO NOTHING;
        INSERT INTO inbox_messages(orderId,type) SELECT orderId,'address' FROM addresses WHERE true
            ON CONFLICT(orderId,type) DO NOTHING;
    `);
    // Actual tracked notifications live in local_sms_events. Hide their earlier previews.
    const list = db.prepare(`SELECT m.id,m.orderId,m.type,o.senderPhone AS phone,o.amount,o.locator,m.createdAt,m.fromPhone,
            m.type='shipped' AND a.shippedAt IS NULL AS shippingPreview
        FROM inbox_messages m JOIN orders o ON m.orderId=o.orderId
        LEFT JOIN addresses a ON m.type='shipped' AND a.orderId=m.orderId
        WHERE a.shipmentId IS NULL
        ORDER BY m.id DESC`);
    const stampSender = db.prepare("UPDATE inbox_messages SET fromPhone=? WHERE orderId=? AND type='paid' AND fromPhone IS NULL");
    const insert = db.prepare('INSERT INTO inbox_messages(orderId,type) VALUES (?,?) ON CONFLICT(orderId,type) DO NOTHING');
    const orderStatus = db.prepare(`SELECT o.status, a.orderId IS NOT NULL AS registered, a.shipmentId
        FROM orders o LEFT JOIN addresses a ON a.orderId=o.orderId WHERE o.orderId=?`);
    return {
        capturePaidSender(orderId) {
            // inbox_on_paid has just inserted this row in the same approval transaction.
            if (smsFrom) stampSender.run(smsFrom, orderId);
        },
        list(otherMessages) {
            const rows = list.all().map(({ amount, fromPhone, locator, shippingPreview, ...row }) => {
                if (row.type === 'saved') row.fromPhone = fromPhone ?? smsFrom;
                if (row.type === 'paid' && fromPhone) row.fromPhone = fromPhone;
                row.link = orderLookupPath(locator);
                if (shippingPreview) return { ...row, linkLabel: shippedLinkLabel, text: shippedNotice };
                row.linkLabel = orderLinkLabel;
                return { ...row, text: row.type === 'paid' ? paidNotice(amount) : messages[row.type] };
            });
            if (!otherMessages.length) return { messages: rows };
            return { messages: [...otherMessages, ...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
        },
        preview(body) {
            fields(body, ['orderId', 'type']);
            if (typeof body.orderId !== 'string' || body.orderId.length !== 36 || !previews.includes(body.type)) {
                throw new HttpError(400, '미리 볼 주문과 알림 종류를 확인해 주세요.');
            }
            const order = orderStatus.get(body.orderId);
            if (!order) throw new HttpError(404, '주문을 찾을 수 없어요.');
            if (order.status !== 'paid') throw new HttpError(409, '결제 완료 후 알림을 미리 볼 수 있어요.');
            if (body.type === 'reminder' && order.registered) {
                throw new HttpError(409, '이미 주소를 등록한 주문이에요.');
            }
            if (body.type === 'shipped' && !order.registered) {
                throw new HttpError(409, '주소 등록 후 발송 알림을 미리 볼 수 있어요.');
            }
            if (body.type === 'shipped' && order.shipmentId !== null) return { created: false };
            return { created: insert.run(body.orderId, body.type).changes === 1 };
        },
    };
}

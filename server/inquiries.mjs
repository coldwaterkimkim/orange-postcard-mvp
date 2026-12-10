import { randomUUID } from 'node:crypto';
import { HttpError, inquiryInput } from './input.mjs';
import { fulfillmentStatus } from './fulfillment.mjs';

const sentences = new Intl.Segmenter('ko', { granularity: 'sentence' });

function inquiryPreview(body) {
    const firstLine = body.split('\n', 1)[0];
    const sentence = sentences.segment(firstLine).containing(0)?.segment.trimEnd() ?? '';
    // ICU also handles decimals and quoted endings. Korean ellipses can end a sentence on their own.
    const ending = /…+[\p{Pe}\p{Pf}"']*|[.!?。！？]+[\p{Pe}\p{Pf}"']*$/u.exec(sentence);
    if (ending) return sentence.slice(0, ending.index + ending[0].length);
    return Array.from(sentence).slice(0, 80).join('');
}

function projectOrder({ day, sequence, ...order }) {
    return day ? { ...order, postcardNumber: { day, sequence } } : order;
}

export function openInquiries(db, clock, withSender, settleDue) {
    db.function('inquiry_preview', { deterministic: true }, inquiryPreview);
    db.exec(`
        CREATE TABLE IF NOT EXISTS inquiries (
            id TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, senderPhone TEXT NOT NULL, senderName TEXT NOT NULL,
            orderId TEXT REFERENCES orders(orderId), body TEXT NOT NULL, createdAt INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS inquiries_sender_time ON inquiries(senderPhone,senderName,createdAt);
        CREATE INDEX IF NOT EXISTS orders_sender ON orders(senderPhone,senderName);
    `);
    const candidates = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId WHERE o.senderPhone=? AND o.senderName=?
        ORDER BY o.rowid DESC`);
    const ownedOrder = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence,
        a.orderId IS NOT NULL AS registered,a.producedAt,a.shippedAt FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId LEFT JOIN addresses a ON a.orderId=o.orderId
        WHERE o.orderId=? AND o.senderPhone=? AND o.senderName=?`);
    const list = db.prepare(`SELECT id,status,inquiry_preview(body) AS preview,createdAt
        FROM inquiries WHERE senderPhone=? AND senderName=? ORDER BY createdAt DESC,rowid DESC`);
    const byId = db.prepare('SELECT id,body,status,createdAt,orderId FROM inquiries WHERE id=? AND senderPhone=? AND senderName=?');
    const prior = db.prepare('SELECT id,senderPhone,senderName,body,orderId FROM inquiries WHERE requestId=?');
    const insert = db.prepare('INSERT INTO inquiries(id,requestId,senderPhone,senderName,body,orderId,createdAt) VALUES (?,?,?,?,?,?,?)');

    return {
        orders(token) {
            return withSender(token, ({ senderPhone, senderName }) => {
                settleDue();
                return { orders: candidates.all(senderPhone, senderName).map(projectOrder) };
            });
        },
        list(token) {
            return withSender(token, ({ senderPhone, senderName }) => ({
                inquiries: list.all(senderPhone, senderName).map(row => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })),
            }));
        },
        detail(token, id) {
            return withSender(token, ({ senderPhone, senderName }) => {
                const row = byId.get(id, senderPhone, senderName);
                if (!row) throw new HttpError(404, '문의를 찾을 수 없어요.');
                let relatedOrder = null;
                if (row.orderId) {
                    settleDue();
                    const linked = ownedOrder.get(row.orderId, senderPhone, senderName);
                    if (linked) {
                        const { registered, producedAt, shippedAt, ...order } = linked;
                        relatedOrder = { ...projectOrder(order), fulfillmentStatus: fulfillmentStatus(order.status, registered, producedAt, shippedAt) };
                    }
                }
                return { inquiry: { id, body: row.body, status: row.status, createdAt: new Date(row.createdAt).toISOString(), relatedOrder, reply: null } };
            });
        },
        create(token, input) {
            return withSender(token, ({ senderPhone, senderName }) => {
                const { requestId, orderId, body } = inquiryInput(input);
                if (orderId && !ownedOrder.get(orderId, senderPhone, senderName)) {
                    throw new HttpError(404, '연결할 주문을 찾을 수 없어요.');
                }
                const existing = prior.get(requestId);
                if (existing) {
                    if (existing.senderPhone !== senderPhone || existing.senderName !== senderName ||
                        existing.orderId !== orderId || existing.body !== body) {
                        throw new HttpError(409, '이미 사용한 문의 요청 번호예요.');
                    }
                    return { id: existing.id };
                }
                const id = randomUUID();
                insert.run(id, requestId, senderPhone, senderName, body, orderId, clock());
                return { id };
            });
        },
    };
}

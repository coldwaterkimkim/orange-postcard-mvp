import { randomUUID } from 'node:crypto';
import { HttpError, fields, inquiryInput, inquiryReplyInput } from './input.mjs';
import { fulfillmentStatus } from './fulfillment.mjs';
import { openInquiryInbox } from './inbox.mjs';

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

export function openInquiries(db, clock, withSender, settleDue, transaction, smsFrom) {
    db.function('inquiry_preview', { deterministic: true }, inquiryPreview);
    db.exec(`
        CREATE TABLE IF NOT EXISTS inquiries (
            id TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, senderPhone TEXT NOT NULL, senderName TEXT NOT NULL,
            orderId TEXT REFERENCES orders(orderId), body TEXT NOT NULL, createdAt INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS inquiries_sender_time ON inquiries(senderPhone,senderName,createdAt);
        CREATE INDEX IF NOT EXISTS orders_sender ON orders(senderPhone,senderName);
        CREATE TABLE IF NOT EXISTS inquiry_replies (
            inquiryId TEXT PRIMARY KEY REFERENCES inquiries(id), body TEXT NOT NULL, createdAt INTEGER NOT NULL,
            notificationStatus TEXT NOT NULL DEFAULT 'pending' CHECK(notificationStatus IN ('pending','failed','sent'))
        ) STRICT;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('inquiries') WHERE name='origin'").get()) {
        db.exec('ALTER TABLE inquiries ADD COLUMN origin TEXT');
    }
    const inbox = openInquiryInbox(db, clock, smsFrom);
    const candidates = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId WHERE o.senderPhone=? AND o.senderName=?
        ORDER BY o.rowid DESC`);
    const ownedOrder = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence,
        a.orderId IS NOT NULL AS registered,a.producedAt,a.shippedAt FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId LEFT JOIN addresses a ON a.orderId=o.orderId
        WHERE o.orderId=? AND o.senderPhone=? AND o.senderName=?`);
    const list = db.prepare(`SELECT id,status,inquiry_preview(body) AS preview,createdAt
        FROM inquiries WHERE senderPhone=? AND senderName=? ORDER BY createdAt DESC,rowid DESC`);
    const detailSql = `SELECT i.id,i.status,i.body,i.createdAt,i.orderId,i.senderPhone,i.senderName,
        r.body AS replyBody,r.createdAt AS repliedAt,r.notificationStatus
        FROM inquiries i LEFT JOIN inquiry_replies r ON r.inquiryId=i.id WHERE i.id=?`;
    const bySender = db.prepare(detailSql + ' AND i.senderPhone=? AND i.senderName=?');
    const byId = db.prepare(detailSql);
    const adminList = db.prepare(`SELECT i.id,i.status,inquiry_preview(i.body) AS preview,i.createdAt,i.senderName,r.notificationStatus
        FROM inquiries i LEFT JOIN inquiry_replies r ON r.inquiryId=i.id
        ORDER BY i.status='pending' DESC, CASE WHEN i.status='pending' THEN i.createdAt END ASC,r.createdAt DESC,i.rowid ASC`);
    const prior = db.prepare('SELECT id,senderPhone,senderName,body,orderId FROM inquiries WHERE requestId=?');
    const insert = db.prepare('INSERT INTO inquiries(id,requestId,senderPhone,senderName,body,orderId,createdAt,origin) VALUES (?,?,?,?,?,?,?,?)');
    const insertReply = db.prepare('INSERT INTO inquiry_replies(inquiryId,body,createdAt) VALUES (?,?,?)');
    const markAnswered = db.prepare("UPDATE inquiries SET status='answered' WHERE id=?");
    const sent = db.prepare("UPDATE inquiry_replies SET notificationStatus='sent' WHERE inquiryId=?");
    const failed = db.prepare("UPDATE inquiry_replies SET notificationStatus='failed' WHERE inquiryId=? AND notificationStatus<>'sent'");
    const delivery = db.prepare(`SELECT i.senderPhone,r.notificationStatus FROM inquiries i
        LEFT JOIN inquiry_replies r ON r.inquiryId=i.id WHERE i.id=?`);

    function requireInquiry(row) {
        if (!row) throw new HttpError(404, '문의를 찾을 수 없어요.');
        return row;
    }

    function projectDetail(row) {
        const { id, body, status, createdAt, orderId, senderName, senderPhone, replyBody, repliedAt } = row;
        let relatedOrder = null;
        if (orderId) {
            settleDue();
            const linked = ownedOrder.get(orderId, senderPhone, senderName);
            if (linked) {
                const { registered, producedAt, shippedAt, ...order } = linked;
                relatedOrder = { ...projectOrder(order), fulfillmentStatus: fulfillmentStatus(order.status, registered, producedAt, shippedAt) };
            }
        }
        const reply = repliedAt === null ? null : { body: replyBody, createdAt: new Date(repliedAt).toISOString() };
        return { id, body, status, createdAt: new Date(createdAt).toISOString(), relatedOrder, reply };
    }

    function adminDetail(id) {
        return transaction(() => {
            const row = requireInquiry(byId.get(id));
            return { inquiry: { ...projectDetail(row), senderName: row.senderName, senderPhone: row.senderPhone,
                notificationStatus: row.notificationStatus } };
        });
    }

    function deliver(id, retryFailed) {
        try {
            transaction(() => {
                const { senderPhone, notificationStatus } = requireInquiry(delivery.get(id));
                if (notificationStatus === null) throw new HttpError(409, '답변을 먼저 등록해 주세요.');
                if (notificationStatus === 'sent' || (notificationStatus === 'failed' && !retryFailed)) return;
                inbox.record(id, senderPhone);
                sent.run(id);
            });
        } catch (error) {
            if (error instanceof HttpError) throw error;
            // The receipt rolled back. A concurrent retry may already have committed a successful delivery.
            transaction(() => failed.run(id));
        }
    }

    return {
        messages: inbox.messages,
        admin: {
            list() {
                return { inquiries: adminList.all().map(row => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })) };
            },
            detail: adminDetail,
            answer(id, input) {
                const body = inquiryReplyInput(input);
                const pending = transaction(() => {
                    const row = requireInquiry(byId.get(id));
                    if (row.replyBody !== null) {
                        if (row.replyBody !== body) throw new HttpError(409, '이미 다른 답변이 등록됐어요.');
                        return row.notificationStatus === 'pending';
                    }
                    insertReply.run(id, body, clock());
                    markAnswered.run(id);
                    return true;
                });
                if (pending) deliver(id, false);
                return adminDetail(id);
            },
            notify(id, input) {
                fields(input, []);
                deliver(id, true);
                return adminDetail(id);
            },
        },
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
            return withSender(token, ({ senderPhone, senderName }) => ({
                inquiry: projectDetail(requireInquiry(bySender.get(id, senderPhone, senderName))),
            }));
        },
        create(token, input, origin) {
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
                insert.run(id, requestId, senderPhone, senderName, body, orderId, clock(), origin);
                return { id };
            });
        },
    };
}

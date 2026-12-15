import { randomUUID } from 'node:crypto';
import { HttpError, fields, guestInquiryInput, inquiryInput, inquiryReplyInput } from './input.mjs';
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
        CREATE TABLE IF NOT EXISTS guest_inquiry_submissions (
            phone TEXT NOT NULL, peer TEXT NOT NULL, submittedAt INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS guest_inquiry_phone ON guest_inquiry_submissions(phone,submittedAt);
        CREATE INDEX IF NOT EXISTS guest_inquiry_peer ON guest_inquiry_submissions(peer,submittedAt);
        CREATE INDEX IF NOT EXISTS guest_inquiry_time ON guest_inquiry_submissions(submittedAt);
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('inquiries') WHERE name='origin'").get()) {
        db.exec('ALTER TABLE inquiries ADD COLUMN origin TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('inquiries') WHERE name='replySmsEnabled'").get()) {
        // All inquiries created before guest submission required an authenticated sender.
        db.exec('ALTER TABLE inquiries ADD COLUMN replySmsEnabled INTEGER NOT NULL DEFAULT 1 CHECK(replySmsEnabled IN (0,1))');
    }
    const inbox = openInquiryInbox(db, clock, smsFrom);
    const candidates = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId WHERE o.senderPhone=? AND o.senderName=?
        ORDER BY o.rowid DESC`);
    const ownedOrder = db.prepare(`SELECT o.orderId,o.receiverName,o.status,p.day,p.sequence,
        a.orderId IS NOT NULL AS registered,a.producedAt,a.shippedAt,s.deliveredAt FROM orders o
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId LEFT JOIN addresses a ON a.orderId=o.orderId LEFT JOIN shipments s ON s.id=a.shipmentId
        WHERE o.orderId=? AND o.senderPhone=? AND o.senderName=?`);
    const list = db.prepare(`SELECT id,status,inquiry_preview(body) AS preview,createdAt
        FROM inquiries WHERE senderPhone=? AND senderName=? ORDER BY createdAt DESC,rowid DESC`);
    const detailSql = `SELECT i.id,i.status,i.body,i.createdAt,i.orderId,i.senderPhone,i.senderName,i.replySmsEnabled,
        r.body AS replyBody,r.createdAt AS repliedAt,r.notificationStatus
        FROM inquiries i LEFT JOIN inquiry_replies r ON r.inquiryId=i.id WHERE i.id=?`;
    const bySender = db.prepare(detailSql + ' AND i.senderPhone=? AND i.senderName=?');
    const byId = db.prepare(detailSql);
    const adminList = db.prepare(`SELECT i.id,i.status,inquiry_preview(i.body) AS preview,i.createdAt,i.senderName,
        CASE WHEN i.replySmsEnabled=0 THEN 'unverified' ELSE r.notificationStatus END AS notificationStatus
        FROM inquiries i LEFT JOIN inquiry_replies r ON r.inquiryId=i.id
        ORDER BY i.status='pending' DESC, CASE WHEN i.status='pending' THEN i.createdAt END ASC,r.createdAt DESC,i.rowid ASC`);
    const prior = db.prepare('SELECT id,senderPhone,senderName,body,orderId FROM inquiries WHERE requestId=?');
    const insert = db.prepare('INSERT INTO inquiries(id,requestId,senderPhone,senderName,body,orderId,createdAt,origin,replySmsEnabled) VALUES (?,?,?,?,?,?,?,?,?)');
    const enableSms = db.prepare('UPDATE inquiries SET replySmsEnabled=1 WHERE id=? AND replySmsEnabled=0');
    const expireSubmissions = db.prepare('DELETE FROM guest_inquiry_submissions WHERE submittedAt<=?');
    const phoneCount = db.prepare('SELECT count(*) AS n FROM guest_inquiry_submissions WHERE phone=?');
    const peerCount = db.prepare('SELECT count(*) AS n FROM guest_inquiry_submissions WHERE peer=?');
    const recordSubmission = db.prepare('INSERT INTO guest_inquiry_submissions(phone,peer,submittedAt) VALUES (?,?,?)');
    const insertReply = db.prepare('INSERT INTO inquiry_replies(inquiryId,body,createdAt) VALUES (?,?,?)');
    const markAnswered = db.prepare("UPDATE inquiries SET status='answered' WHERE id=?");
    const sent = db.prepare("UPDATE inquiry_replies SET notificationStatus='sent' WHERE inquiryId=?");
    const failed = db.prepare("UPDATE inquiry_replies SET notificationStatus='failed' WHERE inquiryId=? AND notificationStatus<>'sent'");
    const delivery = db.prepare(`SELECT i.senderPhone,i.replySmsEnabled,r.notificationStatus FROM inquiries i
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
                const { registered, producedAt, shippedAt, deliveredAt, ...order } = linked;
                relatedOrder = { ...projectOrder(order), fulfillmentStatus: fulfillmentStatus(order.status, registered, producedAt, shippedAt, deliveredAt) };
            }
        }
        const reply = repliedAt === null ? null : { body: replyBody, createdAt: new Date(repliedAt).toISOString() };
        return { id, body, status, createdAt: new Date(createdAt).toISOString(), relatedOrder, reply,
            replySmsEnabled: Boolean(row.replySmsEnabled) };
    }

    function adminDetail(id) {
        return transaction(() => {
            const row = requireInquiry(byId.get(id));
            return { inquiry: { ...projectDetail(row), senderName: row.senderName, senderPhone: row.senderPhone,
                notificationStatus: row.replySmsEnabled ? row.notificationStatus : 'unverified' } };
        });
    }

    function deliver(id, retryFailed) {
        try {
            transaction(() => {
                const { senderPhone, replySmsEnabled, notificationStatus } = requireInquiry(delivery.get(id));
                if (!replySmsEnabled) return;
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

    function createInquiry({ requestId, orderId, body }, { senderName, senderPhone }, origin, guestPeer = null) {
        const existing = prior.get(requestId);
        if (existing) {
            if (existing.senderPhone !== senderPhone || existing.senderName !== senderName ||
                existing.orderId !== orderId || existing.body !== body) {
                throw new HttpError(409, '이미 사용한 문의 요청 번호예요.');
            }
            return { id: existing.id };
        }
        const now = clock();
        if (guestPeer !== null) {
            expireSubmissions.run(now - 3_600_000);
            if (phoneCount.get(senderPhone).n >= 5 || peerCount.get(guestPeer).n >= 20) {
                throw new HttpError(429, '요청이 많아요. 잠시 뒤 다시 시도해 주세요.');
            }
            recordSubmission.run(senderPhone, guestPeer, now);
        }
        const id = randomUUID();
        insert.run(id, requestId, senderPhone, senderName, body, orderId, now, origin, guestPeer === null ? 1 : 0);
        return { id };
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
        enableNotifications(token, id, input) {
            const answered = withSender(token, ({ senderPhone, senderName }) => {
                fields(input, []);
                const row = requireInquiry(bySender.get(id, senderPhone, senderName));
                enableSms.run(id);
                return row.repliedAt !== null;
            });
            // Answer registration and enrollment may arrive in either order.
            if (answered) deliver(id, true);
            return { ok: true };
        },
        createGuest(input, peer, origin) {
            const guest = guestInquiryInput(input);
            return transaction(() => createInquiry({ ...guest, orderId: null }, guest, origin, peer || 'unknown'));
        },
        create(token, input, origin) {
            return withSender(token, (sender) => {
                const inquiry = inquiryInput(input);
                if (inquiry.orderId && !ownedOrder.get(inquiry.orderId, sender.senderPhone, sender.senderName)) {
                    throw new HttpError(404, '연결할 주문을 찾을 수 없어요.');
                }
                return createInquiry(inquiry, sender, origin);
            });
        },
    };
}

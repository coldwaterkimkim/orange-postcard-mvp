import { randomBytes, randomUUID } from 'node:crypto';
import { openAnalytics } from './analytics-store.mjs';
import { checkoutAnalytics, addressAnalytics } from './analytics.mjs';
import { DatabaseSync } from 'node:sqlite';
import { checkoutLifetime, paidLifetime, openOrderAccess } from './order-access.mjs';
import { openLookup } from './lookup.mjs';
import { openInquiries } from './inquiries.mjs';
import { openFulfillment } from './fulfillment.mjs';
import { openOperations } from './operations.mjs';
import { openSmsControl } from './sms-control.mjs';
import { openInbox } from './inbox.mjs';
import { openPostcardNumbers } from './postcard-numbers.mjs';
import { openAddresses } from './addresses.mjs';
import { HttpError, fields, orderInput } from './input.mjs';

const AMOUNT = 3900;

export function openStore(filename, clock = Date.now, smsFrom = null) {
    const db = new DatabaseSync(filename);
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
    db.exec(`
        CREATE TABLE IF NOT EXISTS orders (
            orderId TEXT PRIMARY KEY, ownerToken TEXT NOT NULL UNIQUE, requestId TEXT NOT NULL UNIQUE,
            message TEXT NOT NULL, receiverName TEXT NOT NULL, receiverPhone TEXT NOT NULL,
            senderName TEXT NOT NULL, senderPhone TEXT NOT NULL, amount INTEGER NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending','paid','cancelled','failed','processing')),
            dueAt INTEGER, CHECK ((status = 'processing') = (dueAt IS NOT NULL))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS order_approvals (
            id INTEGER PRIMARY KEY, orderId TEXT NOT NULL UNIQUE REFERENCES orders(orderId), approvedAt INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS orders_due ON orders(dueAt) WHERE dueAt IS NOT NULL;
    `);
    const { numbers, addresses, inbox, fulfillment, lookup, inquiries, byOwner } = transaction(() => {
        const numbers = openPostcardNumbers(db, clock);
        const byOwner = openOrderAccess(db, clock, token => lookup.requireSender(token));
        const addresses = openAddresses(db, clock, byOwner);
        const fulfillment = openFulfillment(db, clock, transaction);
        const inbox = openInbox(db, smsFrom);
        const lookup = openLookup(db, clock, transaction, settleDue, smsFrom, (...args) => analytics.record(...args));
        const inquiries = openInquiries(db, clock, lookup.withSender, settleDue, transaction, smsFrom);
        return { numbers, addresses, inbox, fulfillment, lookup, inquiries, byOwner };
    });
    const sms = transaction(() => openSmsControl(db, transaction, clock));
    const operations = openOperations(db, clock, transaction, settleDue, sms);
    const analytics = transaction(() => openAnalytics(db, clock));
    let timer;

    function transaction(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    function recipientInfo(token, state) {
        const { orderId } = typeof token === 'object' ? byOwner(token) : db.prepare(`SELECT orderId FROM address_links WHERE shareToken=?
            UNION ALL SELECT orderId FROM orders WHERE ownerToken=?`).get(token, token);
        return { ...state, ...analytics.keys(orderId) };
    }
    function markPaid(orderId) {
        const approvedAt = clock();
        db.prepare(`UPDATE orders SET status='paid', dueAt=NULL, paymentUpdatedAt=?,
            ownerExpiresAt=CASE WHEN ownerExpiresAt IS NOT NULL THEN ? END WHERE orderId=?`)
            .run(approvedAt, approvedAt + paidLifetime, orderId);
        inbox.capturePaidSender(orderId);
        db.prepare('INSERT INTO order_approvals(orderId,approvedAt) VALUES (?,?)').run(orderId, approvedAt);
        numbers.issue(orderId, approvedAt);
        addresses.issue(orderId);
    }
    function settleDue() {
        const rows = db.prepare('SELECT orderId FROM orders WHERE dueAt<=? ORDER BY dueAt,rowid').all(clock());
        for (const row of rows) markPaid(row.orderId);
    }
    // One timer for the nearest durable deadline. Recovery also runs before serving any requests.
    function schedule() {
        clearTimeout(timer);
        const { due } = db.prepare('SELECT MIN(dueAt) AS due FROM orders WHERE dueAt IS NOT NULL').get();
        if (due !== null) {
            timer = setTimeout(() => {
                transaction(settleDue);
                schedule();
            }, Math.min(2147483647, Math.max(1, due - clock())));
            timer.unref();
        }
    }
    transaction(settleDue);
    schedule();

    const cleanup = setInterval(lookup.purgeExpired, 60_000);
    cleanup.unref();
    return {
        lookup,
        sms,
        operations,
        inquiries,
        fulfillment,
        create(body) {
            const { analytics: ids, ...order } = body ?? {};
            const input = orderInput(order);
            const context = checkoutAnalytics(ids);
            return transaction(() => {
                settleDue();
                let row = db.prepare('SELECT * FROM orders WHERE requestId=?').get(input.requestId);
                if (row) {
                    if (!Object.keys(input).every(key => row[key] === input[key])) {
                        throw new HttpError(409, '이미 다른 내용으로 사용한 주문 요청 번호예요.');
                    }
                } else {
                    if (!input.senderName) throw new HttpError(400, '보내는 분 이름을 입력해 주세요.');
                    const orderId = randomUUID();
                    const ownerToken = randomBytes(32).toString('hex');
                    analytics.withContext(context, () => db.prepare(`INSERT INTO orders
                        (orderId,ownerToken,requestId,message,receiverName,receiverPhone,senderName,senderPhone,amount,status,createdAt,ownerExpiresAt,locator)
                        VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,lower(hex(randomblob(32))))`)
                        .run(orderId, ownerToken, input.requestId, input.message, input.receiverName,
                            input.receiverPhone, input.senderName, input.senderPhone, AMOUNT, clock(), clock() + checkoutLifetime));
                    row = byOwner(ownerToken);
                }
                if (!(row.ownerExpiresAt > clock())) throw new HttpError(409, '주문 권한이 만료됐어요. 내 엽서에서 확인해 주세요.');
                return { orderId: row.orderId, ownerToken: row.ownerToken, status: row.status, amount: row.amount };
            });
        },
        order(token, reportLifetime) {
            return transaction(() => {
                settleDue();
                const { orderId, amount, status, receiverName, senderName, lookupExpiresAt, ownerExpiresAt } = byOwner(token);
                reportLifetime?.((lookupExpiresAt ?? ownerExpiresAt) - clock());
                const keys = analytics.keys(orderId, status === 'paid');
                if (status !== 'paid') return { orderId, amount, status, ...keys, addressRegistered: false, fulfillmentStatus: null };
                const order = { orderId, amount, status, ...keys, receiverName, senderName, ...addresses.info(orderId) };
                const number = numbers.get(orderId);
                if (number) order.postcardNumber = { ...number };
                return order;
            });
        },
        giftAddress(token) {
            return transaction(() => recipientInfo(token, addresses.giftAddress(token)));
        },
        inquiryKey: analytics.inquiryKey,
        markRecipientLinkCopied(token, body) {
            fields(body, ['addressRevision']);
            return transaction(() => {
                const { orderId, status } = byOwner(token);
                if (status !== 'paid') throw new HttpError(409, '결제 완료 후 링크 복사를 기록할 수 있어요.');
                return addresses.markRecipientLinkCopied(orderId, body);
            });
        },
        saveGiftMessage(token, body) {
            return transaction(() => {
                const { orderId, status, senderName } = byOwner(token);
                if (status !== 'paid') throw new HttpError(409, '결제 완료 후 깜짝 문구를 바꿀 수 있어요.');
                return addresses.saveGiftMessage(orderId, senderName, body);
            });
        },
        saveLink(token, body) {
            fields(body, []);
            return transaction(() => {
                settleDue();
                const { orderId, status } = byOwner(token);
                if (status !== 'paid') throw new HttpError(409, '결제 완료 후 주문 링크를 보관할 수 있어요.');
                if (addresses.isRegistered(orderId)) return { registered: true };
                // Older clients still call this after receiving the link in the paid message.
                return { created: false };
            });
        },
        address(token) {
            return transaction(() => {
                settleDue();
                return recipientInfo(token, addresses.state(token));
            });
        },
        registerAddress(token, body) {
            return transaction(() => {
                settleDue();
                const { analytics: ids, ...data } = body ?? {};
                const actor = typeof token === 'object' ? 'verified_sender' :
                    db.prepare('SELECT 1 FROM address_links WHERE shareToken=?').get(token) ? 'recipient_link' : 'sender';
                return analytics.withContext({ ...addressAnalytics(ids), actor }, () => addresses.register(token, data));
            });
        },
        applyPaymentResult(token, { status, dueAt }) {
            const result = transaction(() => {
                settleDue();
                const row = byOwner(token);
                if (row.status === 'paid' || row.status === 'processing') return { status: row.status };
                if (status === 'paid') markPaid(row.orderId);
                else if (row.status !== status) {
                    db.prepare('UPDATE orders SET status=?, dueAt=?, paymentUpdatedAt=? WHERE orderId=?')
                        .run(status, dueAt, clock(), row.orderId);
                }
                return { status };
            });
            schedule();
            return result;
        },
        inbox() {
            return transaction(() => {
                settleDue();
                const result = inbox.list([...lookup.messages(), ...inquiries.messages(), ...operations.reminders(), ...sms.shipmentMessages()]);
                return sms.projectInbox(result);
            });
        },
        preview(body) {
            return transaction(() => {
                settleDue();
                return inbox.preview(body);
            });
        },
        close() {
            clearTimeout(timer);
            clearInterval(cleanup);
            db.close();
        },
    };
}

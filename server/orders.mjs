import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openLookup } from './lookup.mjs';
import { openInquiries } from './inquiries.mjs';
import { openFulfillment } from './fulfillment.mjs';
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
    const { numbers, addresses, inbox, fulfillment, lookup, inquiries } = transaction(() => {
        const numbers = openPostcardNumbers(db, clock);
        const addresses = openAddresses(db, clock);
        const fulfillment = openFulfillment(db, clock, transaction);
        const inbox = openInbox(db, smsFrom);
        const lookup = openLookup(db, clock, transaction, settleDue, smsFrom);
        const inquiries = openInquiries(db, clock, lookup.withSender, settleDue, transaction, smsFrom);
        return { numbers, addresses, inbox, fulfillment, lookup, inquiries };
    });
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

    function byOwner(token) {
        const row = db.prepare('SELECT * FROM orders WHERE ownerToken=?').get(token);
        if (!row) throw new HttpError(404, '주문을 찾을 수 없어요.');
        return row;
    }
    function markPaid(orderId) {
        const approvedAt = clock();
        db.prepare("UPDATE orders SET status='paid', dueAt=NULL, paymentUpdatedAt=? WHERE orderId=?").run(approvedAt, orderId);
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

    return {
        lookup,
        inquiries,
        fulfillment,
        create(body) {
            const input = orderInput(body);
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
                    db.prepare(`INSERT INTO orders
                        (orderId,ownerToken,requestId,message,receiverName,receiverPhone,senderName,senderPhone,amount,status,createdAt)
                        VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`)
                        .run(orderId, ownerToken, input.requestId, input.message, input.receiverName,
                            input.receiverPhone, input.senderName, input.senderPhone, AMOUNT, clock());
                    row = byOwner(ownerToken);
                }
                return { orderId: row.orderId, ownerToken: row.ownerToken, status: row.status, amount: row.amount };
            });
        },
        order(token) {
            return transaction(() => {
                settleDue();
                const { orderId, amount, status, receiverName, senderName } = byOwner(token);
                if (status !== 'paid') return { orderId, amount, status, addressRegistered: false, fulfillmentStatus: null };
                const order = { orderId, amount, status, receiverName, senderName, ...addresses.info(orderId) };
                const number = numbers.get(orderId);
                if (number) order.postcardNumber = { ...number };
                return order;
            });
        },
        giftAddress: addresses.giftAddress,
        markRecipientLinkCopied(token, body) {
            fields(body, []);
            return transaction(() => {
                const { orderId, status } = byOwner(token);
                if (status !== 'paid') throw new HttpError(409, '결제 완료 후 링크 복사를 기록할 수 있어요.');
                return addresses.markRecipientLinkCopied(orderId);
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
                return addresses.state(token);
            });
        },
        registerAddress(token, body) {
            return transaction(() => {
                settleDue();
                return addresses.register(token, body);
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
                return inbox.list([...lookup.messages(), ...inquiries.messages()]);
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
            db.close();
        },
    };
}

import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openInbox } from './inbox.mjs';
import { openAddresses } from './addresses.mjs';
import { HttpError, fields, orderInput } from './input.mjs';

const AMOUNT = 3900;
const DELAY_MS = 2000;

export function openStore(filename, clock = Date.now) {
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
        CREATE INDEX IF NOT EXISTS orders_due ON orders(dueAt) WHERE dueAt IS NOT NULL;
    `);
    const addresses = transaction(() => openAddresses(db));
    const inbox = transaction(() => openInbox(db));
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
        db.prepare("UPDATE orders SET status='paid', dueAt=NULL WHERE orderId=?").run(orderId);
        addresses.issue(orderId);
    }
    function settleDue() {
        const rows = db.prepare('SELECT orderId FROM orders WHERE dueAt<=?').all(clock());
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
                    const orderId = randomUUID();
                    const ownerToken = randomBytes(32).toString('hex');
                    db.prepare(`INSERT INTO orders
                        (orderId,ownerToken,requestId,message,receiverName,receiverPhone,senderName,senderPhone,amount,status)
                        VALUES (?,?,?,?,?,?,?,?,?,'pending')`)
                        .run(orderId, ownerToken, input.requestId, input.message, input.receiverName,
                            input.receiverPhone, input.senderName, input.senderPhone, AMOUNT);
                    row = byOwner(ownerToken);
                }
                return { orderId: row.orderId, ownerToken: row.ownerToken, status: row.status, amount: row.amount };
            });
        },
        order(token) {
            return transaction(() => {
                settleDue();
                const { orderId, amount, status } = byOwner(token);
                const address = status === 'paid' ? addresses.info(orderId) : { addressRegistered: false };
                return { orderId, amount, status, ...address };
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
        pay(token, body) {
            fields(body, ['outcome']);
            const statuses = { approve: 'paid', cancel: 'cancelled', fail: 'failed', delay: 'processing' };
            if (typeof body.outcome !== 'string' || !Object.hasOwn(statuses, body.outcome)) {
                throw new HttpError(400, '결제 결과를 확인해 주세요.');
            }
            const result = transaction(() => {
                settleDue();
                const row = byOwner(token);
                if (row.status === 'paid' || row.status === 'processing') return { status: row.status };
                const status = statuses[body.outcome];
                if (status === 'paid') markPaid(row.orderId);
                else {
                    const dueAt = status === 'processing' ? clock() + DELAY_MS : null;
                    db.prepare('UPDATE orders SET status=?, dueAt=? WHERE orderId=?').run(status, dueAt, row.orderId);
                }
                return { status };
            });
            schedule();
            return result;
        },
        inbox() {
            return transaction(() => {
                settleDue();
                return inbox.list();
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

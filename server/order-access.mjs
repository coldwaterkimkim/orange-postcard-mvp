import { HttpError } from './input.mjs';

export const checkoutLifetime = 24 * 60 * 60_000;
export const paidLifetime = 30 * 60_000;

// Null expiry marks pre-migration owner links. They may locate a paid order
// after verification, but can never authorize a read or write on their own.
export function openOrderAccess(db, clock, requireSender) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='ownerExpiresAt'").get()) {
        db.exec(`ALTER TABLE orders ADD COLUMN ownerExpiresAt INTEGER;
            ALTER TABLE orders ADD COLUMN locator TEXT;
            UPDATE orders SET locator=lower(hex(randomblob(32)));
            CREATE UNIQUE INDEX orders_locator ON orders(locator);`);
    }
    const checkout = db.prepare('SELECT * FROM orders WHERE ownerToken=? AND ownerExpiresAt>?');
    const verified = db.prepare(`SELECT * FROM orders WHERE status='paid' AND senderName=? AND senderPhone=?
        AND (locator=? OR orderId=? OR (ownerExpiresAt IS NULL AND ownerToken=?))`);
    return function byOwner(access, optional = false) {
        let row;
        if (typeof access === 'string') {
            row = checkout.get(access, clock());
        } else {
            const { senderName, senderPhone, expiresAt } = requireSender(access.session);
            const ref = access.reference;
            row = verified.get(senderName, senderPhone, ref, ref, ref);
            if (row) row.lookupExpiresAt = expiresAt;
        }
        if (!row && !optional) throw new HttpError(404, '주문을 찾을 수 없어요.');
        return row;
    };
}

import { HttpError, fields, singleLine } from './input.mjs';

export function openAddresses(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS address_links (
            orderId TEXT PRIMARY KEY REFERENCES orders(orderId), shareToken TEXT NOT NULL UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS addresses (
            orderId TEXT PRIMARY KEY REFERENCES address_links(orderId),
            postcode TEXT NOT NULL, baseAddress TEXT NOT NULL, detailAddress TEXT NOT NULL
        ) STRICT;
        -- A stage-one database may already contain paid orders.
        INSERT INTO address_links (orderId,shareToken)
            SELECT orderId,lower(hex(randomblob(32))) FROM orders
            WHERE status='paid' AND orderId NOT IN (SELECT orderId FROM address_links);
    `);
    const link = db.prepare('SELECT shareToken FROM address_links WHERE orderId=?');
    const registered = db.prepare('SELECT 1 FROM addresses WHERE orderId=?');
    const owner = db.prepare('SELECT orderId,status FROM orders WHERE ownerToken=?');
    const shared = db.prepare(`SELECT o.orderId,o.status FROM address_links l
        JOIN orders o ON o.orderId=l.orderId WHERE l.shareToken=?`);
    function isRegistered(orderId) {
        return !!registered.get(orderId);
    }
    function authorizedOrder(token) {
        const order = owner.get(token) ?? shared.get(token);
        if (!order) throw new HttpError(404, '주소 입력 링크를 찾을 수 없어요.');
        if (order.status !== 'paid') throw new HttpError(409, '결제 완료 후 주소를 등록할 수 있어요.');
        return order.orderId;
    }
    return {
        isRegistered,
        issue(orderId) {
            db.prepare('INSERT INTO address_links (orderId,shareToken) VALUES (?,lower(hex(randomblob(32))))').run(orderId);
        },
        info(orderId) {
            return { shareToken: link.get(orderId).shareToken, addressRegistered: isRegistered(orderId) };
        },
        state(token) {
            return { registered: isRegistered(authorizedOrder(token)) };
        },
        register(token, body) {
            const orderId = authorizedOrder(token);
            fields(body, ['postcode', 'baseAddress', 'detailAddress']);
            const postcode = singleLine(body.postcode, 5);
            const baseAddress = singleLine(body.baseAddress, 200);
            const detailAddress = singleLine(body.detailAddress, 160, false);
            if (!/^\d{5}$/.test(postcode)) throw new HttpError(400, '우편번호 5자리를 확인해 주세요.');
            // Both links can submit concurrently. Once saved, even a retry with different data reveals only registration.
            db.prepare(`INSERT INTO addresses (orderId,postcode,baseAddress,detailAddress)
                VALUES (?,?,?,?) ON CONFLICT(orderId) DO NOTHING`).run(orderId, postcode, baseAddress, detailAddress);
            return { registered: true };
        },
    };
}

import { addressFlags, checkRevision, openAddressControl } from './address-control.mjs';
import { recipientMessage } from '../mock/recipient-links.mjs';
import { openShipments, shipmentInfo } from './shipments.mjs';
import { fulfillmentStatus } from './fulfillment.mjs';
import { HttpError, fields, giftMessageInput, singleLine } from './input.mjs';

function customMessage({ title, description }) {
    return title === null ? {} : { giftMessage: { title, description } };
}

export function openAddresses(db, clock, byOwner) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS address_links (
            orderId TEXT PRIMARY KEY REFERENCES orders(orderId), shareToken TEXT NOT NULL UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS addresses (
            orderId TEXT PRIMARY KEY REFERENCES address_links(orderId),
            postcode TEXT NOT NULL, baseAddress TEXT NOT NULL, detailAddress TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS gift_messages (
            orderId TEXT PRIMARY KEY REFERENCES address_links(orderId),
            title TEXT NOT NULL, description TEXT NOT NULL
        ) STRICT;
        -- A stage-one database may already contain paid orders.
        INSERT INTO address_links (orderId,shareToken)
            SELECT orderId,lower(hex(randomblob(32))) FROM orders
            WHERE status='paid' AND orderId NOT IN (SELECT orderId FROM address_links);
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('address_links') WHERE name='recipientLinkCopied'").get()) {
        db.exec('ALTER TABLE address_links ADD COLUMN recipientLinkCopied INTEGER NOT NULL DEFAULT 0 CHECK(recipientLinkCopied IN (0,1))');
    }
    // Imported addresses are ready for production; their original registration time can be unknown.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('addresses') WHERE name='readyAt'").get()) {
        db.exec(`ALTER TABLE addresses ADD COLUMN readyAt INTEGER;
            ALTER TABLE addresses ADD COLUMN producedAt INTEGER;
            ALTER TABLE addresses ADD COLUMN shippedAt INTEGER CHECK(shippedAt IS NULL OR producedAt IS NOT NULL)`);
    }
    openAddressControl(db);
    openShipments(db);
    const link = db.prepare(`SELECT l.addressRevision,l.heldAt,l.shareToken,l.recipientLinkCopied,g.title,g.description,
        a.orderId IS NOT NULL AS registered,a.producedAt,a.shippedAt,s.trackingNumber,s.deliveredAt,s.lastTrackedAt
        FROM address_links l LEFT JOIN addresses a ON a.orderId=l.orderId LEFT JOIN shipments s ON s.id=a.shipmentId
        LEFT JOIN gift_messages g ON g.orderId=l.orderId WHERE l.orderId=?`);
    const markCopied = db.prepare('UPDATE address_links SET recipientLinkCopied=1 WHERE orderId=? AND recipientLinkCopied=0');
    const giftState = db.prepare(`SELECT a.orderId IS NOT NULL AS registered,o.senderName,g.title,g.description
        FROM address_links l JOIN orders o ON o.orderId=l.orderId AND o.status='paid'
        LEFT JOIN addresses a ON a.orderId=l.orderId
        LEFT JOIN gift_messages g ON g.orderId=l.orderId AND a.orderId IS NULL WHERE l.shareToken=? AND l.heldAt IS NULL`);
    const saveMessage = db.prepare(`INSERT INTO gift_messages(orderId,title,description) VALUES (?,?,?)
        ON CONFLICT(orderId) DO UPDATE SET title=excluded.title,description=excluded.description
        WHERE title<>excluded.title OR description<>excluded.description`);
    const clearMessage = db.prepare('DELETE FROM gift_messages WHERE orderId=?');
    const registered = db.prepare('SELECT 1 FROM addresses WHERE orderId=?');
    const shared = db.prepare(`SELECT o.orderId,o.status,o.senderName FROM address_links l
        JOIN orders o ON o.orderId=l.orderId WHERE l.shareToken=?`);
    function isRegistered(orderId) {
        return !!registered.get(orderId);
    }
    function authorizedOrder(token) {
        const direct = byOwner(token, true);
        const order = direct ?? (typeof token === 'string' ? shared.get(token) : null);
        if (!order) throw new HttpError(404, '주소 입력 링크를 찾을 수 없어요.');
        if (order.status !== 'paid') throw new HttpError(409, '결제 완료 후 주소를 등록할 수 있어요.');
        const control = link.get(order.orderId);
        if (control?.heldAt !== null) throw new HttpError(409, '주소 처리가 보류됐어요.');
        return { ...order, direct: !!direct, addressRevision: control.addressRevision };
    }
    return {
        isRegistered,
        issue(orderId) {
            db.prepare('INSERT INTO address_links (orderId,shareToken) VALUES (?,lower(hex(randomblob(32))))').run(orderId);
        },
        info(orderId) {
            const row = link.get(orderId);
            const info = { ...addressFlags(row), ...(row.heldAt === null && { shareToken: row.shareToken }), addressRegistered: !!row.registered,
                fulfillmentStatus: fulfillmentStatus('paid', row.registered, row.producedAt, row.shippedAt, row.deliveredAt),
                ...shipmentInfo(row), ...customMessage(row) };
            if (row.recipientLinkCopied) info.recipientLinkCopied = true;
            return info;
        },
        markRecipientLinkCopied(orderId, body) {
            const current = link.get(orderId);
            checkRevision(body, current.addressRevision);
            if (current.heldAt !== null) throw new HttpError(409, '주소 처리가 보류됐어요.');
            markCopied.run(orderId);
            return { recipientLinkCopied: true };
        },
        giftAddress(token) {
            const row = giftState.get(token);
            if (!row) throw new HttpError(404, '주소 입력 링크를 찾을 수 없어요.');
            return row.registered ? { registered: true } : { registered: false, senderName: row.senderName, ...customMessage(row) };
        },
        saveGiftMessage(orderId, senderName, body) {
            const current = link.get(orderId);
            if (current.heldAt !== null) throw new HttpError(409, '주소 처리가 보류됐어요.');
            if (isRegistered(orderId)) throw new HttpError(409, '주소 등록 후에는 깜짝 문구를 바꿀 수 없어요.');
            const giftMessage = giftMessageInput(body);
            const defaults = recipientMessage('gift-address', senderName);
            const legacyDefault = giftMessage.title === '보내고 싶은 선물이 있어요.' &&
                giftMessage.description === '깜짝 선물을 받을 주소를 입력해 주세요.';
            if (legacyDefault || (giftMessage.title === defaults.title && giftMessage.description === defaults.description)) {
                clearMessage.run(orderId);
            } else {
                saveMessage.run(orderId, giftMessage.title, giftMessage.description);
            }
            return { giftMessage };
        },
        state(token) {
            const { orderId, senderName } = authorizedOrder(token);
            return isRegistered(orderId) ? { registered: true } : { registered: false, senderName };
        },
        register(token, body) {
            const { orderId, direct, addressRevision } = authorizedOrder(token);
            fields(body, ['postcode', 'baseAddress', 'detailAddress', 'addressRevision', 'submissionId']);
            if (direct || Object.hasOwn(body, 'addressRevision')) checkRevision(body, addressRevision);
            if (Object.hasOwn(body, 'submissionId') && (typeof body.submissionId !== 'string' ||
                !/^[a-zA-Z0-9_-]{16,128}$/.test(body.submissionId))) throw new HttpError(400, '요청 번호를 확인해 주세요.');
            const postcode = singleLine(body.postcode, 5);
            const baseAddress = singleLine(body.baseAddress, 200);
            const detailAddress = singleLine(body.detailAddress, 160, false);
            if (!/^\d{5}$/.test(postcode)) throw new HttpError(400, '우편번호 5자리를 확인해 주세요.');
            // A lost response can be retried. A competing request never learns the winning address.
            const existing = db.prepare('SELECT * FROM addresses WHERE orderId=?').get(orderId);
            if (existing) {
                if (existing.submissionId !== (body.submissionId ?? null) || existing.postcode !== postcode ||
                    existing.baseAddress !== baseAddress || existing.detailAddress !== detailAddress) {
                    throw new HttpError(409, '이미 다른 요청으로 등록된 주소예요.');
                }
            } else {
                db.prepare(`INSERT INTO addresses (orderId,postcode,baseAddress,detailAddress,readyAt,submissionId)
                    VALUES (?,?,?,?,?,?)`).run(orderId, postcode, baseAddress, detailAddress, clock(), body.submissionId ?? null);
            }
            return { registered: true };
        },
    };
}

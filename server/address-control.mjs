import { fields, HttpError } from './input.mjs';

export function openAddressControl(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('address_links') WHERE name='addressRevision'").get()) {
        db.exec(`ALTER TABLE address_links ADD COLUMN addressRevision INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE address_links ADD COLUMN heldAt INTEGER;
            ALTER TABLE address_links ADD COLUMN rework TEXT CHECK(rework IN ('standard','envelope','remake'));`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('addresses') WHERE name='submissionId'").get()) {
        db.exec('ALTER TABLE addresses ADD COLUMN submissionId TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS address_events (
        orderId TEXT NOT NULL REFERENCES orders(orderId), revision INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('hold','resume','reissue')), at INTEGER NOT NULL, mode TEXT,
        previousReadyAt INTEGER, previousProducedAt INTEGER,
        previousPostcode TEXT, previousBase TEXT, previousDetail TEXT,
        PRIMARY KEY(orderId,revision)
    ) STRICT`);
}

export function checkRevision(body, current) {
    if ((Object.hasOwn(body, 'addressRevision') ? body.addressRevision : 0) !== current) {
        throw new HttpError(409, '주소 처리 상태가 변경됐어요. 다시 확인해 주세요.');
    }
}

export function addressFlags(row, admin = false) {
    if (!row?.addressRevision) return {};
    return { addressRevision: row.addressRevision, ...(row.heldAt !== null && { onHold: true }),
        ...(admin && row.rework && { rework: row.rework }) };
}

export function changeAddressControl(db, order, action, body, now) {
    fields(body, action === 'reissue' ? ['addressRevision', 'mode'] : ['addressRevision']);
    const { orderId, status, onHold, producedAt, shippedAt, rework } = order;
    const revision = (order.addressRevision ?? 0) + 1;
    checkRevision(body, revision - 1);
    if (status !== 'paid' || shippedAt || !!onHold === (action === 'hold')) {
        throw new HttpError(409, '현재 상태에서 처리할 수 없어요.');
    }
    const replace = action === 'reissue';
    if (replace) {
        const made = producedAt || rework === 'envelope' || rework === 'remake';
        if (!(made ? ['envelope','remake'] : ['standard']).includes(body.mode)) {
            throw new HttpError(400, '봉투 교체 또는 재제작 여부를 확인해 주세요.');
        }
    }
    // Move the superseded registration to private history in the same transaction.
    // Never copy the old share credential, and project metadata only in admin detail.
    db.prepare(`INSERT INTO address_events(orderId,revision,kind,at,mode,previousReadyAt,previousProducedAt,
            previousPostcode,previousBase,previousDetail)
        SELECT l.orderId,?,?,?,?,a.readyAt,a.producedAt,a.postcode,a.baseAddress,a.detailAddress
        FROM address_links l LEFT JOIN addresses a ON a.orderId=l.orderId AND ?=1 WHERE l.orderId=?`)
        .run(revision, action, now, body.mode ?? null, Number(replace), orderId);
    if (replace) {
        db.prepare('DELETE FROM addresses WHERE orderId=?').run(orderId);
        db.prepare(`UPDATE address_links SET shareToken=lower(hex(randomblob(32))),
            recipientLinkCopied=0,rework=? WHERE orderId=?`).run(body.mode, orderId);
    }
    db.prepare('UPDATE address_links SET addressRevision=?,heldAt=? WHERE orderId=?')
        .run(revision, action === 'hold' ? now : null, orderId);
}

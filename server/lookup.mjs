import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { fields, HttpError, lookupInput } from './input.mjs';
import { shipmentInfo } from './shipments.mjs';
import { fulfillmentStatus } from './fulfillment.mjs';
import { verificationNotice } from './sms-copy.mjs';

const MINUTE = 60_000;
const CODE_TTL = 3 * MINUTE;
const HOUR = 60 * MINUTE;
export const SESSION_SECONDS = 30 * 60;
const sessionHash = token => createHash('sha256').update(token).digest('hex');
const limitError = () => new HttpError(429, '요청이 많아요. 잠시 뒤 다시 시도해 주세요.');

export function openLookup(db, clock, transaction, settleDue, smsFrom, recordResult) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS lookup_challenges (
            id TEXT PRIMARY KEY, senderName TEXT NOT NULL, senderPhone TEXT NOT NULL,
            peer TEXT NOT NULL, issuedAt INTEGER NOT NULL, remaining INTEGER NOT NULL,
            code TEXT NOT NULL, fromPhone TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS lookup_phone_time ON lookup_challenges(senderPhone,issuedAt);
        CREATE INDEX IF NOT EXISTS lookup_peer_time ON lookup_challenges(peer,issuedAt);
        CREATE INDEX IF NOT EXISTS lookup_code_time ON lookup_challenges(issuedAt);
        CREATE TABLE IF NOT EXISTS lookup_verify_limits (
            peer TEXT PRIMARY KEY, since INTEGER NOT NULL, attempts INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS lookup_sessions (
            digest TEXT PRIMARY KEY, senderName TEXT NOT NULL, senderPhone TEXT NOT NULL, expiresAt INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS lookup_session_expiry ON lookup_sessions(expiresAt);
        CREATE INDEX IF NOT EXISTS orders_paid_sender ON orders(senderPhone,senderName) WHERE status='paid';
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('lookup_challenges') WHERE name='purpose'").get()) {
        db.exec("ALTER TABLE lookup_challenges ADD COLUMN purpose TEXT NOT NULL DEFAULT 'lookup'");
    }
    const phoneRate = db.prepare('SELECT COUNT(*) AS count,MAX(issuedAt) AS latest FROM lookup_challenges WHERE senderPhone=? AND issuedAt>?');
    const peerRate = db.prepare('SELECT COUNT(*) AS count FROM lookup_challenges WHERE peer=? AND issuedAt>?');
    const challenge = db.prepare('SELECT * FROM lookup_challenges WHERE id=? AND issuedAt>? AND remaining>0');
    const removeSession = db.prepare('DELETE FROM lookup_sessions WHERE digest=?');
    const identity = db.prepare('SELECT senderName,senderPhone,expiresAt FROM lookup_sessions WHERE digest=? AND expiresAt>?');
    const paidOrders = db.prepare(`
        SELECT o.receiverName,o.orderId,p.day,p.sequence,a.orderId IS NOT NULL AS addressRegistered,
            a.producedAt,a.shippedAt,l.heldAt,s.trackingNumber,s.deliveredAt,s.lastTrackedAt
        FROM orders o LEFT JOIN order_approvals approval ON approval.orderId=o.orderId
        LEFT JOIN postcard_numbers p ON p.orderId=o.orderId LEFT JOIN addresses a ON a.orderId=o.orderId
        LEFT JOIN address_links l ON l.orderId=o.orderId LEFT JOIN shipments s ON s.id=a.shipmentId
        WHERE o.status='paid' AND o.senderPhone=? AND o.senderName=?
        -- Trusted history has a KST day and payment sequence. Unknown legacy rows come last.
        ORDER BY coalesce(p.day,date(approval.approvedAt/1000.0,'unixepoch','+9 hours')) DESC,
            approval.approvedAt DESC, approval.id DESC, p.sequence DESC, o.rowid DESC
    `);
    const localCodes = db.prepare(`
        SELECT 'lookup-' || rowid AS id, senderPhone AS phone, fromPhone, code, issuedAt
        FROM lookup_challenges WHERE issuedAt>? ORDER BY issuedAt DESC,rowid DESC
    `);

    function logout(token) {
        if (token) removeSession.run(sessionHash(token));
    }
    function requireSender(token) {
        const sender = token && identity.get(sessionHash(token), clock());
        if (!sender) throw new HttpError(401, '휴대전화 인증이 필요해요.');
        return sender;
    }
    function withSender(token, action) {
        return transaction(() => action(requireSender(token)));
    }
    function purgeExpired() {
        const now = clock();
        // Keep only the rate-limit evidence until the hour rolls over.
        db.prepare('DELETE FROM lookup_challenges WHERE issuedAt<=?').run(now - HOUR);
        db.prepare("UPDATE lookup_challenges SET remaining=0,code='',senderName='' WHERE issuedAt<=? AND code<>''").run(now - CODE_TTL);
        db.prepare('DELETE FROM lookup_sessions WHERE expiresAt<=?').run(now);
        db.prepare('DELETE FROM lookup_verify_limits WHERE since<=?').run(now - 10 * MINUTE);
    }
    purgeExpired();
    return {
        purgeExpired: () => transaction(purgeExpired),
        requireSender,
        withSender,
        start(body, peer) {
            const { senderName, senderPhone, purpose } = lookupInput(body);
            return transaction(() => {
                const now = clock();
                const rate = phoneRate.get(senderPhone, now - HOUR);
                if ((rate.latest !== null && rate.latest > now - MINUTE) || rate.count >= 5 ||
                    peerRate.get(peer, now - HOUR).count >= 30) throw limitError();
                db.prepare('DELETE FROM lookup_challenges WHERE issuedAt<=?').run(now - HOUR);
                db.prepare('DELETE FROM lookup_sessions WHERE expiresAt<=?').run(now);
                db.prepare('UPDATE lookup_challenges SET remaining=0 WHERE senderPhone=? AND remaining>0').run(senderPhone);
                const id = randomBytes(24).toString('hex');
                const code = String(randomInt(1_000_000)).padStart(6, '0');
                // The challenge doubles as the local mock SMS. No order lookup occurs before verification.
                db.prepare(`INSERT INTO lookup_challenges(id,senderName,senderPhone,peer,issuedAt,remaining,code,fromPhone,purpose)
                    VALUES (?,?,?,?,?,5,?,?,?)`).run(id, senderName, senderPhone, peer, now, code, smsFrom, purpose);
                return { challengeId: id };
            });
        },
        verify(body, peer, oldSession) {
            fields(body, ['challengeId', 'code']);
            const { challengeId, code } = body;
            if (typeof challengeId !== 'string' || !/^[0-9a-f]{48}$/.test(challengeId) ||
                typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new HttpError(400, '인증번호를 확인해 주세요.');
            const session = transaction(() => {
                const now = clock();
                db.prepare('DELETE FROM lookup_verify_limits WHERE since<=?').run(now - 10 * MINUTE);
                const budget = db.prepare(`INSERT INTO lookup_verify_limits(peer,since,attempts) VALUES (?,?,1)
                    ON CONFLICT(peer) DO UPDATE SET attempts=attempts+1 WHERE attempts<30`).run(peer, now);
                if (!budget.changes) throw limitError();
                const row = challenge.get(challengeId, now - CODE_TTL);
                if (!row || !timingSafeEqual(Buffer.from(code), Buffer.from(row.code))) {
                    const purpose = row?.purpose ?? db.prepare('SELECT purpose FROM lookup_challenges WHERE id=?').get(challengeId)?.purpose;
                    recordResult('verification_failed', { purpose: purpose ?? 'unknown', reason_code: 'invalid_or_expired' });
                    if (row) db.prepare('UPDATE lookup_challenges SET remaining=remaining-1 WHERE id=?').run(challengeId);
                    return;
                }
                db.prepare('UPDATE lookup_challenges SET remaining=0 WHERE id=?').run(challengeId);
                logout(oldSession);
                const token = randomBytes(32).toString('hex');
                db.prepare('INSERT INTO lookup_sessions(digest,senderName,senderPhone,expiresAt) VALUES (?,?,?,?)')
                    .run(sessionHash(token), row.senderName, row.senderPhone, now + SESSION_SECONDS * 1000);
                recordResult('verification_succeeded', { purpose: row.purpose, duration: Math.max(0, Math.floor((now - row.issuedAt) / 1000)) });
                return token;
            });
            // Reject outside the transaction so failed attempts count, including after a restart.
            if (!session) throw new HttpError(401, '인증번호가 다르거나 만료됐어요.');
            return session;
        },
        orders(token, reportLifetime) {
            return withSender(token, sender => {
                settleDue();
                const orders = paidOrders.all(sender.senderPhone, sender.senderName)
                    .map(({ day, sequence, addressRegistered, producedAt, shippedAt, heldAt, trackingNumber, deliveredAt, lastTrackedAt, ...order }) => ({
                        ...order, ...(heldAt !== null && { onHold: true }), ...(day && { postcardNumber: { day, sequence } }), addressRegistered: !!addressRegistered,
                        fulfillmentStatus: fulfillmentStatus('paid', addressRegistered, producedAt, shippedAt, deliveredAt),
                        ...shipmentInfo({ trackingNumber, deliveredAt, lastTrackedAt }),
                    }));
                reportLifetime?.(sender.expiresAt - clock());
                return { orders };
            });
        },
        logout,
        messages() {
            return localCodes.all(clock() - CODE_TTL).map(({ issuedAt, code, ...sms }) => ({
                ...sms, type: 'lookup-code', createdAt: new Date(issuedAt).toISOString(),
                text: verificationNotice(code),
            }));
        },
    };
}

import { fields, HttpError } from './input.mjs';

const kinds = ['all', 'paid', 'address', 'shipped', 'otp', 'reply', 'reminder24', 'reminder72'];

export function smsCommand(body) {
    const invalid = () => { throw new HttpError(400, '문자 처리 요청을 확인해 주세요.'); };
    if (['pause', 'resume'].includes(body?.action)) {
        fields(body, ['action', 'kind']);
        if (!kinds.includes(body.kind)) invalid();
    } else {
        fields(body, ['action', 'id', 'attempts', 'messageId']);
        if (!['retry', 'check'].includes(body.action) || typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id)
            || !Number.isSafeInteger(body.attempts) || body.attempts < 0 ||
            (body.messageId !== undefined && (body.action !== 'check' || typeof body.messageId !== 'string'
                || !/^M[A-Za-z0-9_-]{8,95}$/.test(body.messageId)))) invalid();
    }
    return body;
}

// Local simulations never call an SMS transport. A row is a durable event in the
// development inbox. Its simulated processing state is kept separately from the reply.
export function openSmsControl(db, transaction) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS local_sms_pauses(kind TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS local_sms_events(
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, createdAt INTEGER NOT NULL,
            state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, UNIQUE(kind,ref)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS local_reply_event AFTER INSERT ON inquiry_answer_messages
        BEGIN
            INSERT INTO local_sms_events(id,kind,ref,createdAt,state)
            VALUES(lower(hex(randomblob(32))),'reply',NEW.inquiryId,NEW.createdAt,
                CASE WHEN EXISTS(SELECT 1 FROM local_sms_pauses WHERE kind IN ('all','reply')) THEN 'held' ELSE 'simulated' END)
            ON CONFLICT(kind,ref) DO NOTHING;
        END;
    `);
    const pauses = db.prepare('SELECT kind FROM local_sms_pauses ORDER BY kind');
    const find = db.prepare("SELECT * FROM local_sms_events WHERE kind='reply' AND ref=?");
    function decorate(item) {
        if (item.notificationStatus !== 'sent') return item;
        const event = find.get(item.id);
        if (!event || event.state === 'simulated') return item;
        return { ...item, deliveryStatus: event.state, smsId: event.id, smsAttempts: event.attempts };
    }
    function command(input) {
        const { action, kind, id, attempts } = smsCommand(input);
        return transaction(() => {
            if (action === 'pause') db.prepare('INSERT OR IGNORE INTO local_sms_pauses VALUES(?)').run(kind);
            else if (action === 'resume') {
                db.prepare('DELETE FROM local_sms_pauses WHERE kind=?').run(kind);
                db.exec(`UPDATE local_sms_events SET state='simulated' WHERE state='held'
                    AND NOT EXISTS (SELECT 1 FROM local_sms_pauses p WHERE p.kind IN ('all',local_sms_events.kind))`);
            } else if (action !== 'retry' || !db.prepare(`
                    UPDATE local_sms_events SET state=CASE WHEN EXISTS
                        (SELECT 1 FROM local_sms_pauses p WHERE p.kind IN ('all',local_sms_events.kind))
                        THEN 'held' ELSE 'simulated' END, attempts=attempts+1,reason=NULL
                    WHERE id=? AND state='failed' AND attempts=? AND kind='reply'
                    AND EXISTS(SELECT 1 FROM inquiries WHERE inquiries.id=local_sms_events.ref AND replySmsEnabled=1)
                `).run(id, attempts).changes) {
                throw new HttpError(409, '문자 상태를 다시 확인해 주세요.');
            }
            return { ok: true };
        });
    }
    return {
        command, decorate, paused: () => pauses.all().map(row => row.kind),
        visible: item => item.type !== 'inquiry-answer' || (find.get(item.inquiryId)?.state ?? 'simulated') === 'simulated',
    };
}

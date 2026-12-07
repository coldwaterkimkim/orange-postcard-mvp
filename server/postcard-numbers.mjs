// Called under the store's write lock, before openInbox can fill missing legacy messages.
export function openPostcardNumbers(db, clock) {
    const exists = db.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?');
    if (!exists.get('table', 'postcard_numbers')) {
        db.exec(`
            CREATE TABLE postcard_numbers (
                orderId TEXT PRIMARY KEY REFERENCES orders(orderId),
                day TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
                UNIQUE(day,sequence)
            ) STRICT;
            CREATE TABLE postcard_number_cutoff (day TEXT PRIMARY KEY) STRICT;
        `);
        if (db.prepare("SELECT 1 FROM orders WHERE status='paid' LIMIT 1").get()) {
            const openedAt = new Date(clock()).toISOString();
            let uncertainThrough = openedAt;
            if (exists.get('table', 'inbox_messages') && exists.get('trigger', 'inbox_on_paid')) {
                uncertainThrough = restorePaidHistory(db, openedAt) ?? openedAt;
            }
            db.prepare("INSERT INTO postcard_number_cutoff(day) VALUES (date(?, '+9 hours'))").run(uncertainThrough);
        }
    }

    const lookup = db.prepare('SELECT day,sequence FROM postcard_numbers WHERE orderId=?');
    const allocate = db.prepare(`
        WITH approval(day) AS (VALUES(date(?, '+9 hours')))
        INSERT INTO postcard_numbers(orderId,day,sequence)
        SELECT ?, day, 1 + (SELECT coalesce(max(sequence),0) FROM postcard_numbers WHERE day=approval.day)
        FROM approval WHERE NOT EXISTS (SELECT 1 FROM postcard_number_cutoff WHERE day >= approval.day)
    `);
    return {
        issue(orderId, approvedAt) { allocate.run(new Date(approvedAt).toISOString(), orderId); },
        get(orderId) { return lookup.get(orderId); },
    };
}

function restorePaidHistory(db, openedAt) {
    // Missing or inconsistent paid events leave the shop-wide count uncertain.
    const gap = db.prepare(`SELECT 1 FROM orders o WHERE o.status='paid' AND NOT EXISTS
        (SELECT 1 FROM inbox_messages m WHERE m.orderId=o.orderId AND m.type='paid') LIMIT 1`).get();
    if (gap) return;
    const invalid = db.prepare(`
        WITH events AS (
            SELECT o.status, m.createdAt, lag(m.createdAt) OVER (ORDER BY m.id) AS previous
            FROM inbox_messages m LEFT JOIN orders o ON o.orderId=m.orderId WHERE m.type='paid'
        )
        SELECT 1 FROM events WHERE status IS NOT 'paid'
            OR strftime('%Y-%m-%dT%H:%M:%fZ',createdAt) IS NOT createdAt
            OR createdAt < previous OR createdAt > ? LIMIT 1
    `).get(openedAt);
    if (invalid) return;

    // The original inbox installed its trigger and backfilled all prior paid orders in
    // one transaction. That single INSERT ... SELECT gave the backlog one timestamp.
    // Only subsequent KST days can distinguish and count every live approval.
    const first = db.prepare("SELECT createdAt FROM inbox_messages WHERE type='paid' ORDER BY id LIMIT 1").get();
    db.prepare(`
        WITH events AS (
            SELECT orderId, id, createdAt, date(createdAt, '+9 hours') AS day
            FROM inbox_messages WHERE type='paid'
        )
        INSERT INTO postcard_numbers(orderId,day,sequence)
        SELECT orderId, day, row_number() OVER (PARTITION BY day ORDER BY createdAt,id)
        FROM events WHERE day > date(?, '+9 hours')
    `).run(first.createdAt);
    return first.createdAt;
}

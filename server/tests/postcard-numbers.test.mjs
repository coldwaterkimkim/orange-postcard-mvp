import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { openStore } from '../orders.mjs';
import { draft } from './helpers.mjs';

function shop(t, iso = '2026-12-07T03:00:00Z') {
    const root = mkdtempSync(join(process.cwd(), '.server-test-'));
    const filename = join(root, 'orders.sqlite');
    let now = Date.parse(iso);
    let store = openStore(filename, () => now);
    t.after(() => {
        try { store?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    });
    return {
        filename,
        get store() { return store; },
        setTime(iso) { now = Date.parse(iso); },
        close() { store.close(); store = undefined; },
        open() { store = openStore(filename, () => now); },
        create() { return store.create(draft()); },
        pay(order) { return store.applyPaymentResult(order.ownerToken, { status: 'paid' }); },
        number(order) { return store.order(order.ownerToken).postcardNumber; },
    };
}

function withDatabase(filename, fn) {
    const db = new DatabaseSync(filename);
    try { return fn(db); } finally { db.close(); }
}

test('numbers follow the first paid transition and start over at midnight in Korea', t => {
    const app = shop(t, '2026-12-31T14:59:59.999Z');
    const earlyDraft = app.create();
    const laterDraft = app.create();
    assert.equal(app.number(earlyDraft), undefined);
    for (const status of ['failed', 'cancelled']) {
        app.store.applyPaymentResult(earlyDraft.ownerToken, { status, dueAt: null });
        assert.equal(app.number(earlyDraft), undefined);
    }
    app.pay(laterDraft);
    app.pay(laterDraft);
    app.pay(earlyDraft);
    assert.deepEqual(app.number(laterDraft), { day: '2026-12-31', sequence: 1 });
    assert.deepEqual(app.number(earlyDraft), { day: '2026-12-31', sequence: 2 });

    app.setTime('2026-12-31T15:00:00.000Z');
    app.pay(laterDraft);
    const next = app.create();
    app.pay(next);
    app.close();
    app.open();
    assert.deepEqual(app.number(next), { day: '2027-01-01', sequence: 1 });
    assert.deepEqual(app.number(laterDraft), { day: '2026-12-31', sequence: 1 });
});

test('overdue payments settle on the recovery day in deadline order', t => {
    const app = shop(t, '2026-12-06T14:50:00Z');
    const later = app.create();
    const earlier = app.create();
    for (const [order, iso] of [[later, '2026-12-06T14:59:00Z'], [earlier, '2026-12-06T14:55:00Z']]) {
        app.store.applyPaymentResult(order.ownerToken, { status: 'processing', dueAt: Date.parse(iso) });
        assert.equal(app.number(order), undefined);
    }
    app.close();
    app.setTime('2026-12-06T15:00:00Z');
    app.open();
    assert.deepEqual(app.number(earlier), { day: '2026-12-07', sequence: 1 });
    assert.deepEqual(app.number(later), { day: '2026-12-07', sequence: 2 });
    app.pay(earlier);
    const immediate = app.create();
    app.pay(immediate);
    assert.deepEqual(app.number(immediate), { day: '2026-12-07', sequence: 3 });
});

test('competing SQLite connections assign one contiguous sequence including duplicate approvals', async t => {
    const app = shop(t);
    const orders = Array.from({ length: 12 }, () => app.create());
    const tokens = orders.map(order => order.ownerToken);
    app.close();
    withDatabase(app.filename, db => db.exec('DROP TABLE postcard_numbers; DROP TABLE postcard_number_cutoff'));
    const workers = [tokens, [...tokens].reverse()].map(queue => new Worker(
        new URL('./fixtures/approve-orders.mjs', import.meta.url),
        { workerData: { filename: app.filename, now: Date.parse('2026-12-07T03:00:00Z'), tokens: queue } }
    ));
    try {
        await Promise.all(workers.map(worker => once(worker, 'message')));
        const done = Promise.all(workers.map(worker => once(worker, 'exit')));
        for (const worker of workers) worker.postMessage('approve');
        assert.deepEqual(await done, [[0], [0]]);
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
    app.open();
    const numbers = orders.map(order => app.number(order));
    assert.ok(numbers.every(number => number.day === '2026-12-07'));
    assert.deepEqual(numbers.map(number => number.sequence).sort((a, b) => a - b),
        orders.map((_, i) => i + 1));
});

test('a failed number write rolls back payment, inbox event and allocation', t => {
    const app = shop(t);
    const order = app.create();
    withDatabase(app.filename, db => db.exec(`CREATE TRIGGER stop_number BEFORE INSERT ON postcard_numbers
        BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`));
    assert.throws(() => app.pay(order), /fixture failure/);
    assert.equal(app.store.order(order.ownerToken).status, 'pending');
    assert.equal(app.number(order), undefined);
    assert.deepEqual(app.store.inbox().messages, []);
    withDatabase(app.filename, db => db.exec('DROP TRIGGER stop_number'));
    app.pay(order);
    assert.deepEqual(app.number(order), { day: '2026-12-07', sequence: 1 });
});

test('one-time upgrade restores later KST days, breaks ties by event id and continues the day', t => {
    const app = shop(t);
    const old = Array.from({ length: 6 }, () => app.create()).reverse();
    for (const order of old) app.pay(order);
    app.close();
    // Reproduce the pre-number schema and the timestamps its inbox stored, in event-id order.
    withDatabase(app.filename, db => {
        db.exec('DROP TABLE postcard_numbers; DROP TABLE postcard_number_cutoff');
        const stamp = db.prepare("UPDATE inbox_messages SET createdAt=? WHERE orderId=? AND type='paid'");
        [
            '2026-12-03T14:59:59.999Z', '2026-12-03T14:59:59.999Z', // old paid backfill
            '2026-12-03T15:00:00.000Z', // next KST day even though UTC date is unchanged
            '2026-12-06T15:00:00.000Z', '2026-12-07T02:00:00.000Z', '2026-12-07T02:00:00.000Z',
        ].forEach((iso, i) => stamp.run(iso, old[i].orderId));
    });
    app.open();
    assert.deepEqual(old.map(order => app.number(order)), [
        undefined, undefined, { day: '2026-12-04', sequence: 1 },
        { day: '2026-12-07', sequence: 1 }, { day: '2026-12-07', sequence: 2 },
        { day: '2026-12-07', sequence: 3 },
    ]);
    const legacy = app.store.order(old[0].ownerToken);
    assert.equal(legacy.status, 'paid');
    assert.ok(legacy.shareToken);
    assert.ok(!Object.hasOwn(legacy, 'postcardNumber'));
    app.pay(old[0]);
    assert.equal(app.number(old[0]), undefined);
    const next = app.create();
    app.pay(next);
    assert.deepEqual(app.number(next), { day: '2026-12-07', sequence: 4 });
    app.close();
    withDatabase(app.filename, db => {
        // Even new, chronologically plausible evidence must not renumber an established day.
        const stamp = db.prepare("UPDATE inbox_messages SET createdAt=? WHERE orderId=? AND type='paid'");
        stamp.run('2026-12-03T15:00:00.000Z', old[1].orderId);
        stamp.run('2026-12-07T03:00:00.000Z', next.orderId);
    });
    app.open();
    assert.equal(app.number(old[1]), undefined);
    assert.deepEqual(app.number(old[2]), { day: '2026-12-04', sequence: 1 });
    assert.deepEqual(app.number(next), { day: '2026-12-07', sequence: 4 });
});

test('messages recovered while opening an older database cannot supply an approval date', t => {
    const app = shop(t);
    const old = [app.create(), app.create()];
    for (const order of old) app.pay(order);
    app.close();
    // Bracket the real SQLite 'now' used by openInbox so target dates stay deterministic.
    const today = Date.now();
    const weekAgo = new Date(today - 7 * 86400000).toISOString();
    app.setTime(new Date(today + 86400000).toISOString());
    withDatabase(app.filename, db => {
        db.exec('DROP TABLE postcard_numbers; DROP TABLE postcard_number_cutoff');
        db.prepare('UPDATE inbox_messages SET createdAt=? WHERE orderId=?').run(weekAgo, old[0].orderId);
        db.prepare('DELETE FROM inbox_messages WHERE orderId=?').run(old[1].orderId);
    });
    app.open();
    assert.equal(app.store.inbox().messages.length, 2);
    withDatabase(app.filename, db => assert.equal(db.prepare('SELECT count(*) AS n FROM postcard_numbers').get().n, 0));
    for (const order of old) assert.throws(() => app.number(order), error => error.status === 404);
    app.close();
    app.open();
    withDatabase(app.filename, db => assert.equal(db.prepare('SELECT count(*) AS n FROM postcard_numbers').get().n, 0));
    for (const order of old) assert.throws(() => app.number(order), error => error.status === 404);
});

for (const hasInbox of [false, true]) {
    test(`unknown approvals suppress numbers through the first KST midnight (legacy inbox: ${hasInbox})`, t => {
        const app = shop(t, '2026-12-07T14:59:59.998Z');
        const legacy = app.create();
        app.pay(legacy);
        app.close();
        withDatabase(app.filename, db => {
            db.exec('DROP TABLE postcard_numbers; DROP TABLE postcard_number_cutoff');
            if (hasInbox) {
                db.prepare("UPDATE inbox_messages SET createdAt='2026-12-07T01:00:00.000Z'").run();
            } else {
                db.exec('DROP TRIGGER inbox_on_paid; DROP TRIGGER inbox_on_address; DROP TABLE inbox_messages');
            }
        });
        app.open();
        const sameDay = app.create();
        app.pay(sameDay);
        assert.equal(app.store.order(sameDay.ownerToken).status, 'paid');
        assert.equal(app.number(sameDay), undefined);
        app.close();
        app.setTime('2026-12-07T14:59:59.999Z');
        app.open();
        const beforeMidnight = app.create();
        app.pay(beforeMidnight);
        assert.equal(app.number(beforeMidnight), undefined);
        app.setTime('2026-12-07T15:00:00.000Z');
        app.pay(sameDay);
        const nextDay = app.create();
        app.pay(nextDay);
        assert.deepEqual(app.number(nextDay), { day: '2026-12-08', sequence: 1 });
        assert.equal(app.number(legacy), undefined);
        assert.equal(app.number(sameDay), undefined);
    });
}

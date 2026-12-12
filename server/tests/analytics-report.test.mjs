import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';
import { sqliteAnalyticsReport } from '../analytics-report.mjs';

test('KST approval cohorts, time-at-risk windows and original DB totals stay independent of outbox delivery', async t => {
    const start = Date.parse('2026-06-06T00:00:00+09:00');
    const hour = 3600000;
    let now = start - 1;
    const app = await fixture(t, { clock: () => now });
    const db = new DatabaseSync(app.filename);
    t.after(() => db.close());
    const report = at => sqliteAnalyticsReport(db, '2026-06-06', '2026-06-06', at);
    const checkout = async (at, senderPhone, outcome = 'approve') => {
        now = at;
        const order = await app.create({ senderPhone });
        await app.pay(order.ownerToken, outcome);
        return order.ownerToken;
    };
    const register = async (token, delay) => {
        now += delay;
        await app.call('/api/address', { token, body: { postcode: '00000', baseAddress: '가상', detailAddress: '' } });
    };
    await checkout(start - 1, '01000000000');
    await register(await checkout(start, '01011111111'), 10000);
    await register(await checkout(start + hour, '01011111111'), 30000);
    await checkout(start + hour * 2, '01022222222', 'cancel');
    await checkout(start + hour * 23, '01033333333');
    await checkout(start + hour * 24, '01044444444');
    const day = report(start + hour * 25);
    assert.equal(day.environment, 'test');
    assert.equal(day.time_zone, 'Asia/Seoul');
    assert.deepEqual(day.sales, { paid_orders: 3, revenue_krw: 11700, cancelled_orders: 1, refunded_orders: 0,
        estimated_customers: 2, estimated_repeat_customers: 1, estimated_repeat_rate: 0.5 });
    assert.deepEqual(day.address_windows[24], { eligible: 2, missing: 0, missing_rate: 0 });
    assert.equal(day.address_windows[72].missing_rate, null);
    assert.deepEqual(day.seconds.approval_to_address, { median: 20, p90: 28, count: 2 });
    assert.equal(report(start + hour * 192).address_windows[168].missing, 1);
    assert.deepEqual(day.reconciliation.payment_succeeded, { database: 3, recorded: 3, sent: 0, mismatched_keys: 0 });
    assert.deepEqual(day.reconciliation.order_created, { database: 4, recorded: 4, sent: 0, mismatched_keys: 0 });
    assert.equal(day.reconciliation.address_registered.database, 2);
    assert.doesNotMatch(JSON.stringify(day), /01011111111|가상|보낸분|order_key|distinct_id/);
    // Simulate a mismatched amount with unchanged counts.
    db.prepare(`UPDATE analytics_outbox SET properties=json_set(properties,'$.amount',1)
        WHERE event='payment_succeeded' AND occurredMs=?`).run(start);
    const changed = report(start + hour * 25);
    assert.equal(changed.reconciliation.payment_succeeded.mismatched_keys, 1);
    assert.equal(changed.sales.revenue_krw, 11700);
    assert.throws(() => sqliteAnalyticsReport(db, '2026-02-30', '2026-03-01'), RangeError);
    assert.equal(db.isTransaction, false);
});

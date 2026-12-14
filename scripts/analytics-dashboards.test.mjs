import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { dashboards, createPlan, currentQueueSQL } from './analytics-dashboards.mjs';

const now = 1800000000;
const day = 86400;

// Check the generated queries themselves against synthetic event rows. Translate
// only date/property syntax and register the aggregate functions used here.
// This is a local semantic test, not a PostHog dialect or API compatibility check.
function localSQL(query) {
    return query.replaceAll(/properties\.(\w+)/g, "json_extract(properties, '$.$1')")
        .replaceAll('INTERVAL 28 DAY', String(28 * day))
        .replaceAll('INTERVAL 30 MINUTE', '1800')
        .replaceAll(/quantile(If)?\(0\.(\d)\)\(/g, 'percentile$2$1(');
}

function sandbox(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE events (event TEXT, timestamp INTEGER, properties TEXT, distinct_id TEXT)');
    const add = db.prepare('INSERT INTO events VALUES (?,?,?,?)');
    db.function('now', () => now);
    for (const name of ['toDateTime', 'toInt64', 'toUnixTimestamp']) db.function(name, n => n);
    db.function('toTimeZone', (n, zone) => zone === 'Asia/Seoul' ? n + 9 * 3600 : n);
    db.function('toStartOfWeek', (n, monday) => Math.floor((n - (3 + monday) * day) / (7 * day)));
    db.function('toString', n => String(n));
    db.function('toInt64OrZero', n => Number(n) || 0);
    db.function('toFloat', n => n == null ? null : Number(n));
    db.function('multiIf', { varargs: true }, (...args) => {
        for (let i = 0; i < args.length - 1; i += 2) if (args[i]) return args[i + 1];
        return args.at(-1);
    });
    db.aggregate('countIf', { start: 0, step: (n, condition) => n + (condition ? 1 : 0) });
    db.aggregate('sumIf', { start: 0, step: (n, value, condition) => n + (condition ? value : 0) });
    db.aggregate('minIf', { start: 0, step: (n, value, condition) => condition && (!n || n > value) ? value : n });
    db.aggregate('maxIf', { start: 0, step: (n, value, condition) => condition && value > n ? value : n });
    for (const sign of [1, -1]) {
        const fold = (row, value, at) => row === null || sign * at < sign * row.at ? { value, at } : row;
        const name = sign === 1 ? 'argMin' : 'argMax';
        db.aggregate(name, { start: null, step: fold, result: row => row?.value ?? null });
        db.aggregate(name + 'If', { start: null, step: (row, value, at, include) => include ? fold(row, value, at) : row,
            result: row => row?.value ?? null });
    }
    const append = (list, n) => n === null ? list : [...list, n];
    for (const pct of [5, 9]) {
        const result = list => list.sort((a, b) => a - b)[Math.ceil(list.length * pct / 10) - 1] ?? null;
        db.aggregate('percentile' + pct, { start: () => [], step: append, result });
        db.aggregate('percentile' + pct + 'If', {
            start: () => [], step: (list, n, include) => include ? append(list, n) : list, result,
        });
    }
    db.aggregate('avgIf', { start: () => [], step: (list, n, include) => include ? append(list, n) : list,
        result: list => list.length ? list.reduce((a, b) => a + b) / list.length : null });
    function event(name, time, properties, visitor = 'buyer') {
        add.run(name, time, JSON.stringify({ environment: 'production', traffic_type: 'customer', ...properties }), visitor);
    }
    const run = (id, index) => {
        const query = dashboards.find(board => board.id === id).insights[index].query.source.query;
        return db.prepare(localSQL(query)).all();
    };
    return { event, run };
}

test('offline plan is deterministic, contains six dashboards and never enables a live mode', () => {
    const plan = createPlan();
    assert.equal(dashboards.length, 6);
    assert.equal(plan.length, 34);
    assert.equal(new Set(plan.map(op => op.id)).size, plan.length);
    const cmd = ['scripts/analytics-dashboards.mjs'];
    const dryRun = spawnSync(process.execPath, [...cmd, '--dry-run', '--json']);
    assert.equal(dryRun.status, 0);
    assert.deepEqual(JSON.parse(dryRun.stdout), plan);
    assert.equal(spawnSync(process.execPath, [...cmd, '--apply']).status, 2);
    for (const board of dashboards) {
        for (const { query } of board.insights) {
            if (query.source.kind === 'HogQLQuery') {
                assert.match(query.source.query, /properties.environment = 'production'/);
                assert.match(query.source.query, /properties.traffic_type = 'customer'/);
                assert.match(query.source.query, /!= 'mock'/);
            } else {
                assert.deepEqual(query.source.properties.map(p => p.key), ['environment', 'traffic_type', 'provider']);
                assert.doesNotMatch(JSON.stringify(query), /verification|otp/i);
            }
        }
    }
});

test('all 26 generated SQL insights execute on the local semantic adapter and preserve cohort boundaries', t => {
    const { event, run } = sandbox(t);
    const time = now - 8 * day;
    const source = { journey_id: 'source', visit_id: 'source-tab', os: 'ios', browser_context: 'instagram' };
    const external = { journey_id: 'external', visit_id: 'external-tab', os: 'ios', browser_context: 'safari' };
    event('landing_viewed', time, { ...source, campaign_id: 'winter' });
    event('cta_viewed', time + 1, { ...source, position: 'top' });
    event('write_cta_clicked', time + 2, { ...source, position: 'top' });
    event('write_cta_clicked', time + 3, { ...source, position: 'top' });
    event('write_cta_clicked', time + 4, { ...source, position: 'bottom' });
    event('inapp_prompt_viewed', time + 5, { ...source, handoff_id: 'unconfirmed' });
    event('inapp_prompt_viewed', time + 6, { ...source, handoff_id: 'hand' });
    event('external_browser_arrived', time + 7, { ...external, handoff_id: 'hand' }, 'new-browser');
    event('writing_started', time + 9, external, 'new-browser');
    const paid = { ...external, order_key: 'mixed', amount: 3900 };
    event('payment_succeeded', time + 60, paid, 'new-browser');
    event('payment_succeeded', time + 60, paid, 'new-browser');
    event('share_copy_succeeded', time + 70, { ...paid, mode: 'gift' });
    event('share_copy_succeeded', time + 80, { ...paid, mode: 'postcard' });
    event('recipient_link_viewed', time + 90, { order_key: 'mixed', mode: 'gift' }, 'link-visitor');
    event('address_registered', time + 120, { order_key: 'mixed', actor: 'recipient_link', share_mode: 'gift' }, 'link-visitor');
    event('address_registered', time + 250, { order_key: 'mixed', actor: 'sender' });
    event('production_completed', time + 300, { order_key: 'mixed' });
    event('shipment_registered', time + 420, { order_key: 'mixed' });
    event('payment_succeeded', now - 4 * day, { order_key: 'open' });
    event('payment_succeeded', now - 3600, { order_key: 'new' });
    event('payment_succeeded', now - 2 * day, { order_key: 'two-days' });
    event('payment_succeeded', time, { order_key: 'test', environment: 'test' });
    event('payment_succeeded', time, { order_key: 'auto', traffic_type: 'automation' });
    event('payment_succeeded', time, { order_key: 'mock', provider: 'mock' });
    for (const [i, name] of ['inquiry_submitted', 'reply_notification_enabled', 'inquiry_answered', 'reply_sms_delivered',
        'inquiry_answer_viewed', 'inquiry_answer_viewed'].entries()) event(name, time + i * 60, { inquiry_key: 'ticket' });
    let executed = 0;
    for (const board of dashboards) {
        board.insights.forEach(({ query }, index) => {
            if (query.source.kind !== 'HogQLQuery') return;
            run(board.id, index);
            executed++;
        });
    }
    assert.equal(executed, 26);
    const ads = run('ads', 0)[0];
    assert.equal(ads.visitors, 1);
    assert.equal(ads.approvals, 1);
    assert.equal(ads.gross_krw, 3900);
    assert.equal(ads.address_pct, 100);
    const [top, bottom] = run('home', 0);
    assert.equal(top.ctr_pct, 100);
    assert.equal(bottom.ctr_pct, null);
    const browser = run('inapp', 1)[0];
    assert.equal(browser.prompts, 2);
    assert.equal(browser.unconfirmed, 1);
    assert.equal(browser.arrival_pct, 50);
    const cohort = run('sharing', 0)[0];
    assert.equal(cohort.eligible_24h, 3);
    assert.equal(cohort.eligible_72h, 2);
    assert.equal(cohort.eligible_168h, 1);
    assert.equal(cohort.registered_72h_pct, 50);
    assert.equal(cohort.missing_72h_pct, 50);
    const mixed = run('sharing', 2).find(row => row.strategy === 'mixed');
    assert.equal(mixed.approvals, 1);
    assert.equal(mixed.open_pct, 100);
    assert.equal(mixed.copy_address_avg_s, 50);
    assert.equal(mixed.via_gift, 1);
    const processing = run('operations', 0)[0];
    assert.equal(processing.pay_address_p50_s, 60);
    assert.equal(processing.address_produce_p90_s, 180);
    assert.equal(processing.produce_ship_avg_s, 120);
    const replies = run('operations', 4)[0];
    assert.equal(replies.reply_read_pct, 100);
    assert.equal(replies.reply_p50_s, 120);
    assert.equal(replies.read_p90_s, 120);
});

test('Instagram and ad attribution use the same first prompt and 15-minute arrival window', t => {
    const { event, run } = sandbox(t);
    const time = now - day;
    const source = id => ({ journey_id: 'source-' + id, os: 'android', browser_context: 'instagram', handoff_id: id });
    const prompt = id => {
        event('landing_viewed', time - 10, { ...source(id), campaign_id: id });
        event('inapp_prompt_viewed', time, source(id));
        event('inapp_prompt_closed', time + 2, source(id));
    };
    const arrive = (id, seconds) => {
        const target = { journey_id: 'target-' + id, handoff_id: id, browser_context: 'chrome' };
        event('external_browser_arrived', time + seconds, target, 'external');
        event('writing_started', time + seconds + 5, target, 'external');
        event('payment_succeeded', time + seconds + 60, { ...target, order_key: id, amount: 3900 }, 'external');
    };
    for (const id of ['menu', 'copy-only', 'late', 'early', 'mismatch']) prompt(id);
    // A direct menu arrival needs no button or copy event. Duplicates count once.
    arrive('menu', 900);
    arrive('menu', 901);
    for (const id of ['copy-only', 'late']) {
        event('external_open_attempted', time + 800, { ...source(id), method: 'copy' });
        event('external_link_copied', time + 801, { ...source(id), method: 'copy' });
    }
    event('inapp_prompt_viewed', time + 850, source('late'));
    arrive('late', 901);
    arrive('early', -1);
    arrive('different-id', 10);
    event('inapp_prompt_viewed', time, { os: 'android', handoff_id: '' });
    arrive('', 10);

    assert.deepEqual(run('inapp', 1).map(row => ({ ...row })), [{
        platform: 'android', prompts: 5, confirmed: 1, unconfirmed: 4,
        arrival_pct: 20, start_pct: 100, paid_pct: 100,
    }]);
    const [summary] = run('inapp', 0);
    assert.equal(summary.estimated_exit_pct, 80);
    assert.equal(summary.prompt_pct, 100);
    assert.doesNotMatch(JSON.stringify(createPlan()), /external_browser_selected|external_open_attempted|selected_pct|attempted_at/);
    const ads = run('ads', 0);
    assert.equal(ads.length, 5);
    for (const row of ads) {
        const credited = row.first_campaign_id === 'menu';
        assert.equal(row.approvals, credited ? 1 : 0);
        assert.equal(row.gross_krw, credited ? 3900 : 0);
        assert.equal(row.start_pct, credited ? 100 : 0);
    }
});

test('reminders use delivered reminder24 and reminder72, counted once per approved order', t => {
    const { event, run } = sandbox(t);
    const time = now - 7 * day;
    for (const order_key of ['both', 'later', 'earlier', 'other']) {
        event('payment_succeeded', time, { order_key });
    }
    const notice = (order_key, message_kind, hours) =>
        event('sms_delivered', time + hours * 3600, { order_key, message_kind });
    notice('both', 'reminder24', 24);
    notice('both', 'reminder72', 72);
    notice('later', 'reminder72', 72);
    notice('earlier', 'reminder24', 24);
    notice('other', 'paid', 1);
    event('address_registered', time + 4 * day, { order_key: 'both' });
    event('address_registered', time + 2 * day, { order_key: 'earlier' });
    assert.equal(run('sharing', 1)[0].after_reminder_pct, 66.67);
});

test('delivery belongs to one queued message in the period even after duplicates, failures and late receipts', t => {
    const { event, run } = sandbox(t);
    const send = (type, key, offset, duration) => event('sms_' + type, now + offset, {
        message_key: key, message_kind: 'reminder24', delivery_duration: duration,
    });
    send('queued', 'older', -29 * day);
    send('delivered', 'older', -25, 9999);
    send('delivered', 'orphan', -24, 777);
    send('queued', null, -20);
    send('delivered', null, -15, 5);
    for (const key of ['sent', 'failed', 'pending']) send('queued', key, -100);
    send('queued', 'sent', -99);
    send('failed', 'sent', -95);
    send('delivered', 'sent', -90, 10);
    send('delivered', 'sent', -85, 15);
    send('failed', 'failed', -80);
    send('failed', 'failed', -70);
    assert.deepEqual({ ...run('operations', 2)[0] }, {
        kind: 'reminder24', queued: 3, delivered: 1, failed: 1, delivered_to_queued_pct: 33.33,
        avg_s: 10, p50_s: 10, p90_s: 10,
    });
});

test('current waits follow the latest DB projection and remain separate from PostHog history', t => {
    const output = spawnSync(process.execPath, ['scripts/analytics-dashboards.mjs', '--dry-run', '--db-sql']);
    assert.equal(output.status, 0);
    assert.equal(output.stdout.toString().trim(), currentQueueSQL);
    assert.doesNotMatch(JSON.stringify(createPlan()), /postcard\.ops_orders|production_wait_24h|shipment_wait_24h|held_at/);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`ATTACH DATABASE ':memory:' AS postcard;
        CREATE TABLE postcard.ops_orders(stage TEXT, readyat INTEGER, producedat INTEGER, ms INTEGER);
        INSERT INTO postcard.ops_orders VALUES
            ('held',1,2,200000000), ('late',1,NULL,200000000), ('ship',1,2,200000000),
            ('shipped',1,2,200000000), ('waiting',NULL,NULL,200000000);`);
    const snapshot = () => ({ ...db.prepare(currentQueueSQL).get() });
    assert.deepEqual(snapshot(), { production_wait: 1, production_wait_24h: 1, shipment_wait: 1, shipment_wait_24h: 1, held: 1 });
    db.exec(`UPDATE postcard.ops_orders SET stage='ship', producedat=ms-1000 WHERE stage='held';
        UPDATE postcard.ops_orders SET stage='produce', readyat=ms-1000, producedat=NULL WHERE stage='ship' AND producedat=2;`);
    assert.deepEqual(snapshot(), { production_wait: 2, production_wait_24h: 1, shipment_wait: 1, shipment_wait_24h: 0, held: 0 });
});

test('ad journeys, CTA visits and reply reads use different keys and denominators', t => {
    const { event, run } = sandbox(t);
    const time = now - day;
    const original = { visit_id: 'first-tab', journey_id: 'a', campaign_id: 'winter' };
    event('landing_viewed', time, original);
    event('landing_viewed', time + 1, original);
    event('cta_viewed', time + 2, { ...original, position: 'top' });
    event('write_cta_clicked', time + 3, { ...original, position: 'top' });
    const second = { ...original, visit_id: 'second-tab', journey_id: 'b' };
    event('landing_viewed', time + 4, second);
    event('cta_viewed', time + 5, { ...second, position: 'top' });
    event('writing_started', time + 6, second);
    const [ad] = run('ads', 0);
    assert.equal(ad.visitors, 1);
    assert.equal(ad.journeys, 2);
    assert.equal(ad.start_pct, 50);
    const top = run('home', 0)[0];
    assert.equal(top.exposed, 2);
    assert.equal(top.ctr_pct, 50);
    assert.equal(top.start_after_click_pct, 0);
    for (const key of ['signed', 'guest', 'opted']) {
        event('inquiry_submitted', time, { inquiry_key: key, guest: key !== 'signed' });
        event('inquiry_answered', time + 40, { inquiry_key: key });
    }
    event('reply_notification_enabled', time + 45, { inquiry_key: 'opted' });
    event('reply_sms_delivered', time + 50, { inquiry_key: 'opted' });
    event('inquiry_answer_viewed', time + 60, { inquiry_key: 'guest' });
    event('inquiry_answer_viewed', time + 65, { inquiry_key: 'guest' });
    const replies = run('operations', 4)[0];
    assert.equal(replies.reply_delivery_pct, 50);
    assert.equal(replies.reply_read_pct, 33.33);
});

test('checkout inactivity uses the last real writer action and excludes recent edits or payment clicks', t => {
    const { event, run } = sandbox(t);
    for (const action of ['order_review_edited', 'order_review_closed', 'write_step_back', 'payment_clicked',
        'payment_retried', 'validation_failed', 'order_created']) {
        const props = { journey_id: action, page: '/write/' };
        event('order_review_viewed', now - 3600, props);
        event(action, now - 30, props);
    }
    event('write_page_viewed', now - 3600, { journey_id: 'stopped' });
    event('validation_failed', now - 10, { journey_id: 'stopped', page: '/inquiries/' });
    event('payment_clicked', now - 1900, { journey_id: 'unpaid' });
    event('payment_clicked', now - 3800, { journey_id: 'paid' });
    event('payment_succeeded', now - 3700, { journey_id: 'paid' });
    assert.deepEqual(Object.fromEntries(run('checkout', 4).map(row => [row.step, row.journeys])),
        { write_page_viewed: 1, payment_clicked: 1 });
});

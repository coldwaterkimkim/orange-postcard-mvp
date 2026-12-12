import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPlan } from './analytics-dashboards.mjs';
import { runInstaller } from './install-dashboards.mjs';

const env = { POSTHOG_PERSONAL_API_KEY: 'offline-only' };
const zero = { dashboards: 0, insights: 0 };
const all = { dashboards: 6, insights: 28 };
const plan = createPlan();

function project() {
    const rows = { dashboards: [], insights: [] };
    const writes = [];
    let serial = 790000;
    const add = (type, body) => {
        const item = { id: ++serial, ...body };
        rows[type].push(item);
        return item;
    };
    const send = async (address, options) => {
        const url = new URL(address);
        const route = url.pathname.match(/^\/api\/projects\/811841\/(dashboards|insights)\/$/);
        if (url.origin !== 'https://us.posthog.com' || !route || options.redirect !== 'error' ||
            options.headers.Authorization !== 'Bearer offline-only') throw new Error('Unexpected request');
        const resource = route[1];
        const params = url.searchParams;
        if (options.method === 'POST' && !url.search) {
            const body = JSON.parse(options.body);
            writes.push({ resource, body });
            return Response.json(add(resource, body), { status: 201 });
        }
        if (options.method !== 'GET' || options.body || !params.has('limit') ||
            (resource === 'insights' && (params.get('include_dashboards') !== 'true' ||
                params.get('refresh') !== 'force_cache'))) throw new Error('Unexpected method or parameters');
        const items = rows[resource];
        const offset = Number(params.get('offset'));
        const results = items.slice(offset, offset + 3);
        // This foreign URL must never receive a request, even for pagination.
        const next = offset + results.length < items.length ? 'https://untrusted.invalid/next' : null;
        return Response.json({ count: items.length, next, results });
    };
    const run = (mode, transport = send) => runInstaller({ args: [mode], env, send: transport });
    return { rows, writes, add, send, run };
}

test('explicit modes and an environment-only credential are mandatory before any request', async () => {
    let requests = 0;
    const send = () => requests++;
    for (const args of [[], ['--apply', '--verify'], ['--apply', '--host'], ['--key'], ['--delete']]) {
        assert.equal((await runInstaller({ args, env, send })).code, 2);
    }
    assert.equal((await runInstaller({ args: ['--apply'], env: {}, send })).code, 2);
    assert.equal(requests, 0);
    const cli = spawnSync(process.execPath, ['scripts/install-dashboards.mjs', '--verify'], { env: {}, encoding: 'utf8' });
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /POSTHOG_PERSONAL_API_KEY/);
});

test('verify is read-only and apply resolves the existing plan, checks all pages and is idempotent', async () => {
    const { run, writes, rows } = project();
    const before = await run('--verify');
    assert.equal(before.code, 1);
    assert.deepEqual(before.missing, all);
    assert.equal(writes.length, 0);
    const installed = await run('--apply');
    assert.equal(installed.code, 0);
    assert.deepEqual(installed.created, all);
    assert.deepEqual(installed.missing, zero);
    assert.deepEqual(installed.duplicates, zero);
    const ids = new Map();
    assert.equal(writes.length, 34);
    for (const [i, operation] of plan.entries()) {
        const { body } = operation;
        if (!body.dashboards) {
            assert.deepEqual(writes[i], { resource: 'dashboards', body });
            ids.set('{' + operation.id + '.id}', rows.dashboards.find(item => item.name === body.name).id);
        } else {
            assert.deepEqual(writes[i], { resource: 'insights', body: { ...body, dashboards: [ids.get(body.dashboards[0])] } });
        }
    }
    assert.equal((await run('--verify')).code, 0);
    assert.deepEqual((await run('--apply')).created, zero);
    assert.equal(writes.length, 34);
    assert.doesNotMatch(JSON.stringify(installed), /offline-only|7900|811841|posthog\.com|query|description/);
});

test('same names on other boards, removed tiles and unrelated content do not satisfy a missing pair', async () => {
    const { run, writes, rows, add } = project();
    await run('--apply');
    const [first, second] = rows.dashboards;
    rows.insights[0].dashboards = [second.id];
    rows.insights[1].dashboard_tiles = [{ dashboard_id: first.id, deleted: true }];
    rows.insights[2].deleted = true;
    delete rows.insights[3].dashboards;
    rows.insights[3].dashboard_tiles = [{ dashboard_id: first.id, deleted: false }];
    add('dashboards', { name: first.name, deleted: true });
    add('insights', { name: 'unrelated', dashboards: [first.id] });
    const before = await run('--verify');
    assert.deepEqual(before.missing, { dashboards: 0, insights: 3 });
    assert.equal(writes.length, 34);
    const after = await run('--apply');
    assert.equal(after.code, 0);
    assert.deepEqual(after.created, before.missing);
    assert.equal(writes.length, 37);
    assert.ok(writes.slice(34).every(item => item.body.dashboards[0] === first.id));
});

test('preflight refuses all writes on duplicate boards, matching insights or active tiles', async () => {
    const { run, writes, rows, add } = project();
    await run('--apply');
    const first = rows.dashboards[0];
    const conflict = add('dashboards', { name: first.name });
    rows.insights.pop();
    const boards = await run('--apply');
    assert.equal(boards.code, 1);
    assert.deepEqual(boards.duplicates, { dashboards: 1, insights: 0 });
    conflict.deleted = true;
    add('insights', { name: rows.insights[0].name, dashboards: [first.id] });
    rows.insights[1].dashboard_tiles = [{ dashboard_id: first.id }, { dashboard_id: first.id }];
    const insights = await run('--apply');
    assert.equal(insights.code, 1);
    assert.deepEqual(insights.duplicates, { dashboards: 0, insights: 2 });
    assert.equal(writes.length, 34);
});

test('readback detects a lost board association even after successful creation responses', async () => {
    const { run, rows, send } = project();
    const result = await run('--apply', async (url, options) => {
        const response = await send(url, options);
        if (options.method === 'POST' && rows.insights.length === 28) rows.insights[0].dashboards = [];
        return response;
    });
    assert.equal(result.code, 1);
    assert.deepEqual(result.missing, { dashboards: 0, insights: 1 });
});

test('truncated pages, overlapping pages and missing association data fail closed', async () => {
    const { run, writes, add } = project();
    const record = { name: 'synthetic', id: 790001 };
    for (const response of [
        { count: 2, next: null, results: [record] },
        { next: 'next', results: [record] },
        { count: 1, results: [record] },
        { next: 'next', results: [] },
    ]) {
        const report = await run('--apply', async () => Response.json(response));
        assert.equal(report.code, 1);
    }
    add('dashboards', plan[0].body);
    add('insights', { name: plan[1].body.name });
    assert.equal((await run('--apply')).code, 1);
    assert.equal(writes.length, 0);
});

test('failed and uncertain requests do not leak data or automatically retry writes', async () => {
    const { run, writes, send } = project();
    const raw = 'offline-only 790001 raw-canary';
    for (const transport of [
        async () => new Response(raw, { status: 403 }),
        async () => new Response(raw),
        async () => { throw new Error(raw); },
    ]) {
        const report = await run('--apply', transport);
        assert.equal(report.code, 1);
        assert.doesNotMatch(JSON.stringify(report), /offline-only|790001|raw-canary/);
    }
    const partial = await run('--apply', async (url, options) => {
        const response = await send(url, options);
        if (writes.length === 2) throw new Error(raw);
        return response;
    });
    assert.equal(partial.code, 1);
    assert.equal(writes.length, 2);
    assert.doesNotMatch(JSON.stringify(partial), /offline-only|790001|raw-canary/);
    assert.deepEqual((await run('--verify')).missing, { dashboards: 5, insights: 27 });
    assert.equal((await run('--apply')).code, 0);
    assert.equal(writes.length, 34);
});

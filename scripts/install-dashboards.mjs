// US Cloud only. Scope reference: https://posthog.com/docs/api/scopes
// --verify requires dashboard:read + insight:read. Each :write includes :read.
import { pathToFileURL } from 'node:url';
import { createPlan } from './analytics-dashboards.mjs';

const base = 'https://us.posthog.com/api/projects/811841/';
const usage = 'Usage: node scripts/install-dashboards.mjs --verify | --apply';
const validId = value => Number.isSafeInteger(value) && value > 0;
class SafeError extends Error {}

function definitions() {
    const boards = new Map();
    for (const { id, method, path, body } of createPlan()) {
        if (method !== 'POST' || !body.name) throw new SafeError('Invalid creation plan.');
        if (path === '/api/projects/{project}/dashboards/') {
            const reference = '{' + id + '.id}';
            if (boards.has(reference)) throw new SafeError('Repeated dashboard reference.');
            boards.set(reference, { body, insights: [] });
        } else if (path === '/api/projects/{project}/insights/' && body.dashboards?.length === 1) {
            const board = boards.get(body.dashboards[0]);
            if (!board) throw new SafeError('Missing dashboard reference.');
            board.insights.push(body);
        } else {
            throw new SafeError('Unexpected creation plan operation.');
        }
    }
    const result = [...boards.values()];
    if (new Set(result.map(board => board.body.name)).size !== 6 || result.length !== 6 ||
        result.reduce((sum, board) => sum + board.insights.length, 0) !== 28 ||
        result.some(board => new Set(board.insights.map(item => item.name)).size !== board.insights.length)) {
        throw new SafeError('Expected six dashboards and 28 uniquely named insights within their dashboards.');
    }
    return result;
}

function api(key, send) {
    async function request(resource, offset, body) {
        const method = body ? 'POST' : 'GET';
        const url = new URL(resource + '/', base);
        if (!body) {
            url.searchParams.set('limit', '100');
            url.searchParams.set('offset', String(offset));
            if (resource === 'insights') {
                url.searchParams.set('include_dashboards', 'true');
                url.searchParams.set('refresh', 'force_cache');
            }
        }
        const response = await send(url.href, {
            method, redirect: 'error', signal: AbortSignal.timeout(30000),
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body),
        });
        if (!response.ok) {
            const status = /^[45]\d\d$/.test(String(response.status)) ? ' HTTP ' + response.status : '';
            throw new SafeError(`${method} ${resource} failed.${status}`);
        }
        return response.json();
    }

    async function list(resource) {
        const rows = [];
        const seen = new Set();
        let total;
        for (;;) {
            const page = await request(resource, seen.size);
            if (!Array.isArray(page?.results) || !Object.hasOwn(page, 'next') ||
                (page.next !== null && (typeof page.next !== 'string' || !page.next || !page.results.length))) {
                throw new SafeError('Invalid pagination response.');
            }
            for (const item of page.results) {
                if (!validId(item?.id) || seen.has(item.id) || !Object.hasOwn(item, 'name')) {
                    throw new SafeError('Incomplete or overlapping listing.');
                }
                seen.add(item.id);
                // Drop cached results, queries and account metadata at the page boundary.
                const { id, name, deleted, dashboards, dashboard_tiles } = item;
                if (!deleted) rows.push({ id, name, dashboards, dashboard_tiles });
            }
            // Never send credentials to a server-provided next URL. Rebuild the
            // next offset at the same fixed project, even for relative links.
            total ??= page.count;
            if (total != null && (!Number.isSafeInteger(total) || page.count !== total ||
                (page.next ? seen.size >= total : seen.size !== total))) {
                throw new SafeError('Listing changed or ended early.');
            }
            if (!page.next) return rows;
        }
    }

    async function create(resource, body) {
        // A timeout may mean the operation succeeded. Never retry a POST blindly.
        const item = await request(resource, undefined, body);
        if (!validId(item?.id) || item.deleted || item.name !== body.name) {
            throw new SafeError('Unconfirmed creation response.');
        }
        return item.id;
    }
    return { list, create };
}

function memberships(item, boardId) {
    const { dashboards, dashboard_tiles: tiles } = item;
    if (!Array.isArray(dashboards) && !Array.isArray(tiles)) {
        throw new SafeError('Missing insight dashboard membership.');
    }
    if (dashboards?.some(id => !validId(id)) || tiles?.some(tile => !validId(tile?.dashboard_id))) {
        throw new SafeError('Invalid insight dashboard membership.');
    }
    const boardTiles = tiles?.filter(tile => tile.dashboard_id === boardId);
    if (boardTiles?.length) return boardTiles.filter(tile => !tile.deleted).length;
    return dashboards?.filter(id => id === boardId).length ?? 0;
}

async function inspect(client, plan) {
    const dashboards = await client.list('dashboards');
    const insights = await client.list('insights');
    const missing = { dashboards: 0, insights: 0 };
    const duplicates = { dashboards: 0, insights: 0 };
    const pending = [];
    for (const board of plan) {
        const matches = dashboards.filter(item => item.name === board.body.name);
        if (matches.length > 1) {
            duplicates.dashboards += matches.length - 1;
            continue;
        }
        const boardId = matches[0]?.id;
        if (!boardId) missing.dashboards++;
        const needed = [];
        for (const insight of board.insights) {
            const count = boardId ? insights.filter(item => item.name === insight.name)
                .reduce((n, item) => n + memberships(item, boardId), 0) : 0;
            if (count > 1) duplicates.insights += count - 1;
            if (!count) needed.push(insight);
        }
        missing.insights += needed.length;
        if (!boardId || needed.length) pending.push({ boardId, body: board.body, needed });
    }
    return { pending, missing, duplicates };
}

// Only aggregate counts and fixed diagnostics cross this boundary. Never print
// request URLs, identifiers, response bodies or SDK/transport error messages.
export async function runInstaller({ args, env, send }) {
    if (args.length !== 1 || !['--verify', '--apply'].includes(args[0])) return { code: 2, message: usage };
    const key = env.POSTHOG_PERSONAL_API_KEY?.trim();
    if (!key || /\s/.test(key)) return { code: 2, message: 'Set POSTHOG_PERSONAL_API_KEY in the environment.' };
    const created = { dashboards: 0, insights: 0 };
    try {
        const plan = definitions();
        const client = api(key, send);
        let report = await inspect(client, plan);
        if (args[0] === '--apply' && !report.duplicates.dashboards && !report.duplicates.insights && report.pending.length) {
            for (const { boardId, body, needed } of report.pending) {
                const id = boardId ?? await client.create('dashboards', body);
                if (!boardId) created.dashboards++;
                for (const insight of needed) {
                    await client.create('insights', { ...insight, dashboards: [id] });
                    created.insights++;
                }
            }
            report = await inspect(client, plan);
        }
        const { missing, duplicates } = report;
        const complete = !report.pending.length && !duplicates.dashboards && !duplicates.insights;
        return { code: complete ? 0 : 1, created, missing, duplicates, message: complete
            ? 'Verified 6 dashboards and 28 insights.' : 'Incomplete or ambiguous installation. No existing entries were changed.' };
    } catch (error) {
        const reason = error instanceof SafeError ? error.message : 'Request or response processing failed.';
        return { code: 1, created, message: reason + ' Run --verify before retrying.' };
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const result = await runInstaller({ args: process.argv.slice(2), env: process.env, send: fetch });
    const print = result.code ? console.error : console.log;
    print(JSON.stringify(result));
    process.exitCode = result.code;
}

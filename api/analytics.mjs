import { createHash } from 'node:crypto';
import { capture, captureConfig, screenEvent } from '../server/analytics.mjs';
import { HttpError } from '../server/input.mjs';

const site = 'https://orangepostcard.vercel.app';
const minute = 60_000;
const budgets = new Map();
let until = 0;

function withinBudget(headers) {
    const now = Date.now();
    if (now >= until) {
        budgets.clear();
        until = now + minute;
    }
    const peer = String(headers['x-vercel-forwarded-for'] || 'unknown').split(',')[0].trim();
    const id = createHash('sha256').update(peer).digest('hex');
    if (!budgets.has(id) && budgets.size >= 4096) return false;
    const requests = (budgets.get(id) || 0) + 1;
    budgets.set(id, requests);
    return requests <= 240;
}

export function analyticsHandler({ env = process.env, sanitize, send } = {}) {
    return async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        const finish = code => res.status(code).json({ ok: code < 400 });
        const { headers } = req;
        if (req.method !== 'POST') return finish(405);
        if (headers.origin !== site || (headers.host && headers.host !== new URL(site).host) ||
            (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')) return finish(403);
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'] || '')) return finish(415);
        if (!withinBudget(headers)) return finish(429);
        let body;
        try {
            const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
            if (Buffer.byteLength(raw) > 8192) return finish(413);
            body = JSON.parse(raw);
        } catch { return finish(400); }
        try {
            const item = await screenEvent(body, sanitize);
            const config = captureConfig(env);
            const { traffic_type, environment } = body.properties;
            if (!config || env.VERCEL_ENV !== 'production' ||
                environment !== 'production' || traffic_type !== 'customer' ||
                /bot\b|crawler|spider|kakaotalk-scrap|kakaostory-scrap|facebookexternalhit|preview\/|slurp|headless/i.test(headers['user-agent'] || '')) return finish(202);
            await capture(config, item, 'browser', send);
            return finish(202);
        } catch (error) {
            return finish(error instanceof HttpError ? error.status : 503);
        }
    };
}

export default analyticsHandler();

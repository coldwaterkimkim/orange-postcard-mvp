import { pathToFileURL } from 'node:url';
import { captureConfig, isAnalyticsId } from '../server/analytics.mjs';
import { drainAnalytics, productionDelivery } from '../server/analytics-queue.mjs';

// Match the SMS worker's publishable-key and legacy anon-key handling. A
// service-role credential has no place in a client of this restricted RPC.
function publicHeaders(key) {
    if (typeof key !== 'string') return;
    if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return { apikey: key };
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return;
    try {
        const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
        if (claims?.role === 'anon') return { apikey: key, Authorization: 'Bearer ' + key };
    } catch { /* Malformed credentials are never transmitted. */ }
}

export async function runAnalytics(env, send = fetch) {
    const config = captureConfig(env);
    if (!config) return { enabled: false };
    const { POSTCARD_SUPABASE_URL: base, POSTCARD_SUPABASE_PUBLISHABLE_KEY: key, POSTCARD_ANALYTICS_WORKER_TOKEN: token } = env;
    const headers = publicHeaders(key);
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(base || '') || !headers || !/^[a-f0-9]{64}$/.test(token || '')) {
        throw Error('Missing analytics worker configuration');
    }
    async function rpc(action, params = {}) {
        const reply = await send(new URL('/rest/v1/rpc/postcard_analytics_worker', base), {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
            signal: AbortSignal.timeout(8000), body: JSON.stringify({ p_token: token, p_action: action, ...params }),
        });
        if (!reply.ok) throw Error('Analytics queue unavailable');
        const value = await reply.json();
        // Never send an event without a usable lease, or count a malformed
        // acknowledgement as success. A lost acknowledgement expires in the DB.
        if (action === 'claim' ? value !== null && (!isAnalyticsId(value?.uuid) || !isAnalyticsId(value?.lease))
            : typeof value !== 'boolean') throw Error('Invalid analytics queue response');
        return value;
    }
    const queue = {
        claim: () => rpc('claim'),
        finish: (uuid, lease, result) => rpc(result, { p_uuid: uuid, p_lease: lease }),
    };
    return drainAnalytics(queue, productionDelivery(config, send));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    try {
        const counts = await runAnalytics(process.env);
        console.log(JSON.stringify(counts));
        if (counts.retry || counts.rejected || counts.stale) process.exitCode = 1;
    } catch {
        console.error('Analysis delivery failed. Check configuration and queue health.');
        process.exitCode = 1;
    }
}

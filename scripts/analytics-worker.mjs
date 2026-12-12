import { pathToFileURL } from 'node:url';
import { captureConfig } from '../server/analytics.mjs';
import { drainAnalytics, productionDelivery } from '../server/analytics-queue.mjs';

export async function runAnalytics(env, send = fetch) {
    const config = captureConfig(env);
    if (!config) return { enabled: false };
    const { POSTCARD_SUPABASE_URL: base, POSTCARD_SUPABASE_PUBLISHABLE_KEY: key, POSTCARD_ANALYTICS_WORKER_TOKEN: token } = env;
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(base || '') || !key || !/^[a-f0-9]{64}$/.test(token || '')) {
        throw Error('Missing analytics worker configuration');
    }
    async function rpc(action, params = {}) {
        const reply = await send(new URL('/rest/v1/rpc/postcard_analytics_worker', base), {
            method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, redirect: 'error',
            signal: AbortSignal.timeout(8000), body: JSON.stringify({ p_token: token, p_action: action, ...params }),
        });
        if (!reply.ok) throw Error('Analytics queue unavailable');
        return reply.json();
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

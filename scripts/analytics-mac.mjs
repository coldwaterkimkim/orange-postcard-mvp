// Optional launchd entry point. Opt in via the job, not the presence of a key.
import { open, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { runAnalytics } from './analytics-worker.mjs';
import { captureConfig } from '../server/analytics.mjs';

const keys = ['POSTCARD_SUPABASE_URL','POSTCARD_SUPABASE_PUBLISHABLE_KEY',
    'POSTCARD_ANALYTICS_WORKER_TOKEN','POSTCARD_POSTHOG_KEY'];

export async function workerSecrets(folder) {
    const file = join(folder,'credentials.env');
    const dir = await lstat(folder);
    const info = await lstat(file);
    if (!dir.isDirectory() || (dir.mode & 0o777) !== 0o700 || !info.isFile() ||
        (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid() || dir.uid !== info.uid) {
        throw Error('Unexpected credential file permissions');
    }
    const handle = await open(file,'r');
    const values = {};
    try {
        for await (const line of handle.readLines()) {
            const name = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/)?.[1];
            if (!keys.includes(name)) continue;
            if (Object.hasOwn(values,name)) throw Error('Duplicate worker configuration');
            values[name] = parseEnv(line)[name];
        }
    } finally {
        await handle.close();
    }
    if (!keys.every(key=>values[key])) throw Error('Incomplete worker configuration');
    return values;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    try {
        if (process.env.POSTCARD_ANALYTICS_ENABLED !== '1') throw Error('Disabled');
        const config = {
            POSTCARD_ANALYTICS_ENABLED:'1', POSTCARD_ANALYTICS_ENV:'production', POSTCARD_POSTHOG_REGION:'us',
            ...await workerSecrets(join(homedir(),'.config','codex-secrets')),
        };
        if (!captureConfig(config)) throw Error('Invalid analytics configuration');
        const result = await runAnalytics(config);
        console.log(JSON.stringify(result));
        if (result.retry || result.rejected || result.stale) process.exitCode = 1;
    } catch {
        console.error('Analytics job unavailable. Check enablement, credentials and queue.');
        process.exitCode = 1;
    }
}

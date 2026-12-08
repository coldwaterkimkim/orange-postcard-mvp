import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { start } from '../dev.mjs';

// All HTTP traffic is local. Each fixture owns its database, port and static build.
export async function fixture(t, options = {}) {
    const root = await mkdtemp(join(process.cwd(), '.server-test-'));
    const dist = join(root, 'dist');
    await mkdir(join(dist, 'write'), { recursive: true });
    await writeFile(join(dist, 'write/index.html'), '<html><head></head><body>테스트</body></html>');
    const filename = join(root, 'db.sqlite');
    let app;
    async function boot() {
        app = await start({ host: '127.0.0.1', port: 0, filename, roots: [dist], ...options });
    }
    t.after(async () => {
        try { if (app) await app.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    await boot();
    return {
        root, dist, filename,
        get origin() { return 'http://127.0.0.1:' + app.port; },
        get port() { return app.port; },
        get lan() { return app.share; },
        async stop() { await app.close(); app = undefined; },
        boot,
        async call(path, { body, token, headers, origin = this.origin } = {}) {
            const res = await fetch(origin + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
                    ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...headers },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            return { status: res.status, body: await res.json() };
        },
        async create(changes = {}) {
            const response = await this.call('/api/orders', { body: draft(changes) });
            if (response.status !== 200) throw Error('Could not create test order');
            return response.body;
        },
        async pay(token, outcome) {
            return this.call('/api/mock-payment', { token, body: { outcome } });
        },
    };
}

export function draft(changes = {}) {
    return { requestId: randomUUID(), message: '합성 테스트 엽서', receiverName: '테스트',
        receiverPhone: '021230000', senderName: '보낸분', senderPhone: '01000000000', ...changes };
}

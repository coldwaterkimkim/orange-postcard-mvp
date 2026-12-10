import assert from 'node:assert/strict';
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

export async function authenticate(app, identity, origin = app.origin) {
    const challenge = await app.call('/api/lookup/start', { body: identity, origin });
    assert.equal(challenge.status, 200);
    const { messages } = (await app.call('/api/inbox')).body;
    const sms = messages.find(m => m.type === 'lookup-code' && m.phone === identity.senderPhone);
    const code = sms.text.match(/\b\d{6}\b/)[0];
    const res = await fetch(origin + '/api/lookup/verify', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: challenge.body.challengeId, code }),
    });
    assert.equal(res.status, 200);
    return { Cookie: res.headers.get('set-cookie').split(';')[0] };
}

export async function adminLogin(app, password) {
    const res = await fetch(app.origin + '/api/admin/login', { method: 'POST',
        headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /^postcard_admin=[a-f0-9]{64}; Path=\/api\/admin; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    return { Cookie: cookie.split(';')[0] };
}

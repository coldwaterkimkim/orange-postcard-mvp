import { screenEvent } from './analytics.mjs';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SESSION_SECONDS } from './lookup.mjs';
import { fields, HttpError } from './input.mjs';
import { adminAuth, ADMIN_SESSION_SECONDS, cliAdminPassword } from './admin-auth.mjs';
import { networkPolicy } from './network.mjs';
import { isMockProvider } from './sales-policy.mjs';
import { mockPayment } from './mock-payment.mjs';
import { openStore } from './orders.mjs';
import { testSamples, testOrders } from './test-orders.mjs';
import { atPort } from './postcode.mjs';
import { servePostcode, servePublic } from './static.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const MAX_BYTES = 8192;

function bearer(req) {
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
    if (!token) throw new HttpError(401, '유효한 링크로 다시 열어 주세요.');
    return token;
}

async function readJson(req) {
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'JSON 형식으로 요청해 주세요.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BYTES) {
            req.resume();
            throw new HttpError(413, '요청이 너무 커요.');
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, '요청 형식을 확인해 주세요.');
    }
}

function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}

function routePath(raw) {
    if (!raw.startsWith('/') || raw.startsWith('//')) throw new HttpError(400, '잘못된 경로예요.');
    const path = raw.split('?')[0];
    let decoded;
    try { decoded = decodeURIComponent(path); } catch { throw new HttpError(400, '잘못된 경로예요.'); }
    if (decoded.includes('//') || /[\\\p{Cc}#?]/u.test(decoded) || /%2f/i.test(path) || decoded.split('/').some(part => part.startsWith('.'))) {
        throw new HttpError(404, '페이지를 찾을 수 없어요.');
    }
    return decoded;
}

const lookupSession = { cookie: 'postcard_lookup', path: '/api/lookup', seconds: SESSION_SECONDS };
const sandboxPrefix = '/api/admin/sandbox/';
const sandboxLookup = { ...lookupSession, path: sandboxPrefix + 'lookup' };
const adminSession = { cookie: 'postcard_admin', path: '/api/admin', seconds: ADMIN_SESSION_SECONDS };

function sessionToken(req, { cookie } = lookupSession) {
    const match = (req.headers.cookie || '').split(';').map(part => part.trim())
        .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    return match && /^[a-f0-9]{64}$/.test(match) ? match : undefined;
}

function setSession(res, token, { cookie, path, seconds } = lookupSession) {
    res.setHeader('Set-Cookie', cookie + '=' + (token || '') +
        '; Path=' + path + '; HttpOnly; SameSite=Strict; Max-Age=' + (token ? seconds : 0));
}

async function adminApi(req, res, path, { fulfillment, inquiries, sms, operations }, auth, origin, tests) {
    const token = sessionToken(req, adminSession);
    if (req.method === 'POST' && path === '/api/admin/login') {
        setSession(res, auth.login(await readJson(req), token), adminSession);
        return { ok: true };
    }
    const body = req.method === 'POST' ? await readJson(req) : undefined;
    auth.requireSession(token);
    if (req.method === 'POST' && path === '/api/admin/logout') {
        fields(body, []);
        auth.logout(token);
        setSession(res, null, adminSession);
        return { ok: true };
    }
    const testRoute = /^\/api\/admin\/test-orders(?:\/(open|reset))?$/.exec(path);
    if (tests.handle && testRoute && req.method === 'POST') return tests.handle(testRoute[1] || 'create', body, origin);
    if (path === '/api/admin/operations' && ['GET', 'POST'].includes(req.method)) return operations.read(body);
    if (req.method === 'POST' && path === '/api/admin/sms') return sms.command(body);
    if (req.method === 'GET' && path === '/api/admin/orders') return fulfillment.list();
    if (req.method === 'POST' && path === '/api/admin/orders/search') return fulfillment.list(body);
    const match = /^\/api\/admin\/orders\/([^/]+)(?:\/(produce|ship|correct-tracking|deliver|contact|hold|resume|reissue|incident))?$/.exec(path);
    if (match && !match[2] && req.method === 'GET') return fulfillment.detail(match[1]);
    if (match?.[2] === 'contact' && req.method === 'POST') return fulfillment.contact(match[1], body, token);
    if (match && match[2] && req.method === 'POST') return fulfillment.advance(match[1], match[2], body);
    if (req.method === 'GET' && path === '/api/admin/inquiries') {
        return { inquiries: inquiries.admin.list().inquiries.map(sms.decorate) };
    }
    const inquiry = /^\/api\/admin\/inquiries\/([^/]+)(?:\/(answer|notify))?$/.exec(path);
    if (inquiry && !inquiry[2] && req.method === 'GET') return { inquiry: sms.decorate(inquiries.admin.detail(inquiry[1]).inquiry) };
    if (inquiry && inquiry[2] && req.method === 'POST') return { inquiry: sms.decorate(inquiries.admin[inquiry[2]](inquiry[1], body).inquiry) };
    throw new HttpError(404, '요청 경로를 확인해 주세요.');
}

async function api(req, res, path, store, auth, origin, tests) {
    if (req.url.includes('?')) throw new HttpError(400, '요청 경로를 확인해 주세요.');
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
        throw new HttpError(403, '같은 사이트에서 요청해 주세요.');
    }
    // Sandbox pages use the existing HttpOnly admin cookie without expanding its path.
    // Raw customer routes on that port must never bypass the admin session check.
    if (tests.access && path.startsWith(sandboxPrefix)) {
        auth.requireSession(sessionToken(req, adminSession));
        path = '/api/' + path.slice(sandboxPrefix.length);
        const entry = /^\/api\/test-orders\/([a-f0-9-]{36})$/.exec(path);
        if (entry && req.method === 'GET') return tests.access(entry[1]);
    } else if (path.startsWith('/api/admin/')) {
        return adminApi(req, res, path, store, auth, origin, tests);
    } else if (tests.access) throw new HttpError(404, '요청 경로를 확인해 주세요.');
    const lookup = tests.access ? sandboxLookup : lookupSession;
    if (req.method === 'POST' && path === '/api/analytics') {
        await screenEvent(await readJson(req)); // Local requests never leave this process.
        return { ok: true };
    }
    if (req.method === 'POST' && (path === '/api/orders' || path === '/api/mock-payment') && !isMockProvider()) {
        throw new HttpError(503, '아직 유료 주문을 받지 않아요.');
    }
    if (req.method === 'POST' && path === '/api/lookup/start') {
        const result = store.lookup.start(await readJson(req), req.socket.remoteAddress);
        return store.sms.paused().some(kind => kind === 'all' || kind === 'otp') ? { ...result, smsDelayed: true } : result;
    }
    if (req.method === 'POST' && path === '/api/lookup/verify') {
        const token = store.lookup.verify(await readJson(req), req.socket.remoteAddress, sessionToken(req));
        setSession(res, token, lookup);
        return { ok: true };
    }
    const reportLifetime = ms => res.setHeader('X-Postcard-Access-Ms', String(Math.max(0, ms)));
    if (req.method === 'GET' && path === '/api/lookup/orders') return store.lookup.orders(sessionToken(req), reportLifetime);
    if (req.method === 'GET' && path === '/api/lookup/inquiry-orders') return store.inquiries.orders(sessionToken(req));
    if (req.method === 'POST' && path === '/api/inquiries') {
        return store.inquiries.createGuest(await readJson(req), req.socket.remoteAddress, origin);
    }
    const enroll = /^\/api\/lookup\/inquiries\/([^/]+)\/notifications$/.exec(path);
    if (req.method === 'POST' && enroll) {
        return store.inquiries.enableNotifications(sessionToken(req), enroll[1], await readJson(req));
    }
    if (path === '/api/lookup/inquiries') {
        const token = sessionToken(req);
        if (req.method === 'GET') return store.inquiries.list(token);
        if (req.method === 'POST') {
            store.lookup.requireSender(token);
            return store.inquiries.create(token, await readJson(req), origin);
        }
    }
    const inquiry = /^\/api\/lookup\/inquiries\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && inquiry) {
        const detail = store.inquiries.detail(sessionToken(req), inquiry[1]);
        return { inquiry: { ...detail.inquiry, analyticsKey: store.inquiryKey(inquiry[1]) } };
    }
    if (req.method === 'POST' && path === '/api/lookup/logout') {
        store.lookup.logout(sessionToken(req));
        setSession(res, null, lookup);
        return { ok: true };
    }
    if (req.method === 'GET' && path === '/api/inbox') return store.inbox();
    if (req.method === 'POST' && path === '/api/inbox/preview') return store.preview(await readJson(req));
    if (req.method === 'POST' && path === '/api/orders') {
        const order = store.create(await readJson(req));
        return { ...order, checkoutUrl: mockPayment.checkoutUrl(order) };
    }
    // Only these owner operations accept a lookup cookie. Never grant payment
    // or recipient privileges just because a customer is signed in.
    const viaLookup = /^\/api\/lookup\/(?:order(?:\/(?:recipient-link-copied|gift-message|save-link))?|address)$/.test(path);
    if (viaLookup) path = path.replace('/lookup/', '/');
    const access = () => viaLookup ? {
        session: sessionToken(req),
        reference: /^Bearer ([a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(req.headers.authorization || '')?.[1] || '',
    } : bearer(req);
    if (req.method === 'GET' && path === '/api/order') return store.order(access(), reportLifetime);
    if (req.method === 'POST' && path === '/api/order/recipient-link-copied') {
        return store.markRecipientLinkCopied(access(), await readJson(req));
    }
    if (req.method === 'POST' && path === '/api/order/gift-message') return store.saveGiftMessage(access(), await readJson(req));
    if (req.method === 'GET' && path === '/api/gift-address') return store.giftAddress(bearer(req));
    if (req.method === 'POST' && path === '/api/order/save-link') return store.saveLink(access(), await readJson(req));
    if (req.method === 'GET' && path === '/api/address') return store.address(access());
    if (req.method === 'POST' && path === '/api/address') return store.registerAddress(access(), await readJson(req));
    if (req.method === 'POST' && path === '/api/mock-payment') return store.applyPaymentResult(bearer(req), mockPayment.result(await readJson(req)));
    throw new HttpError(404, '요청 경로를 확인해 주세요.');
}

const requestLimits = { requestTimeout: 15000, headersTimeout: 10000 };

function localHeaders(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function respondToError(res, error) {
    if (res.headersSent || res.destroyed) return res.destroy();
    if (!(error instanceof HttpError)) console.error('Local mock request failed.');
    json(res, error instanceof HttpError ? error.status : 500,
        { error: error instanceof HttpError ? error.message : '요청을 처리하지 못했어요.' });
}

function listen(server, host, port) {
    return new Promise((ready, reject) => {
        server.once('error', reject);
        server.listen({ host, port }, () => {
            server.off('error', reject);
            ready(server.address().port);
        });
    });
}

function stop(server) {
    return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    });
}

export function start(options) {
    return startShop(options);
}

async function startShop({ host = '0.0.0.0', port = 8000, filename = resolve(project, '.postcard-local/orders.sqlite'),
    roots = [resolve(project, 'dist-dev'), resolve(project, 'dist')], shareOrigin, smsFrom = null, adminPassword, clock = Date.now } = {}, parent) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    const store = openStore(filename, clock, smsFrom);
    const auth = parent?.auth ?? adminAuth(adminPassword, clock);
    const tests = parent ? testSamples(store) : testOrders(() => startShop({
        host: host === '::1' || host === '::' ? '::1' : '127.0.0.1',
        port: 0, filename: ':memory:', roots, clock,
    }, { auth, port: server.address().port }));
    let policy;
    let helperPolicy;
    const helper = createServer(requestLimits, async (req, res) => {
        localHeaders(res);
        try {
            if (!helperPolicy) throw new HttpError(503, '서버를 시작하고 있어요.');
            const { origin } = helperPolicy.check(req);
            await servePostcode(req, res, routePath(req.url), roots, origin, atPort(origin, server.address().port));
        } catch (error) {
            respondToError(res, error);
        }
    });
    const server = createServer(requestLimits, async (req, res) => {
        localHeaders(res);
        try {
            if (!policy) throw new HttpError(503, '서버를 시작하고 있어요.');
            const context = policy.check(req);
            if (parent) {
                if (!context.local) throw new HttpError(403, '로컬 테스트는 이 Mac에서만 열 수 있어요.');
                context.sandboxAdmin = atPort(context.origin, parent.port);
            }
            const path = routePath(req.url);
            const inboxPath = /^\/(?:api\/)?inbox(?:\/|$)/.test(path);
            if (inboxPath && !context.local) throw new HttpError(403, '테스트 수신함은 이 Mac에서만 열 수 있어요.');
            if (/^\/(?:api\/)?admin(?:\/|$)/.test(path) && !context.local) {
                throw new HttpError(403, '관리자 화면은 이 Mac에서만 열 수 있어요.');
            }
            if (path.startsWith('/api/')) json(res, 200, await api(req, res, path, store, auth, context.origin, tests));
            else if (req.method === 'GET' || req.method === 'HEAD') await servePublic(req, res, path, context, roots);
            else throw new HttpError(405, '지원하지 않는 요청이에요.');
        } catch (error) {
            respondToError(res, error);
        }
    });
    try {
        const mainPort = await listen(server, host, port);
        // Sandbox addresses use manual entry and never load the external postcode SDK.
        const helperPort = parent ? undefined : await listen(helper, host, 0);
        if (helperPort) helperPolicy = networkPolicy(helperPort, host);
        policy = networkPolicy(mainPort, host, shareOrigin, helperPort);
    } catch (error) {
        await Promise.all([stop(helper), stop(server)]);
        store.close();
        throw error;
    }
    let closing;
    return {
        port: server.address().port, share: policy.share,
        ...(parent && { seed: tests.seed }),
        close() {
            closing ??= Promise.all([stop(helper), stop(server)]).then(() => tests.close?.()).finally(() => store.close());
            return closing;
        },
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.umask(0o077);
    try {
        const app = await start({
            host: process.env.HOST || '0.0.0.0', port: Number(process.env.PORT || 8000),
            adminPassword: cliAdminPassword(resolve(project, '.postcard-local/admin-password'), process.env.POSTCARD_ADMIN_PASSWORD),
            smsFrom: process.env.POSTCARD_SMS_FROM || null,
            filename: process.env.POSTCARD_DB || undefined, shareOrigin: process.env.POSTCARD_SHARE_ORIGIN || undefined,
        });
        console.log('Local mock server listening on port ' + app.port + (app.share ? ' · LAN ' + app.share : ''));
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
    } catch (error) {
        console.error(error.code === 'EADDRINUSE' ? 'Local mock port is already in use.' :
            'Local mock startup failed. Check the host, port, LAN share origin and database path.');
        process.exitCode = 1;
    }
}

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

export const PUBLIC_ORIGIN = 'https://orangepostcard.vercel.app';
const host = '127.0.0.1';
const maxBytes = 8192;
const digest = value => createHash('sha256').update(value).digest();
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const routes = {
    GET: new Set(['lookup/order', 'lookup/address', 'order', 'address', 'gift-address', 'lookup/orders', 'lookup/inquiries', 'lookup/inquiry-orders',
        'admin/orders', 'admin/inquiries']),
    POST: new Set(['lookup/address', 'lookup/order/save-link', 'lookup/order/gift-message', 'lookup/order/recipient-link-copied',
        'orders', 'mock-payment', 'address', 'order/save-link', 'order/gift-message', 'order/recipient-link-copied',
        'lookup/start', 'lookup/verify', 'lookup/logout', 'lookup/inquiries', 'admin/login', 'admin/logout']),
};
const detail = new RegExp('^(?:lookup/inquiries|admin/(?:orders|inquiries))/' + uuid + '$');
const transition = new RegExp('^admin/(?:orders/' + uuid + '/(?:produce|ship)|inquiries/' + uuid + '/(?:answer|notify))$');

function allowed(method, path) {
    if (!path.startsWith('/api/')) return false;
    const route = path.slice(5);
    return routes[method]?.has(route) || (method === 'GET' && detail.test(route)) || (method === 'POST' && transition.test(route));
}

function mobile(value) {
    if (typeof value !== 'string') return null;
    const digits = value.replace(/[ -]/g, '').replace(/^\+8210/, '010');
    return /^010\d{8}$/.test(digits) ? digits : null;
}

class RequestError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

async function readBody(req) {
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
        throw new RequestError(415, 'JSON 형식으로 요청해 주세요.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBytes) {
            req.resume();
            throw new RequestError(413, '요청이 너무 커요.');
        }
        chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    try { return { bytes, json: JSON.parse(bytes.toString('utf8')) }; }
    catch { throw new RequestError(400, '요청 형식을 확인해 주세요.'); }
}

function sessionName(path) {
    if (path.startsWith('/api/admin/')) return 'postcard_admin';
    if (path.startsWith('/api/lookup/')) return 'postcard_lookup';
}

export async function startMacPreview({ bridgeToken, publicOrigin, testTo, port = 8124, backendPort = 8000 }) {
    const testPhone = mobile(testTo);
    if (publicOrigin !== PUBLIC_ORIGIN || !testPhone || typeof bridgeToken !== 'string' || !/^[!-~]+$/.test(bridgeToken)) {
        throw new Error('브리지 토큰, 운영 주소, 테스트 번호 설정을 확인해 주세요.');
    }
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error('백엔드 포트를 확인해 주세요.');
    const expected = digest(bridgeToken);
    const backend = 'http://' + host + ':' + backendPort;
    // The backend permits one active challenge per phone. Accept only a challenge issued through this bridge.
    let activeChallengeId;
    const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        try {
            const supplied = req.headers['x-postcard-bridge'];
            if (typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), expected)) {
                throw new RequestError(401, '브리지 인증이 필요해요.');
            }
            const path = req.url;
            if (!allowed(req.method, path)) throw new RequestError(404, '요청 경로를 확인해 주세요.');
            if (((req.method === 'POST' || req.headers.origin !== undefined) && req.headers.origin !== publicOrigin) ||
                (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) {
                throw new RequestError(403, '같은 사이트에서 요청해 주세요.');
            }
            const headers = { Accept: 'application/json' };
            const name = sessionName(path);
            if (name) {
                const cookie = (req.headers.cookie || '').split(';').map(part => part.trim())
                    .find(part => part.startsWith(name + '=') && /^[0-9a-f]{64}$/.test(part.slice(name.length + 1)));
                if (cookie) headers.Cookie = cookie;
            }
            if ((!name && /^Bearer [0-9a-f]{64}$/.test(req.headers.authorization || '')) ||
                (name === 'postcard_lookup' && new RegExp('^Bearer (?:[a-f0-9]{64}|' + uuid + ')$').test(req.headers.authorization || ''))) {
                headers.Authorization = req.headers.authorization;
            }
            let body;
            if (req.method === 'POST') {
                const input = await readBody(req);
                const checksSender = path === '/api/orders' || path === '/api/lookup/start';
                if (checksSender && mobile(input.json?.senderPhone) !== testPhone) {
                    throw new RequestError(403, '리허설용 전화번호를 확인해 주세요.');
                }
                if (path === '/api/lookup/verify' && (!activeChallengeId || input.json?.challengeId !== activeChallengeId)) {
                    throw new RequestError(401, '이 화면에서 인증번호를 다시 요청해 주세요.');
                }
                headers.Origin = backend;
                headers['Content-Type'] = 'application/json';
                body = input.bytes;
            }
            const upstream = await fetch(backend + path, {
                method: req.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10000),
            });
            if (!/^application\/json(?:;|$)/i.test(upstream.headers.get('content-type') || '')) {
                await upstream.body?.cancel();
                throw new Error('Unexpected upstream response');
            }
            res.statusCode = upstream.status;
            if (name) {
                const cookie = upstream.headers.getSetCookie().find(value => value.startsWith(name + '='));
                if (cookie) res.setHeader('Set-Cookie', cookie + '; Secure');
            }
            if (upstream.ok && (path === '/api/orders' || path === '/api/lookup/start')) {
                const value = await upstream.json();
                if (path === '/api/orders') {
                    if (!/^\/(?:pay|complete)\/$/.test(value.checkoutUrl)) throw new Error('Invalid checkout path');
                    value.checkoutUrl = publicOrigin + value.checkoutUrl;
                } else {
                    if (!/^[0-9a-f]{48}$/.test(value.challengeId)) throw new Error('Invalid challenge');
                    activeChallengeId = value.challengeId;
                }
                res.end(JSON.stringify(value));
            } else {
                await pipeline(Readable.fromWeb(upstream.body), res);
            }
        } catch (error) {
            if (res.headersSent || res.destroyed) return res.destroy();
            res.removeHeader('Set-Cookie');
            res.statusCode = error instanceof RequestError ? error.status : 502;
            res.end(JSON.stringify({ error: error instanceof RequestError ? error.message : 'Mac 주문 서버에 연결할 수 없어요.' }));
        }
    });
    await new Promise((ready, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); ready(); });
    });
    return { port: server.address().port, close() {
        return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const app = await startMacPreview({ bridgeToken: process.env.POSTCARD_BRIDGE_TOKEN,
            publicOrigin: process.env.POSTCARD_PUBLIC_ORIGIN, testTo: process.env.POSTCARD_SMS_TEST_TO });
        console.log('Mac 주문 브리지가 127.0.0.1:' + app.port + '에서 대기 중입니다.');
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
    } catch (error) {
        console.error(error.code === 'EADDRINUSE' ? '브리지 포트가 사용 중입니다.' : '브리지 설정과 시작 상태를 확인해 주세요.');
        process.exitCode = 1;
    }
}

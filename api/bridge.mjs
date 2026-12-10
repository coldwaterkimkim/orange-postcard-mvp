const site = 'https://orangepostcard.vercel.app';
const readCookies = new Set(['postcard_lookup', 'postcard_admin']);

export default async function bridge(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    const fail = (status, error) => res.status(status).json({ error });
    if (req.headers.host === 'orangepostcard-postcode.vercel.app') return fail(404, '페이지를 찾을 수 없어요.');
    const { route } = req.query;
    if (typeof route !== 'string' || !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(route) ||
        route === 'bridge' || route.split('/')[0] === 'inbox') return fail(404, '페이지를 찾을 수 없어요.');
    if (!['GET', 'POST'].includes(req.method)) return fail(405, '지원하지 않는 요청이에요.');
    if ((req.headers.origin && req.headers.origin !== site) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
        return fail(403, '같은 사이트에서 다시 시도해 주세요.');
    }
    const origin = process.env.POSTCARD_BRIDGE_ORIGIN;
    const token = process.env.POSTCARD_BRIDGE_TOKEN;
    if (!origin || !token) return fail(503, '주문 서버에 연결할 수 없어요.');
    const headers = { 'x-postcard-bridge': token, origin: site };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    const cookies = (req.headers.cookie || '').split(';').map(part => part.trim())
        .filter(part => readCookies.has(part.split('=')[0]));
    if (cookies.length) headers.cookie = cookies.join('; ');
    let body;
    if (req.method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return fail(415, 'JSON 형식으로 요청해 주세요.');
        headers['content-type'] = 'application/json';
        body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
        if (Buffer.byteLength(body) > 8192) return fail(413, '입력 내용이 너무 길어요.');
    }
    try {
        const upstream = await fetch(new URL('/api/' + route, origin), {
            method: req.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10000),
        });
        if (!upstream.headers.get('content-type')?.includes('application/json')) return fail(503, 'Mac 주문 서버에 연결할 수 없어요.');
        const session = upstream.headers.getSetCookie();
        if (session.length) res.setHeader('Set-Cookie', session);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.status(upstream.status).send(await upstream.text());
    } catch {
        return fail(503, 'Mac 주문 서버에 연결할 수 없어요. 잠시 뒤 다시 시도해 주세요.');
    }
}

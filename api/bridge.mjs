import analytics from './analytics.mjs';
import { checkoutAnalytics, addressAnalytics } from '../server/analytics.mjs';
import { shipmentInput } from '../server/shipments.mjs';
import { queueInput, incidentInput } from '../server/fulfillment-ops.mjs';
import { fields, giftMessageInput, guestInquiryInput, HttpError, inquiryInput, inquiryReplyInput, lookupInput, orderInput } from '../server/input.mjs';
import { isMockProvider, salesIssues } from '../server/sales-policy.mjs';
import { merchant, startPayapp, verifyFeedback } from '../server/payapp.mjs';

import { opsFilter } from '../server/operations.mjs';
import { smsCommand } from '../server/sms-control.mjs';

const site = 'https://orangepostcard.vercel.app';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const gets = new Set(['lookup/order','lookup/address','order','address','gift-address','lookup/orders','lookup/inquiry-orders','lookup/inquiries','admin/orders','admin/inquiries']);
const posts = new Set(['lookup/address','lookup/order/save-link','lookup/order/recipient-link-copied','lookup/order/gift-message','orders','mock-payment','address','order/save-link','order/recipient-link-copied','order/gift-message','inquiries','lookup/start','lookup/verify','lookup/logout','lookup/inquiries','admin/login','admin/logout']);
gets.add('admin/operations');
posts.add('admin/operations');
posts.add('admin/sms');
posts.add('admin/orders/search');
posts.add('payapp/start');
const detail = new RegExp('^(?:lookup/inquiries|admin/(?:orders|inquiries))/' + uuid + '$');
const action = new RegExp('^admin/(?:orders/' + uuid + '/(?:produce|ship|correct-tracking|deliver|contact|hold|resume|reissue|incident)|inquiries/' + uuid + '/(?:answer|notify))$');
const enroll = new RegExp('^lookup/inquiries/' + uuid + '/notifications$');
const token = /^[a-f0-9]{64}$/;
const sessions = {
    lookup: {name:'postcard_lookup', path:'/api/lookup', seconds:1800},
    admin: {name:'postcard_admin', path:'/api/admin', seconds:3600},
};

function payloadFor(route, body) {
    if (route.startsWith('lookup/order/') || route === 'lookup/address') route = route.slice('lookup/'.length);
    if (route === 'admin/operations') return opsFilter(body);
    if (route === 'admin/sms') return smsCommand(body);
    if (route === 'orders') {
        const { analytics, ...order } = body ?? {};
        return { ...orderInput(order), analytics: checkoutAnalytics(analytics) };
    }
    if (route === 'admin/orders/search') return queueInput(body);
    const shipment = route.match(/\/(ship|correct-tracking|deliver)$/);
    if (shipment) return shipmentInput(shipment[1], body);
    if (route.endsWith('/incident')) return incidentInput(body);
    if (route === 'lookup/start') return lookupInput(body);
    if (route === 'lookup/inquiries') return inquiryInput(body);
    if (route === 'inquiries') return guestInquiryInput(body);
    if (route === 'order/gift-message') return giftMessageInput(body);
    if (route.endsWith('/answer')) return {body: inquiryReplyInput(body)};
    if (route === 'address') {
        fields(body, ['postcode','baseAddress','detailAddress','addressRevision','submissionId','analytics']);
        addressAnalytics(body.analytics);
    }
    else if (route === 'mock-payment') fields(body,['outcome']);
    else if (route.endsWith('/reissue')) fields(body,['addressRevision','mode']);
    else if (route === 'order/recipient-link-copied' || /\/(hold|resume|produce)$/.test(route)) fields(body,['addressRevision']);
    else if (route.endsWith('/contact')) fields(body,['party']);
    else if (route === 'admin/login') fields(body,['password']);
    else if (route === 'lookup/verify') fields(body,['challengeId','code']);
    else fields(body,[]);
    return body;
}

async function rpc(req, route, payload, bearer = null, session = null) {
    const { POSTCARD_SUPABASE_URL:url, POSTCARD_SUPABASE_PUBLISHABLE_KEY:key, POSTCARD_BRIDGE_TOKEN:priv } = process.env;
    if (!priv || !key || !url) throw Error('Missing order server configuration');
    const response = await fetch(new URL('/rest/v1/rpc/postcard_request',url),{
        method:'POST', headers:{apikey:key,'Content-Type':'application/json'}, redirect:'error', signal:AbortSignal.timeout(12000),
        body:JSON.stringify({p_bridge:priv,p_method:req.method,p_route:'/api/'+route,p_payload:payload,
            p_bearer:bearer,p_session:session,
            p_peer:String(req.headers['x-vercel-forwarded-for'] || 'public-preview').split(',')[0].trim().slice(0,100)})
    });
    if (!response.ok) throw Error('Unavailable order service');
    return response.json();
}

// Only this route accepts a third-party form. No cookies, browser-provided
// status or unverified provider data can authorize an order transition.
async function feedback(req, res) {
    const reply = code => {
        res.setHeader('Content-Type','text/plain; charset=utf-8');
        return res.status(code).end(code === 200 ? 'SUCCESS' : 'FAIL');
    };
    if (req.method !== 'POST') return reply(405);
    if (req.headers.host !== new URL(site).host || process.env.VERCEL_ENV !== 'production') return reply(403);
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return reply(415);
    if (Number(req.headers['content-length']) > 32768) return reply(413);
    // Honor late receipts even while new sales have been stopped.
    const account = merchant();
    if (!account) return reply(503);
    let receipt;
    try { receipt = verifyFeedback(account, req.body); } catch { return reply(400); }
    try {
        const result = await rpc(req, 'payapp/notify', receipt);
        return reply(result?.ok === true ? 200 : 409);
    } catch { return reply(503); }
}

export default async function bridge(req, res) {
    res.setHeader('Cache-Control','private, no-store');
    const fail = (code,error) => res.status(code).json({error});
    const route = req.query.route;
    if (typeof route !== 'string' || req.headers.host === 'orangepostcard-postcode.vercel.app') return fail(404,'페이지를 찾을 수 없어요.');
    if (route === 'analytics') return analytics(req, res);
    if (route === 'payapp/feedback') return feedback(req, res);
    // PayApp's skip_cstpage can POST the buyer back to us. Never forward
    // provider form fields, reflect a destination or mutate an order here.
    if (route === 'payapp/return') {
        if (req.method !== 'GET' && req.method !== 'POST') return fail(405,'지원하지 않는 요청이에요.');
        res.setHeader('Referrer-Policy','no-referrer');
        res.setHeader('Location','/pay/?return=1');
        return res.status(303).end();
    }
    if (req.method !== 'GET' && req.method !== 'POST') return fail(405,'지원하지 않는 요청이에요.');
    const isPost = req.method === 'POST';
    if (!(isPost ? posts.has(route) || action.test(route) || enroll.test(route) : gets.has(route) || detail.test(route))) return fail(404,'페이지를 찾을 수 없어요.');
    if ((req.headers.origin && req.headers.origin !== site) ||
        (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) {
        return fail(403,'같은 사이트에서 다시 시도해 주세요.');
    }
    const paid = !isMockProvider();
    if (isPost && ['orders', 'mock-payment', 'payapp/start'].includes(route)) {
        const disallowed = paid
            ? route === 'mock-payment' || salesIssues().length > 0 || process.env.VERCEL_ENV !== 'production' ||
                req.headers.host !== new URL(site).host || req.headers.origin !== site
            : route === 'payapp/start';
        if (disallowed) return fail(503, '아직 유료 주문을 받지 않아요.');
    }
    let payload = {};
    if (isPost) {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return fail(415,'JSON 형식으로 요청해 주세요.');
        try {
            const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
            if (Buffer.byteLength(raw)>8192) return fail(413,'입력 내용이 너무 길어요.');
            payload = payloadFor(route,JSON.parse(raw));
        } catch (err) { return fail(400, err instanceof HttpError ? err.message : '요청 형식을 확인해 주세요.'); }
    }
    const session = route.startsWith('lookup/') ? sessions.lookup : route.startsWith('admin/') ? sessions.admin : null;
    const cookie = session && (req.headers.cookie || '').split(';').map(s=>s.trim()).find(s=>s.startsWith(session.name+'='))?.slice(session.name.length+1);
    const reference = (req.headers.authorization || '').match(/^Bearer ([a-f0-9-]+)$/)?.[1];
    const bearer = token.test(reference) || (route.startsWith('lookup/') && new RegExp('^' + uuid + '$').test(reference))
        ? reference : null;
    try {
        if (route === 'payapp/start' && !bearer) return fail(401,'주문을 다시 확인해 주세요.');
        const result = route === 'payapp/start'
            ? await startPayapp(merchant(), bearer, (action, data) => rpc(req,'payapp/'+action,data,bearer))
            : await rpc(req, paid && route === 'orders' ? 'payapp/orders' : route, payload, bearer,
                cookie && token.test(cookie) ? cookie : null);
        if (result.__error) return fail(result.__error,result.message);
        if (Object.hasOwn(result,'__accessMs')) {
            res.setHeader('X-Postcard-Access-Ms', String(result.__accessMs));
            delete result.__accessMs;
        }
        if (Object.hasOwn(result,'__session')) {
            if (!session || (result.__session !== null && !token.test(result.__session))) throw Error('Invalid session');
            res.setHeader('Set-Cookie',session.name+'='+(result.__session || '')+'; Path='+session.path+
                '; HttpOnly; SameSite=Strict; Secure; Max-Age='+(result.__session ? session.seconds : 0));
            delete result.__session;
        }
        if (route === 'orders') {
            if (!/^\/(?:pay|complete)\/$/.test(result.checkoutUrl) || !token.test(result.ownerToken)) throw Error('Invalid checkout path');
            result.checkoutUrl = site+result.checkoutUrl;
        }
        return res.status(200).json(result);
    } catch { return fail(503,'주문 서버에 연결할 수 없어요. 잠시 뒤 다시 시도해 주세요.'); }
}

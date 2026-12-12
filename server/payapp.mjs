import { createHash, timingSafeEqual } from 'node:crypto';
import { PREVIEW_APP_ORIGIN as origin } from '../mock/preview-origins.mjs';

const amount = 3900;
const id = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const merchantNumber = /^\d{1,64}$/;
const endpoint = 'https://api.payapp.kr/oapi/v2';

export function merchant(env = process.env) {
    const { PAYAPP_USERID: user, PAYAPP_LINKKEY: key, PAYAPP_LINKVAL: value, PAYAPP_REQUESTKEY: secret } = env;
    if (![user, key, value, secret].every(v => typeof v === 'string' && v.trim() && v.trim() === v)) return null;
    return { user, key, value, secret };
}

function digest(account, stamp) {
    return createHash('sha256').update(account.user + stamp + account.secret).digest('hex');
}
function equal(a, b) {
    if (typeof a !== 'string') return false;
    const input = Buffer.from(a), expected = Buffer.from(b);
    return input.length === expected.length && timingSafeEqual(input, expected);
}

// Parse only fields covered by our protocol. A provider may add other fields.
// Vercel can supply an already parsed form, or the raw form-urlencoded body.
function form(raw, keys) {
    if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
    if (typeof raw === 'string') {
        if (Buffer.byteLength(raw) > 32768) throw Error('Invalid form');
        const params = new URLSearchParams(raw);
        raw = Object.fromEntries(keys.map(k => {
            const entries = params.getAll(k);
            if (entries.length > 1) throw Error('Duplicate form field');
            return [k, entries[0]];
        }));
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid form');
    const result = {};
    for (const k of keys) {
        const field = Object.hasOwn(raw, k) ? raw[k] : undefined;
        if (field !== undefined && (typeof field !== 'string' || field.length > 4096)) throw Error('Invalid field');
        result[k] = field;
    }
    return result;
}

// The documented legacy REST example returns an http URL. Only upgrade it,
// never perform an http request, and never use an arbitrary redirect origin.
export function paymentUrl(value, ownerToken) {
    if (typeof value !== 'string' || value.length > 2048 ||
        !/^https?:\/\//i.test(value) || /[\s\\\u0000-\u001f]/.test(value)) throw Error('Invalid payment URL');
    const url = new URL(value);
    if (url.port || url.username || url.password ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*payapp\.kr$/.test(url.hostname) ||
        decodeURIComponent(url.href).toLowerCase().includes(ownerToken)) throw Error('Invalid payment destination');
    url.protocol = 'https:';
    return url.href;
}

// Called exclusively by the authenticated order bridge. A lost response
// may mean a payable link already exists. Never issue another one on timeout.
export async function startPayapp(account, ownerToken, rpc, send = fetch) {
    const reservation = await rpc('begin', {});
    if (reservation.__error) return reservation;
    if (reservation.action === 'paid' || reservation.action === 'pending') return { status: reservation.action };
    const ready = payUrl => ({ status: 'ready', payUrl: paymentUrl(payUrl, ownerToken) });
    if (reservation.action === 'reuse') return ready(reservation.payUrl);
    const { attemptId, phone } = reservation;
    if (reservation.action !== 'request' || !id.test(attemptId) || reservation.amount !== amount ||
        !/^010\d{8}$/.test(phone)) throw Error('Invalid reservation');
    // KST is UTC+09 year-round. No owner token, draft, name, recipient or address goes to the PG.
    const requestdate = new Date(Date.now() + 9 * 3600000).toISOString().slice(0,19).replace(/\D/g,'');
    const params = new URLSearchParams({
        cmd:'payrequest', userid:account.user, requestdate, hash:digest(account, requestdate),
        goodname:'오렌지포스트카드 엽서 1장', price:String(amount), recvphone:phone,
        reqaddr:'0', smsuse:'n', checkretry:'y', skip_cstpage:'y', var1:attemptId,
        feedbackurl:origin + '/api/payapp/feedback', returnurl:origin + '/api/payapp/return',
    });
    const response = await send(endpoint, {
        method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'},
        body:params.toString(), redirect:'error', signal:AbortSignal.timeout(8500),
    });
    if (!response.ok) throw Error('Unconfirmed provider response');
    const reply = form(await response.text(), ['state','mul_no','payurl']);
    if (reply.state === '0' && !reply.mul_no && !reply.payurl) {
        const result = await rpc('fail', { attemptId });
        if (!result.ok) throw Error('Unconfirmed rejection');
        return { status: 'failed' };
    }
    if (reply.state !== '1' || !merchantNumber.test(reply.mul_no)) throw Error('Unconfirmed payment');
    const result = ready(reply.payurl);
    const bound = await rpc('bind', { attemptId, mulNo:reply.mul_no, payUrl:result.payUrl });
    if (!bound.ok) throw Error('Unconfirmed binding');
    return result;
}

export function verifyFeedback(account, raw) {
    const data = form(raw, ['userid','linkkey','linkval','hash','responsedate','price','pay_state','var1','mul_no','orig_mul_no']);
    const stamp = data.responsedate;
    if (!/^\d{14}$/.test(stamp) || !equal(data.userid,account.user) ||
        !equal(data.linkkey,account.key) || !equal(data.linkval,account.value) ||
        !equal(data.hash?.toLowerCase(),digest(account, stamp))) throw Error('Unverified payment');
    // A retry may carry the original response date. The database serializes
    // each attempt and deduplicates receipts even after cancellation.
    if (data.price !== String(amount) || !id.test(data.var1) || !merchantNumber.test(data.mul_no) ||
        !['1','4','8','9','10','16','31','32','64'].includes(data.pay_state) ||
        (data.orig_mul_no && data.orig_mul_no !== '0' && data.orig_mul_no !== data.mul_no)) {
        throw Error('Payment needs reconciliation');
    }
    return { attemptId:data.var1, mulNo:data.mul_no, price:amount, state:Number(data.pay_state) };
}

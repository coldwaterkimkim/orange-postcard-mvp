import { validReference } from './order-access.js';
import { externalHandoff } from './handoff.mjs';
import { analysisId, campaignFields, handoffFields, pickFields, sanitizeEvent } from './analytics-schema.mjs';

const key = 'postcard.metrics.';
const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const page = location.pathname.replace(/index\.html$/, '');
const recipient = ['/address/', '/gift-address/'].includes(page);
const ua = navigator.userAgent;
const environment = document.querySelector('meta[name="postcard-analytics"]')?.content;
// The external browser briefly loads the forwarded home URL before replacing
// it with /write/. That redirect isn't another ad landing or a CTA impression.
const transfer = (page === '/' || page === '/write/') ? externalHandoff(new URL(location.href)) : null;
const allowed = !(page === '/' && transfer) && ['/', '/write/', '/pay/', '/complete/', '/address/', '/gift-address/', '/my-postcards/', '/inquiries/'].includes(page) &&
    !/bot\b|spider|crawler|kakao(?:talk|story)[ -]?scrap|facebookexternalhit|preview\/|slurp/i.test(ua) &&
    !navigator.globalPrivacyControl &&
    (environment === 'test' || (environment === 'production' && location.protocol === 'https:' && !local &&
        document.querySelector('meta[name="postcard-runtime"]')?.content === 'cloud' && !navigator.webdriver));
const traffic = navigator.webdriver ? 'automation' : environment === 'test' ? 'internal' : 'customer';

function read(name, persistent = false) {
    try { return (persistent ? localStorage : sessionStorage).getItem(key + name); } catch { return null; }
}
function save(name, value, persistent = false) {
    try {
        const store = persistent ? localStorage : sessionStorage;
        if (value == null) store.removeItem(key + name);
        else store.setItem(key + name, value);
    } catch { /* Optional even for checkout. */ }
}
function randomId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}
function device() {
    const ipad = /iPad/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const os = ipad || /iPhone|iPod/i.test(ua) ? 'ios' : /Android/i.test(ua) ? 'android' :
        /Mac OS/i.test(ua) ? 'macos' : /Windows/.test(ua) ? 'windows' : 'other';
    const browser_context = /Instagram/i.test(ua) ? 'instagram' : /FBAN|FBAV/i.test(ua) ? 'facebook' :
        /KAKAOTALK/i.test(ua) ? 'kakao' : /Chrome|CriOS/i.test(ua) ? 'chrome' : /Safari/i.test(ua) ? 'safari' : 'other';
    const device_type = ipad || (/Android/i.test(ua) && !/Mobile/.test(ua)) ? 'tablet' :
        /Mobile|iPhone|Android/i.test(ua) ? 'mobile' : 'desktop';
    return { os, browser_context, device_type };
}
function campaign() {
    if (page !== '/' && page !== '/write/') return {};
    const query = new URLSearchParams(location.search);
    const values = {};
    for (const field of Object.keys(campaignFields)) {
        const alternate = { campaign_id: 'campaignid', ad_id: 'adid', adset_id: 'adsetid' }[field];
        const value = query.get(field) ?? (alternate && query.get(alternate));
        if (value) values[field] = value.toLowerCase();
    }
    return pickFields(campaignFields, values);
}

const currentCampaign = campaign();
const deviceInfo = device();
const initialFragment = Boolean(location.hash && location.hash !== '#new');
const via = new URLSearchParams(location.search).get('via');
// Only the fixed channel label is public. Never pass a locator, URL or its hash to analytics.
const sms = (page === '/my-postcards/' && location.hash.startsWith('#r=') && validReference(location.hash.slice(3))) ||
    (via === 'sms' && initialFragment && (page === '/complete/' || page === '/inquiries/'));
const menu = allowed && read('menu') === page;
const fromList = new URLSearchParams(location.search).get('from') === 'my-postcards';
export const entrySource = recipient ? 'share' : sms ? 'sms' : menu ? 'menu' : fromList ? 'list' :
    page === '/inquiries/' && new URLSearchParams(location.search).has('order') ? 'order' :
    currentCampaign.ad_id || currentCampaign.campaign_id || /^(paid|cpc|cpm)/.test(currentCampaign.utm_medium) ? 'ad' :
    currentCampaign.utm_source || deviceInfo.browser_context === 'instagram' ? 'social' : 'direct';
const seen = new Set();
let session;
function identity() {
    if (!allowed) return;
    if (session) return session;
    // A shared link is a separate role, even if the writer opens it in the same tab.
    const role = recipient ? 'link.' : 'visitor.';
    const prior = read(role + 'distinct', true);
    const distinct_id = analysisId(prior) ? prior : randomId();
    const previous = read(role + 'visit');
    const journey = read(role + 'journey');
    const returning = analysisId(previous) ? read(role + 'returning') === '1' : analysisId(prior);
    const visit_id = analysisId(previous) ? previous : randomId();
    save(role + 'returning', returning ? '1' : '0');
    const journey_id = analysisId(journey) ? journey : randomId();
    save(role + 'distinct', distinct_id, true);
    save(role + 'visit', visit_id);
    save(role + 'journey', journey_id);
    save('menu', null);
    const handoff = Number(read('handoffUntil')) > Date.now() ? read('handoff') : null;
    session = { ids: { visit_id, journey_id, distinct_id }, returning,
        handoff: !recipient && analysisId(handoff) ? handoff : undefined };
    return session;
}

export function checkoutAnalytics() {
    try { return identity()?.ids; } catch { return undefined; }
}

export function track(event, data = {}) {
    try {
        const state = identity();
        if (!state) return;
        if ((recipient || page === '/complete/') && !analysisId(data.order_key) && event !== 'validation_failed') return;
        const { distinct_id, journey_id, visit_id } = state.ids;
        const properties = sanitizeEvent(event, {
            ...data, journey_id, visit_id, page, environment, ...deviceInfo, traffic_type: traffic,
            entry_source: entrySource, occurred_at: new Date().toISOString(),
            handoff_id: data.handoff_id ?? state.handoff,
            cta_position: data.cta_position ?? (!recipient ? read('cta') : undefined),
        });
        if (!properties) return;
        const body = JSON.stringify({ event, properties, distinct_id, uuid: randomId() });
        // No cookies, URLs, SDK enrichment or third-party connection. Never await this on the UI path.
        // WebKit sends Origin: null with same-origin mode + no-referrer.
        // Pin the URL to this origin and use CORS mode to retain the Origin header.
        void fetch(new URL('/api/analytics', location.origin), {
            method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
            headers: { 'Content-Type': 'application/json' }, body, keepalive: true, mode: 'cors',
        }).catch(() => {});
    } catch { /* Analytics failures must never interrupt a purchase. */ }
}

export function once(event, data = {}, scope = '') {
    const id = checkoutAnalytics()?.visit_id;
    if (!id) return;
    const tag = id + '.' + event + '.' + scope;
    if (seen.has(tag)) return;
    seen.add(tag);
    if (read(tag)) return;
    save(tag, '1');
    track(event, data);
}

export function whenVisible(callback) {
    function show() {
        if (document.visibilityState !== 'visible' || document.prerendering) return;
        document.removeEventListener('visibilitychange', show);
        callback();
    }
    document.addEventListener('visibilitychange', show);
    show();
    return () => document.removeEventListener('visibilitychange', show);
}

export function trackEntry() {
    if (page === '/') {
        track('landing_viewed', { ...currentCampaign, returning: session?.returning });
    } else if (page === '/my-postcards/') {
        once('my_postcards_viewed', { source: entrySource });
        if (sms) track('sms_link_opened', { message_kind: via === 'arrival' ? 'arrival' : 'order' });
    } else if (page === '/inquiries/') {
        if (sms) once('sms_link_opened', { message_kind: 'reply' }, 'reply');
        track('inquiry_page_viewed', { source: initialFragment && !menu && !sms ? 'unknown' : entrySource });
    }
}

export function selectCta(position, section) {
    if (!allowed) return;
    save('cta', position);
    track('write_cta_clicked', { position, section });
}

export function selectMenu(destination) {
    if (!allowed) return;
    save('menu', '/' + destination + '/');
    track('menu_item_clicked', { destination });
}

export function writeEntry(restored, retry) {
    // React can mount before the first visible frame confirms the external arrival.
    const entry = retry ? 'retry' : (transfer || session?.handoff) ? 'handoff' : read('cta') ? 'cta' : 'direct';
    track('write_page_viewed', { ...currentCampaign, ...transfer, restored, entry });
}

function journey({ detail }) {
    const name = detail?.name;
    if (typeof name !== 'string' || !Object.hasOwn(handoffFields, name)) return;
    // The experience module owns handoff validation. Its event cannot supply other
    // common metadata, arbitrary events, URLs or checkout IDs.
    const data = pickFields(handoffFields[name], detail.properties || {});
    if (name === 'external_browser_arrived') {
        if (page !== '/write/' || !data.handoff_id || document.hidden ||
            !['safari', 'chrome'].includes(deviceInfo.browser_context)) return;
    } else {
        if (page !== '/' || deviceInfo.browser_context !== 'instagram') return;
        if (name === 'external_browser_selected' || (name === 'inapp_prompt_viewed' && !data.handoff_id)) return;
        if (['external_open_attempted', 'external_link_copied'].includes(name) && data.method !== 'copy') return;
    }
    if (data.cta_position) save('cta', data.cta_position);
    if (name === 'inapp_prompt_viewed') return once(name, data);
    if (name === 'external_browser_arrived') {
        data.current_context = deviceInfo.browser_context;
        if (read('lastArrival', true) === data.handoff_id || seen.has(data.handoff_id)) return;
        seen.add(data.handoff_id);
        save('lastArrival', data.handoff_id, true);
        save('handoff', data.handoff_id);
        save('handoffUntil', Date.now() + 15 * 60000);
        session.handoff = data.handoff_id;
    }
    track(name, data);
}

export function startPayment() {
    try {
        if (!allowed) return;
        const attempt_id = randomId();
        save('attempt', attempt_id);
        track('payment_clicked', { amount: 3900, attempt_id });
        const previous_result = read('retry');
        if (previous_result) track('payment_retried', { previous_result, attempt_id });
        save('retry', null);
    } catch { /* Checkout works without crypto or storage. */ }
}
export function paymentWindow(order) {
    const attempt_id = read('attempt');
    if (!analysisId(attempt_id)) return;
    once('payment_window_viewed', { ...orderKeys(order), provider: order.paymentProvider ?? 'mock', attempt_id }, attempt_id);
}
export function retryPayment(status) {
    if (allowed && ['failed', 'cancelled'].includes(status)) save('retry', status);
}

export function orderKeys(data) {
    const id = data?.analyticsKey;
    return analysisId(id) ? { order_key: id, ...(analysisId(data.shareKey) && { share_key: data.shareKey }) } : {};
}
export function shareKeys(keys, mode) {
    return { ...keys, mode };
}
export function paidRedirect(order) {
    const { order_key } = orderKeys(order);
    if (allowed && order_key && read('attempt')) save('paid', order_key);
}
export function orderActor(order) {
    return fromList || order.accessMode === 'verified' ? 'verified_sender' : 'sender';
}
export function paidView(order, stage) {
    const { order_key } = orderKeys(order);
    if (!allowed || !order_key) return;
    const paid = read('paid') === order_key;
    const source = paid ? 'payment' : entrySource;
    track('paid_order_viewed', { order_key, source, stage });
    if (paid) {
        save('paid', null);
        save('attempt', null);
        save('cta', null);
        save('visitor.journey', null);
    } else if (performance.getEntriesByType?.('navigation')[0]?.type !== 'reload') {
        once('order_revisited', { order_key, source, stage, elapsed: elapsedSince(order.paidAt ?? order.approvedAt) }, order_key);
    }
}
export function copySucceeded(data) {
    const { order_key } = data;
    if (!allowed || !analysisId(order_key)) return;
    const key = 'copies.' + order_key;
    const copy_index = (Number(read(key)) || 0) + 1;
    save(key, copy_index);
    track('share_copy_succeeded', { ...data, copy_index });
    if (copy_index > 1) track('share_link_recopied', { ...data, copy_index });
}
export function failure(error) {
    return ({ 400: 'invalid', 401: 'denied', 403: 'denied', 404: 'unavailable', 409: 'conflict', 413: 'invalid', 429: 'rate_limit' })[error?.status] ??
        (error?.name === 'AbortError' ? 'timeout' : 'network');
}
export function elapsedSince(iso) {
    const delta = Date.now() - Date.parse(iso);
    return Number.isFinite(delta) && delta >= 0 ? Math.floor(delta / 1000) : undefined;
}
export const enabled = Boolean(checkoutAnalytics());
if (enabled && (page === '/' || page === '/write/')) window.addEventListener('postcard:journey', journey);

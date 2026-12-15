import { fields, HttpError } from './input.mjs';
import { sanitizeEvent } from '../mock/analytics-schema.mjs';

export const isAnalyticsId = value => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const invalid = () => new HttpError(400, '분석 항목을 확인해 주세요.');
const journeyKeys = ['journey_id', 'visit_id', 'distinct_id'];

// Only carry opaque, purpose-specific UUIDs across the bridge. The business
// request (especially its idempotency comparison) must never include these.
export function checkoutAnalytics(value) {
    if (value === undefined) return;
    fields(value, journeyKeys);
    if (!journeyKeys.every(key => isAnalyticsId(value[key]))) throw invalid();
    return value;
}

export function addressAnalytics(value) {
    if (value === undefined) return;
    fields(value, ['method', 'share_mode', 'share_key', ...journeyKeys]);
    if (value.method !== undefined && !['search', 'manual'].includes(value.method) ||
        value.share_mode !== undefined && !['postcard', 'gift'].includes(value.share_mode) ||
        !['share_key', ...journeyKeys].every(key => value[key] === undefined || isAnalyticsId(value[key]))) throw invalid();
    return value;
}

// Positive gate independent of the browser's property schema. Extending the
// common schema with a new server result never makes it a public event.
const screens = new Set(`
    landing_viewed section_viewed section_engaged scroll_depth_reached carousel_interacted
    cta_viewed write_cta_clicked menu_opened menu_item_clicked inapp_prompt_viewed
    external_browser_selected external_open_attempted external_link_copied external_browser_arrived
    inapp_continue_selected inapp_prompt_closed write_page_viewed writing_started draft_resumed
    writing_completed recipient_step_viewed recipient_step_completed sender_step_viewed
    sender_step_completed write_step_back validation_failed order_review_viewed order_review_edited
    order_review_closed payment_clicked payment_window_viewed payment_retried paid_order_viewed
    address_modal_opened address_modal_closed address_search_started address_search_selected
    address_search_failed address_manual_selected address_submit_attempted address_submit_failed
    order_revisited share_modal_opened share_mode_selected share_preview_viewed share_mode_reselected
    gift_edit_started gift_edit_completed gift_edit_cancelled share_copy_attempted share_copy_succeeded
    share_copy_failed share_link_recopied recipient_link_viewed recipient_interacted my_postcards_viewed
    verification_started verification_resent verified_session_reused order_list_viewed sms_link_opened delivery_tracking_clicked
    inquiry_page_viewed inquiry_started inquiry_answer_viewed
`.trim().split(/\s+/));

export async function screenEvent(body, sanitize = sanitizeEvent) {
    fields(body, ['event', 'properties', 'distinct_id', 'uuid']);
    const { event, properties, distinct_id, uuid } = body;
    if (!screens.has(event) || !isAnalyticsId(distinct_id) || !isAnalyticsId(uuid) ||
        !properties || typeof properties !== 'object' || Array.isArray(properties)) throw invalid();
    const clean = sanitize(event, properties);
    if (!clean || typeof clean !== 'object' || Array.isArray(clean) || !Object.keys(clean).length) throw invalid();
    if (Object.keys(clean).some(key => key.startsWith('$') || ['__proto__', 'constructor', 'prototype'].includes(key))) throw invalid();
    const occurred = Date.parse(clean.occurred_at);
    const timestamp = Math.abs(Date.now() - occurred) < 86400000 ? new Date(occurred) : new Date();
    return { event, properties: clean, distinct_id, uuid, timestamp: timestamp.toISOString() };
}

export function captureConfig(env) {
    if (env.POSTCARD_ANALYTICS_ENABLED !== '1' || env.POSTCARD_ANALYTICS_ENV !== 'production' ||
        (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== 'production')) return null;
    const key = env.POSTCARD_POSTHOG_KEY;
    const region = env.POSTCARD_POSTHOG_REGION ?? 'us';
    // Never use a personal, service or project secret key for public capture.
    if (typeof key !== 'string' || !/^phc_[A-Za-z0-9_-]+$/.test(key) || !['us', 'eu'].includes(region)) return null;
    return { url: 'https://' + region + '.i.posthog.com/i/v0/e/', key };
}

// Explicit body only. Never forward cookies, IPs, user agents, referrers or
// upstream error text. A lost response is retried by the worker, with the same UUID.
export async function capture(config, item, source, send = fetch) {
    const { event, properties, distinct_id, uuid, timestamp } = item;
    const body = JSON.stringify({
        api_key: config.key, event, distinct_id, uuid, timestamp,
        properties: { ...properties, event_id: uuid, event_source: source,
            environment: 'production', traffic_type: 'customer', $geoip_disable: true, $process_person_profile: false },
    });
    const response = await send(config.url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body, redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (response.status !== 200) throw Error('Analytics capture unavailable');
    // An empty response (for example from a proxy) isn't a capture receipt.
    let receipt;
    try { receipt = await response.json(); } catch { /* Fail closed without exposing response text. */ }
    if (receipt === 1 || receipt?.status === 1) return;
    // The US capture endpoint also returns a case-sensitive JSON {"status":"Ok"}.
    if (receipt?.status === 'Ok' && Object.keys(receipt).length === 1 &&
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json') return;
    throw Error('Analytics capture not confirmed');
}

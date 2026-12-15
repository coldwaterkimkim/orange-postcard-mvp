// Shared by the browser and the ingestion endpoint. Only browser observations
// belong here. Payment, verification results, address writes, etc. are server events.
const oneOf = (...values) => value => values.includes(value);
const integer = max => value => Number.isInteger(value) && value >= 0 && value <= max;
const bool = value => typeof value === 'boolean';
const seconds = integer(86400);
const elapsed = integer(315360000);
export const analysisId = value => typeof value === 'string' &&
    /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(value);
const adId = value => typeof value === 'string' && /^[1-9]\d{13,19}$/.test(value);
// Never accept arbitrary names from a URL. Add reviewed public campaign labels
// here before launch, or use Meta's stable numeric IDs in the corresponding UTM.
const publicLabels = new Set([
    'postcard', 'orange', 'orangepostcard', 'launch', 'winter', 'spring', 'summer', 'fall',
    'holiday', 'christmas', 'gift', 'newyear', 'test', 'a', 'b', 'story', 'feed', 'reels',
    'carousel', 'video', 'image', 'retargeting', 'conversion', 'traffic', 'awareness',
]);
const campaign = value => adId(value) || (typeof value === 'string' && value.length <= 40 &&
    value.split(/[-_]/).every(word => publicLabels.has(word) || /^(?:20\d\d|v?\d{1,2})$/.test(word)));
const placement = oneOf('instagram_feed', 'instagram_stories', 'instagram_reels', 'instagram_explore',
    'instagram_profile_feed', 'instagram_search', 'facebook_feed', 'facebook_stories', 'facebook_reels',
    'feed', 'story', 'stories', 'reels', 'explore');
export const campaignFields = {
    utm_source: oneOf('instagram', 'ig', 'facebook', 'fb', 'meta', 'naver', 'google', 'kakao', 'newsletter'),
    utm_medium: oneOf('paid_social', 'paid-social', 'paid', 'social', 'cpc', 'cpm', 'organic', 'referral', 'email', 'display'),
    utm_campaign: campaign, utm_content: campaign, utm_term: campaign, utm_id: campaign,
    campaign_id: adId, adset_id: adId, ad_id: adId, placement,
};
const context = oneOf('instagram', 'facebook', 'kakao', 'safari', 'chrome', 'other');
const source = oneOf('ad', 'social', 'direct', 'sms', 'share', 'menu', 'order', 'list', 'payment', 'handoff', 'unknown');
const position = oneOf('top', 'bottom', 'sticky');
const section = oneOf('hero', 'photos', 'archive', 'service', 'paper', 'examples', 'closing', 'sticky');
const mode = oneOf('postcard', 'gift');
const actor = oneOf('sender', 'verified_sender', 'recipient_link');
const purpose = oneOf('lookup', 'inquiry', 'reply_notification', 'link_order');
const direction = oneOf('forward', 'back', 'restored');
const step = oneOf('message', 'recipient', 'sender', 'review');
const reason = oneOf('invalid', 'denied', 'unavailable', 'conflict', 'offline', 'timeout', 'rate_limit', 'network', 'save', 'clipboard', 'unknown');
const order = { order_key: analysisId };
const share = { ...order, mode, share_key: value => analysisId(value) ||
    (typeof value === 'string' && /\.(gift|postcard)$/.test(value) && analysisId(value.split('.')[0]) && value.split('.').length === 2) };
const paid = { ...order, source, stage: oneOf('awaiting_address', 'ready_to_produce', 'ready_to_ship', 'shipped', 'delivered', 'held', 'returned') };
const transfer = oneOf('intent', 'menu', 'android_intent', 'safari', 'ios_safari', 'open', 'copy', 'clipboard', 'manual', 'link', 'window_open', 'other');
const common = {
    visit_id: analysisId, journey_id: analysisId, handoff_id: analysisId,
    environment: oneOf('production', 'development', 'test'),
    traffic_type: oneOf('customer', 'internal', 'automation'),
    device_type: oneOf('mobile', 'tablet', 'desktop'), os: oneOf('ios', 'android', 'macos', 'windows', 'other'),
    browser_context: context, entry_source: source, cta_position: position,
    page: oneOf('/', '/write/', '/pay/', '/complete/', '/address/', '/gift-address/', '/my-postcards/', '/inquiries/'),
    occurred_at: value => typeof value === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)),
};
export const handoffFields = {
    inapp_prompt_viewed: { cta_position: position, handoff_id: analysisId },
    external_browser_selected: {},
    external_open_attempted: { method: transfer, handoff_id: analysisId },
    external_link_copied: { method: transfer, handoff_id: analysisId },
    external_browser_arrived: { cta_position: position, previous_context: context, current_context: context, handoff_id: analysisId },
    inapp_continue_selected: {},
    inapp_prompt_closed: { close_method: oneOf('button', 'close', 'backdrop', 'escape', 'cancel', 'back', 'dismiss', 'other') },
};
const actions = {
    landing_viewed: { ...campaignFields, returning: bool },
    section_viewed: { section, position: integer(10) },
    section_engaged: { section, active_seconds: seconds },
    scroll_depth_reached: { depth: oneOf(25, 50, 75, 90, 100) },
    carousel_interacted: { carousel: oneOf('photos', 'examples'), action: oneOf('swipe', 'wheel', 'keyboard', 'click', 'pause', 'resume'), index: integer(20) },
    cta_viewed: { position },
    write_cta_clicked: { position, section },
    menu_opened: {},
    menu_item_clicked: { destination: oneOf('my-postcards', 'inquiries') },
    ...handoffFields,
    write_page_viewed: { ...campaignFields, entry: oneOf('cta', 'direct', 'handoff', 'retry'), restored: bool },
    writing_started: { start_method: oneOf('input', 'example') },
    draft_resumed: { last_step: step, elapsed_bucket: oneOf('under_5m', '5m_1h', '1h_6h', '6h_24h', 'over_24h', 'unknown') },
    writing_completed: { length_bucket: oneOf('1-30', '31-60', '61-100', '101-150', '151+'), line_bucket: oneOf('1', '2-3', '4-5', '6+'), active_seconds: seconds },
    recipient_step_viewed: { direction },
    recipient_step_completed: { duration: seconds },
    sender_step_viewed: { direction },
    sender_step_completed: { duration: seconds },
    write_step_back: { from: step, to: step },
    validation_failed: { field: oneOf('message', 'recipient_name', 'recipient_phone', 'sender_name', 'sender_phone', 'postcode', 'base_address', 'order', 'inquiry'), error_code: reason },
    order_review_viewed: { attempt: integer(1000) },
    order_review_edited: { field: oneOf('message', 'recipient', 'sender') },
    order_review_closed: { reason: oneOf('button', 'escape', 'back') },
    payment_clicked: { amount: oneOf(3900), attempt_id: analysisId },
    payment_window_viewed: { ...order, provider: oneOf('mock', 'payapp'), attempt_id: analysisId },
    payment_retried: { previous_result: oneOf('failed', 'cancelled'), attempt_id: analysisId },
    paid_order_viewed: paid,
    order_revisited: { ...paid, elapsed },
    delivery_tracking_clicked: order,
    address_modal_opened: { ...order, actor },
    address_modal_closed: { ...order, actor, last_step: oneOf('start', 'search', 'manual', 'selected') },
    address_search_started: { ...order, actor, entry_method: oneOf('button', 'postcode', 'base_address') },
    address_search_selected: { ...order, actor, search_duration: seconds },
    address_search_failed: { ...order, actor, error_code: reason },
    address_manual_selected: { ...order, actor },
    address_submit_attempted: { ...share, actor, method: oneOf('manual', 'search') },
    address_submit_failed: { ...order, actor, reason_code: reason },
    share_modal_opened: order,
    share_mode_selected: share,
    share_preview_viewed: share,
    share_mode_reselected: { ...order, previous_mode: mode },
    gift_edit_started: { ...order, previously_customized: bool },
    gift_edit_completed: { ...order, changed_fields: oneOf('none', 'title', 'description', 'both') },
    gift_edit_cancelled: { ...order, previously_customized: bool },
    share_copy_attempted: { ...share, method: oneOf('automatic', 'manual') },
    share_copy_succeeded: { ...share, copy_index: integer(10000) },
    share_copy_failed: { ...share, reason_code: reason },
    share_link_recopied: { ...share, copy_index: integer(10000) },
    recipient_link_viewed: share,
    recipient_interacted: { ...share, action: oneOf('click', 'input', 'keyboard') },
    my_postcards_viewed: { source },
    verification_started: { purpose },
    verification_resent: { purpose },
    verified_session_reused: { purpose },
    order_list_viewed: { count_bucket: oneOf('0', '1', '2-5', '6-10', '11+') },
    sms_link_opened: { message_kind: oneOf('order', 'arrival', 'reply', 'unknown') },
    inquiry_page_viewed: { source },
    inquiry_started: { linked_order: bool },
    inquiry_answer_viewed: { source, inquiry_key: analysisId, elapsed },
};

export function pickFields(schema, data) {
    const clean = {};
    for (const [key, valid] of Object.entries(schema)) {
        if (Object.hasOwn(data, key) && valid(data[key])) clean[key] = data[key];
    }
    return clean;
}

export function sanitizeEvent(name, properties) {
    if (typeof name !== 'string' || !Object.hasOwn(actions, name) ||
        !properties || typeof properties !== 'object' || Array.isArray(properties)) return null;
    const clean = { ...pickFields(common, properties), ...pickFields(actions[name], properties) };
    if (['external_browser_arrived', 'external_open_attempted'].includes(name) && !clean.handoff_id) return null;
    if (name === 'delivery_tracking_clicked' && clean.order_key?.length !== 36) return null;
    return clean;
}

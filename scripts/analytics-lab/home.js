// This script and the SDK are only served inside the intercepted test origin.
// There is no route to this page from the application or either build output.
const start = document.querySelector('#start');
const stop = document.querySelector('#stop');
let enabled = false;
const allowed = () => location.origin === 'http://127.0.0.1:8934' && location.pathname === '/' &&
    !location.search && !location.hash && document.body.dataset.synthetic === 'true';
function disable() {
    enabled = false;
    window.posthog?.stopSessionRecording();
    window.posthog?.set_config({ autocapture: false, disable_session_recording: true });
    window.posthog?.opt_out_capturing();
    stop.disabled = true;
}
stop.addEventListener('click', disable);
window.addEventListener('pagehide', disable);
start.addEventListener('click', event => {
    if (!event.isTrusted || !allowed() || !document.querySelector('#synthetic').checked) return;
    start.disabled = true;
    enabled = true;
    const sdk = document.createElement('script');
    sdk.src = '/sdk.js';
    sdk.onload = () => {
        if (!enabled || !allowed()) return;
        // The isolated fixture emulates the project's remote recording opt-in.
        const key = 'phc_LOCAL_DUMMY';
        window._POSTHOG_REMOTE_CONFIG = { [key]: { config: {
            hasFeatureFlags: false, sessionRecording: { sampleRate: 1, minimumDurationMilliseconds: 0 },
        } } };
        window.posthog.init(key, {
            api_host: location.origin, asset_host: location.origin, ui_host: location.origin, persistence: 'memory',
            disable_external_dependency_loading: true, advanced_disable_flags: true, disable_surveys: true,
            disable_product_tours: true, disable_conversations: true, capture_pageview: false, capture_pageleave: false,
            save_referrer: false, save_campaign_params: false, capture_performance: false, enable_recording_console_log: false,
            opt_out_useragent_filter: true, disable_compression: true, request_batching: false, person_profiles: 'never',
            mask_all_element_attributes: true, mask_all_text: true,
            autocapture: { dom_event_allowlist: ['click'], element_allowlist: ['button'] },
            disable_session_recording: false,
            session_recording: {
                maskAllInputs: true, maskTextSelector: '*', blockSelector: '[data-private]',
                recordHeaders: false, recordBody: false, compress_events: false,
                maskCapturedNetworkRequestFn: () => ({ name: '/' }),
            },
            get_current_url: () => '/',
            before_send: event => {
                if (!enabled || !allowed() || !['$autocapture', '$snapshot'].includes(event.event)) return null;
                const keep = ['token', 'distinct_id', '$session_id', '$window_id', '$snapshot_data', '$snapshot_bytes',
                    '$event_type', '$elements', '$elements_chain'];
                event.properties = Object.fromEntries(keep.filter(k => k in event.properties).map(k => [k, event.properties[k]]));
                if (event.event === '$snapshot') {
                    // Exclude SDK/config/plugin metadata. Collapse local asset and
                    // document origins in full snapshots as well as mutation frames.
                    const frames = event.properties.$snapshot_data.filter(frame => [0, 1, 2, 3, 4].includes(frame.type));
                    event.properties.$snapshot_data = JSON.parse(JSON.stringify(frames, (key, value) => {
                        if (typeof value !== 'string') return value;
                        // rrweb records metadata attributes and absolute url()s in
                        // stylesheets independently of the visible-text mask.
                        if (/^(?:content|href|src|srcset|alt|title|action|placeholder|aria-label|data-.*)$/i.test(key)) return '';
                        return value.replace(/https?:\/\/[^\s"'()]+/gi, '/');
                    }));
                }
                return event;
            },
        });
        stop.disabled = false;
    };
    document.head.append(sdk);
});

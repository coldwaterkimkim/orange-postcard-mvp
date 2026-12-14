// Attribution only. This ID is never an order/session credential or an API parameter.
const lifetime = 15 * 60 * 1000;
const visitKey = 'postcard.browserPrompt.seen';
const arrivalKey = 'postcard.browserPrompt.arrivals';
const campaignKeys = [
    'entry_source', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id',
    'utm_source_platform', 'campaign_id', 'adset_id', 'ad_set_id', 'ad_id', 'placement', 'site_source_name',
];

export function instagramOS(ua) {
    if (!/\bInstagram(?:[ /]\d|\s*$)/i.test(ua)) return null;
    if (/\bAndroid\b/i.test(ua)) return 'android';
    if (/\b(iPhone|iPad|iPod)\b|Macintosh.+Mobile\//i.test(ua)) return 'ios';
    return null;
}

function externalBrowser(ua) {
    // An unknown webview must not be counted as an arrival simply because it lacks an Instagram marker.
    if (/Instagram|KAKAOTALK|FBAN|FBAV|FB_IAB|NAVER|Line\/|SamsungBrowser|DaumApps|Whale\/|GSA\/|;\s*wv\b|Version\/4\.0|Edg[AiOS]*\/|OPR\//i.test(ua)) return null;
    if (/\b(?:CriOS|Chrome)\/\d/i.test(ua)) return 'chrome';
    if (/\bVersion\/\d.+\bSafari\/\d/i.test(ua)) return 'safari';
    return null;
}

export function journey(name, properties) {
    window.dispatchEvent(new CustomEvent('postcard:journey', { detail: { name, properties } }));
}

export function markSeen() {
    try { sessionStorage.setItem(visitKey, '1'); } catch { /* The home handler also runs only once per document. */ }
}

export function skipPrompt() {
    try {
        // Do not move a returning author away from this browser's draft. Never read its contents.
        return sessionStorage.getItem(visitKey) === '1' || Object.keys(sessionStorage).includes('postcard.mock.tab') ||
            Object.keys(localStorage).some(key => key.startsWith('postcard.mock.draft.') || key === 'letterave_formData');
    } catch { return true; } // If storage is unavailable, take the normal writing path.
}

function campaignURL(source) {
    const target = new URL('/write/', source.origin);
    for (const key of campaignKeys) {
        const value = source.searchParams.get(key)?.trim();
        if (!value || !/^[a-zA-Z0-9가-힣._~ -]{1,80}$/.test(value) ||
            /^(?:82[- ]?|0)1[016789][- ]?\d{3,4}[- ]?\d{4}$/.test(value) || /^[a-f0-9]{32,}$/i.test(value)) continue;
        target.searchParams.set(key, value);
    }
    if (!target.searchParams.has('entry_source')) target.searchParams.set('entry_source', 'instagram');
    return target;
}

export function createHandoff(source, position) {
    const url = campaignURL(source);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    url.searchParams.set('cta_position', position);
    url.searchParams.set('handoff_id', id);
    url.searchParams.set('handoff_at', String(Date.now()));
    return url;
}

export function readHandoff(url) {
    const params = url.searchParams;
    const id = params.get('handoff_id');
    const position = params.get('cta_position');
    const time = Number(params.get('handoff_at'));
    const age = Date.now() - time;
    if (!/^[a-f0-9]{32}$/.test(id) || !['top', 'bottom', 'sticky'].includes(position) ||
        !Number.isSafeInteger(time) || age < 0 || age >= lifetime) return null;
    return { handoff_id: id, cta_position: position };
}

// Use the exact redirect predicate for attribution, including the 15-minute expiry.
export function externalHandoff(source) {
    return externalBrowser(navigator.userAgent) ? readHandoff(source) : null;
}

export function resumeFromMenu() {
    const source = new URL(location.href);
    if (!externalHandoff(source)) return;
    // Instagram's menu may forward the current home address. Never accept an arbitrary destination.
    const url = campaignURL(source);
    for (const key of ['cta_position', 'handoff_id', 'handoff_at']) url.searchParams.set(key, source.searchParams.get(key));
    location.replace(url);
}

function firstArrival(id) {
    try {
        const now = Date.now();
        const entries = JSON.parse(localStorage.getItem(arrivalKey) || '[]').filter(entry => entry.expires > now);
        if (entries.some(entry => entry.id === id)) return false;
        entries.push({ id, expires: now + lifetime });
        localStorage.setItem(arrivalKey, JSON.stringify(entries.slice(-16)));
    } catch { /* Removing the marker from this history entry still prevents refresh duplicates. */ }
    return true;
}

export function enterWriter() {
    if (instagramOS(navigator.userAgent)) markSeen();
    const url = new URL(location.href);
    if (!url.searchParams.has('handoff_id')) return;
    const browser = externalBrowser(navigator.userAgent);
    function arrived() {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', arrived);
        const transfer = readHandoff(url);
        if (transfer && browser && firstArrival(transfer.handoff_id)) {
            journey('external_browser_arrived', { ...transfer, previous_context: 'instagram', current_context: browser });
        }
        for (const key of ['handoff_id', 'handoff_at', 'cta_position']) url.searchParams.delete(key);
        try { history.replaceState(history.state, '', url); } catch { /* Navigation must not depend on analytics. */ }
    }
    // Wait for a visible frame, including when the browser opens a background tab.
    requestAnimationFrame(() => {
        if (document.visibilityState === 'visible') arrived();
        else document.addEventListener('visibilitychange', arrived);
    });
}

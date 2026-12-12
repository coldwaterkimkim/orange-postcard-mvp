// This one tab may continue one checkout. A lookup reference, even a legacy
// fragment, must always go through the cookie-scoped ownership check instead.
const key = 'postcard.mock.order-access';
const owner = /^[a-f0-9]{64}$/;
const reference = /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

export function rememberOrder(token) {
    if (!owner.test(token)) throw new Error('주문 권한을 확인하지 못했어요.');
    sessionStorage.setItem(key, token);
}

export function forgetOrder(token) {
    try {
        if (token === sessionStorage.getItem(key)) sessionStorage.removeItem(key);
    } catch { /* This tab has no storage. */ }
}

export function validReference(ref) { return reference.test(ref); }

export function lookupPath(ref) {
    return '/my-postcards/' + (reference.test(ref) ? '#r=' + ref : '');
}

export function detailPath(id, viaSms = false) {
    return '/complete/?from=my-postcards' + (viaSms ? '&via=sms' : '') + '#r=' + encodeURIComponent(id);
}

export function orderAccess(page, fragment) {
    if (fragment.startsWith('r=') && reference.test(fragment.slice(2)) && page === 'complete') {
        return { reference: fragment.slice(2) };
    }
    if (!fragment && !new URLSearchParams(location.search).has('from')) {
        try {
            const token = sessionStorage.getItem(key);
            if (owner.test(token)) return token;
        } catch { /* Resume from customer lookup. */ }
    }
    location.replace(lookupPath(fragment));
    return null;
}

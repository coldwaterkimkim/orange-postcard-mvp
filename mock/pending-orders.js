const prefix = 'postcard.mock.pending-order.';
const ownerToken = /^[0-9a-f]{64}$/;

// One key per order keeps independent adds and removals atomic across tabs.
export function rememberPendingOrder(token) {
    if (typeof token !== 'string' || !ownerToken.test(token)) return;
    try { localStorage.setItem(prefix + token, ''); } catch { /* Storage is optional. */ }
}

export function forgetPendingOrder(token) {
    if (typeof token !== 'string' || !ownerToken.test(token)) return;
    try { localStorage.removeItem(prefix + token); } catch { /* The owner's direct link still works. */ }
}

export function isPendingOrderKey(key) {
    return typeof key === 'string' && key.startsWith(prefix) && ownerToken.test(key.slice(prefix.length));
}

export function pendingOrderTokens() {
    try {
        return Object.keys(localStorage).filter(isPendingOrderKey).map(key => key.slice(prefix.length)).sort();
    } catch {
        return [];
    }
}

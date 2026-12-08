const prefix = 'postcard.mock.pending-order.';
const ownerToken = /^[0-9a-f]{64}$/;

// Remove the legacy home banner entry when its order's address has been registered.
export function forgetPendingOrder(token) {
    if (typeof token !== 'string' || !ownerToken.test(token)) return;
    try { localStorage.removeItem(prefix + token); } catch { /* The owner's direct link still works. */ }
}

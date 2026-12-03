// The development server serves the order page and the postcode helper on sibling ports.
export function pairedOrigin(value) {
    try {
        const peer = new URL(value);
        if (value === peer.origin && ['http:', 'https:'].includes(peer.protocol) &&
            peer.protocol === location.protocol && peer.hostname === location.hostname && peer.port !== location.port) {
            return peer.origin;
        }
    } catch { /* Missing or invalid configuration leaves manual address entry available. */ }
    return null;
}

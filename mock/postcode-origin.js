import { PREVIEW_APP_ORIGIN, PREVIEW_POSTCODE_ORIGIN } from './preview-origins.mjs';

export function pairedOrigin(value, role = 'app') {
    try {
        const peer = new URL(value);
        if (value !== peer.origin || !['http:', 'https:'].includes(peer.protocol)) return null;
        if (/(^|\.)vercel\.app\.?$/.test(location.hostname)) {
            const fromHelper = role === 'helper';
            const ownOrigin = fromHelper ? PREVIEW_POSTCODE_ORIGIN : PREVIEW_APP_ORIGIN;
            const peerOrigin = fromHelper ? PREVIEW_APP_ORIGIN : PREVIEW_POSTCODE_ORIGIN;
            return location.origin === ownOrigin && value === peerOrigin ? value : null;
        }
        // On the Mac and LAN the order page and helper use separate ports of the same host.
        if (peer.protocol === location.protocol && peer.hostname === location.hostname && peer.port !== location.port) {
            return peer.origin;
        }
    } catch { /* Missing or invalid configuration leaves manual address entry available. */ }
    return null;
}

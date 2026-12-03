import { networkInterfaces } from 'node:os';
import { atPort } from './postcode.mjs';
import { HttpError } from './input.mjs';

export function isLoopback(address) {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isPrivateV4(address) {
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
}

export function networkPolicy(port, bindHost, shareOrigin, postcodePort) {
    const lans = Object.entries(networkInterfaces())
        .sort(([a], [b]) => Number(!/^en\d+$/.test(a)) - Number(!/^en\d+$/.test(b)) || a.localeCompare(b))
        .flatMap(([, entries]) => entries || [])
        .filter(entry => !entry.internal && entry.family === 'IPv4' && isPrivateV4(entry.address))
        .map(entry => entry.address);
    const localHosts = ['localhost', '127.0.0.1', '[::1]'];
    const origin = host => 'http://' + host + (port === 80 ? '' : ':' + port);
    const lanHosts = lans.filter(host => bindHost === '0.0.0.0' || bindHost === host || bindHost === '::');
    const lanOrigins = lanHosts.map(origin);
    if (shareOrigin && !lanOrigins.includes(shareOrigin)) throw new Error('Invalid LAN share origin');
    const share = shareOrigin || lanOrigins[0];
    const allHosts = [...localHosts, ...lanHosts];
    const validHosts = new Set(allHosts.flatMap(host => port === 80 ? [host, host + ':80'] : [host + ':' + port]));
    return {
        share,
        check(req) {
            const host = req.headers.host;
            if (!validHosts.has(host)) throw new HttpError(403, '허용되지 않은 호스트예요.');
            const requestOrigin = new URL('http://' + host).origin;
            if (req.headers.origin !== undefined && req.headers.origin !== requestOrigin) {
                throw new HttpError(403, '같은 사이트에서 요청해 주세요.');
            }
            const loopbackHost = localHosts.includes(new URL(requestOrigin).hostname);
            return {
                origin: requestOrigin,
                postcodeOrigin: postcodePort ? atPort(requestOrigin, postcodePort) : undefined,
                shareOrigin: loopbackHost && share ? share : requestOrigin,
                local: loopbackHost && isLoopback(req.socket.remoteAddress) && isLoopback(req.socket.localAddress),
            };
        },
    };
}

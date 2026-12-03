export const postcodeFrame = '/build/mock-postcode.html';
export const postcodeScript = '/build/mock-postcode.js';

export function atPort(origin, port) {
    const url = new URL(origin);
    url.port = String(port);
    return url.origin;
}

export function postcodeFramePolicy(helperOrigin, parentOrigin) {
    // The SDK writes into an about:blank iframe. Its helper needs a real origin separate from the order page.
    return [
        "default-src 'none'", "base-uri 'none'", "object-src 'none'", "connect-src 'none'",
        'frame-ancestors ' + parentOrigin, 'sandbox allow-scripts allow-same-origin allow-forms',
        'form-action https://postcode.map.kakao.com',
        'script-src ' + helperOrigin + postcodeScript + ' https://t1.kakaocdn.net',
        "style-src 'unsafe-inline'", "frame-src about: https://postcode.map.kakao.com",
    ].join('; ');
}

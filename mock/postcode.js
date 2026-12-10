import { pairedOrigin } from './postcode-origin.js';

function openSearch(parentOrigin) {
    // The LAN helper loads over HTTP. Upgrade the provider's nested requests after this script has loaded.
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = 'upgrade-insecure-requests';
    document.head.appendChild(policy);

    function report(type, values = {}) {
        window.parent.postMessage({ channel: 'postcard-postcode', type, ...values }, parentOrigin);
    }

    const script = document.createElement('script');
    script.src = 'https://t1.kakaocdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
    script.referrerPolicy = 'no-referrer';
    script.onerror = () => report('error');
    script.onload = () => {
        try {
            const Postcode = window.kakao?.Postcode ?? window.daum?.Postcode;
            const search = new Postcode({
                width: '100%', height: '100%',
                oncomplete(result) {
                    report('select', { postcode: result.zonecode, baseAddress: result.address });
                },
                onresize() { report('ready'); },
            });
            search.embed(document.getElementById('search'), { autoClose: false });
        } catch { report('error'); }
    };
    document.head.appendChild(script);
}

const parentOrigin = pairedOrigin(new URL(location.href).searchParams.get('parentOrigin'), 'helper');
const embeddingOrigin = location.ancestorOrigins?.[0];
if (parentOrigin && window.parent !== window && (!embeddingOrigin || embeddingOrigin === parentOrigin)) openSearch(parentOrigin);

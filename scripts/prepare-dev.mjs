import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { homeMetadata, recipientMetadata, shareTags } from './site-metadata.mjs';
import { recipientLinks } from '../mock/recipient-links.mjs';
import { withCustomerFooter } from './customer-footer.mjs';
import { assertSalesBuild } from '../server/sales-policy.mjs';

assertSalesBuild();

// The mock server overlays dist-dev on dist. Vercel only publishes dist.
const out = 'dist-dev';
await rm(out, { recursive: true, force: true });
await mkdir(out + '/build', { recursive: true });
await build({
    entryPoints: {
        'mock-write': 'mock/write.jsx', 'mock-pages': 'mock/pages.jsx',
        'mock-postcode': 'mock/postcode.js', 'mock-home': 'mock/home.js',
    },
    outdir: out + '/build', bundle: true, minify: true, platform: 'browser', target: 'es2019',
    define: { 'process.env.NODE_ENV': '"production"' },
});
await cp('mock/style.css', out + '/build/mock.css');
await cp('mock/postcode.html', out + '/build/mock-postcode.html');
await cp('mock/home.css', out + '/build/mock-home.css');
await cp('mock/lookup.css', out + '/build/mock-lookup.css');
await cp('mock/admin.css', out + '/build/mock-admin.css');
await cp('mock/inquiries.css', out + '/build/mock-inquiries.css');

// Opt-in only. Local and public builds never default to production collection.
const analytics = ['test', 'production'].includes(process.env.POSTCARD_ANALYTICS)
    ? '<meta name="postcard-analytics" content="' + process.env.POSTCARD_ANALYTICS + '">' : '';

// Reuse the landing markup. Only its local UI scripts run on the development home.
const homeScripts = new Set(['marquee.js', 'carousel.js', 'main.js']);
const home = (await readFile('index.html', 'utf8'))
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (tag, attrs) => {
        const src = attrs.match(/\bsrc="([^"?]+)/i)?.[1];
        return homeScripts.has(src) ? tag : '';
    })
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/\s+onclick="[^"]*"/gi, '')
    .replace(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi, (tag, attrs, label) =>
        /id="hero-cta-button"|class="postcard-cta"/.test(attrs) ? '<a href="/write/"' + attrs + '>' + label + '</a>' : tag)
    .replace('</head>', analytics + '<meta name="referrer" content="no-referrer"><link rel="stylesheet" href="/build/mock-home.css"><script defer src="/build/mock-home.js"></script></head>')
    .replace(/<main\b[^>]*>/i, tag => tag + `
<div id="home-menu" hidden>
    <button id="home-menu-toggle" class="home-menu-circle" type="button" aria-label="메뉴 열기" aria-expanded="false" aria-haspopup="dialog" aria-controls="home-menu-panel"><span aria-hidden="true"></span></button>
    <dialog id="home-menu-panel" aria-label="주 메뉴">
        <header><button id="home-menu-close" class="home-menu-circle" type="button" aria-label="메뉴 닫기" autofocus><span aria-hidden="true"></span></button></header>
        <nav id="home-menu-links" aria-label="주 메뉴"><a href="/my-postcards/">내 엽서 확인하기</a><a href="/inquiries/">1:1 문의</a></nav>
    </dialog>
</div>`);
const origin = '__POSTCARD_PREVIEW_ORIGIN__';
await writeFile(out + '/index.html', homeMetadata(withCustomerFooter(home, { inquiries: true }), origin));
const writer = await readFile('write/index.html', 'utf8');
const writerStyles = writer.match(/<style>[\s\S]*?<\/style>/)[0];
const routes = { write: '편지 쓰기', pay: '개발용 결제창', complete: '내 주문', inbox: '개발 메시지함', 'my-postcards': '내 엽서 확인하기', inquiries: '1:1 문의', admin: '관리자' };
await mkdir(out + '/mock', { recursive: true });
for (const [page, { image }] of Object.entries(recipientLinks)) {
    routes[page] = recipientMetadata[page].title;
    await cp('.' + image, out + image);
}
for (const [page, title] of Object.entries(routes)) {
    await mkdir(out + '/' + page, { recursive: true });
    const isWrite = page === 'write';
    const preview = recipientMetadata[page];
    const pageTitle = preview ? title : title + ' · 오렌지포스트카드';
    // The local server fills in its LAN origin. Link previews never contain an order token.
    const previewTags = preview ? shareTags(preview, origin) : '';
    const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
${['admin', 'inbox'].includes(page) ? '' : analytics}<title>${pageTitle}</title>${previewTags}
<link rel="stylesheet" crossorigin referrerpolicy="no-referrer" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
${isWrite ? '<link rel="stylesheet" referrerpolicy="no-referrer" href="https://fonts.googleapis.com/css2?family=Gowun+Dodum&amp;display=swap">' : ''}
<link rel="stylesheet" href="/build/tailwind.css">
${isWrite ? writerStyles : ''}
<link rel="stylesheet" href="/build/mock.css">
${['my-postcards', 'inquiries', 'write', 'pay'].includes(page) ? '<link rel="stylesheet" href="/build/mock-lookup.css">' : ''}
${page === 'admin' ? '<link rel="stylesheet" href="/build/mock-admin.css">' : ''}
${page === 'inquiries' ? '<link rel="stylesheet" href="/build/mock-inquiries.css">' : ''}
</head><body class="antialiased"><div id="root"></div>
<script defer src="/build/mock-${isWrite ? 'write' : 'pages'}.js"></script>
</body></html>`;
    await writeFile(out + '/' + page + '/index.html', html);
}

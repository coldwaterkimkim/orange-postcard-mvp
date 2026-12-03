import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

// The mock server overlays dist-dev on dist. Vercel only publishes dist.
const out = 'dist-dev';
await rm(out, { recursive: true, force: true });
await mkdir(out + '/build', { recursive: true });
await build({
    entryPoints: {
        'mock-write': 'mock/write.jsx', 'mock-pages': 'mock/pages.jsx',
        'mock-postcode': 'mock/postcode.js',
    },
    outdir: out + '/build', bundle: true, minify: true, platform: 'browser', target: 'es2019',
    define: { 'process.env.NODE_ENV': '"production"' },
});
await cp('mock/style.css', out + '/build/mock.css');
await cp('mock/postcode.html', out + '/build/mock-postcode.html');
const writer = await readFile('write/index.html', 'utf8');
const writerStyles = writer.match(/<style>[\s\S]*?<\/style>/)[0];
const routes = { write: '편지 쓰기', pay: '개발용 결제창', complete: '내 주문', address: '엽서 받을 주소', inbox: '개발 메시지함' };
for (const [page, title] of Object.entries(routes)) {
    await mkdir(out + '/' + page, { recursive: true });
    const isWrite = page === 'write';
    const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
<title>${title} · 오렌지포스트카드</title>
<link rel="stylesheet" crossorigin referrerpolicy="no-referrer" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
${isWrite ? '<link rel="stylesheet" referrerpolicy="no-referrer" href="https://fonts.googleapis.com/css2?family=Gowun+Dodum&amp;display=swap">' : ''}
<link rel="stylesheet" href="/build/tailwind.css">
${isWrite ? writerStyles : ''}
<link rel="stylesheet" href="/build/mock.css">
</head><body class="antialiased"><div id="root"></div>
<script defer src="/build/mock-${isWrite ? 'write' : 'pages'}.js"></script>
</body></html>`;
    await writeFile(out + '/' + page + '/index.html', html);
}

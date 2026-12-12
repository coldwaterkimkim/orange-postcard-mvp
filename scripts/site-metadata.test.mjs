import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { start } from '../server/dev.mjs';
import { PREVIEW_APP_ORIGIN } from '../mock/preview-origins.mjs';

test('공개 검색 범위는 홈 하나이며 수신인 링크는 같은 브랜드 이미지와 주소 요청 제목만 쓴다', async t => {
    const shop = await start({ host: '127.0.0.1', port: 0, filename: ':memory:' });
    t.after(() => shop.close());
    const origin = 'http://127.0.0.1:' + shop.port;
    async function source(path) {
        const response = await fetch(origin + path);
        assert.equal(response.status, 200, path);
        return response.text();
    }
    const robots = await source('/robots.txt');
    assert.match(robots, /Disallow: \/api\//);
    assert.ok(robots.includes('Sitemap: ' + PREVIEW_APP_ORIGIN + '/sitemap.xml'));
    const sitemap = await source('/sitemap.xml');
    assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]), [PREVIEW_APP_ORIGIN + '/']);
    for (const path of ['write', 'complete', 'pay', 'my-postcards', 'inquiries', 'admin', 'address', 'gift-address', 'inbox']) {
        assert.match(await source('/' + path + '/'), /<meta name="robots" content="noindex,nofollow">/, path);
    }
    const image = origin + '/assets/orange-postcard-og-v1.png';
    for (const [path, title, description] of [
        ['/', '오렌지포스트카드', '길게 말고, 짧게 한 장. 지금 떠오른 그 사람에게 문자 대신 진짜 엽서를.'],
        ['/address/', '엽서를 받을 주소를 입력해주세요'],
        ['/gift-address/', '주소를 입력해주세요'],
    ]) {
        const html = await source(path + '?order=private-key#private-key');
        const head = html.split('</head>')[0];
        assert.doesNotMatch(head, /private-key|__POSTCARD_PREVIEW_ORIGIN__/);
        assert.deepEqual([...head.matchAll(/<title>(.*?)<\/title>/g)].map(m => m[1]), [title]);
        assert.deepEqual([...head.matchAll(/<meta property="og:title" content="([^"]*)">/g)].map(m => m[1]), [title]);
        assert.ok(head.includes(`<meta property="og:image" content="${image}">`));
        if (path === '/') {
            assert.ok(head.includes(`<meta property="og:description" content="${description}">`));
            assert.ok(head.includes(`<meta name="description" content="${description}">`));
            assert.ok(head.includes(`<link rel="canonical" href="${origin}/">`));
        } else {
            assert.doesNotMatch(head, /og:description|name="description"|보내고 싶은|선물/);
        }
    }
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(image);
    const samples = await page.evaluate(async () => {
        const img = document.images[0];
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const rgb = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
        return {
            size: [canvas.width, canvas.height],
            circle: [rgb(600, 315), rgb(421, 315), rgb(778, 315), rgb(600, 136), rgb(600, 493)],
            paper: [rgb(0, 0), rgb(419, 315), rgb(780, 315), rgb(600, 134), rgb(600, 495), rgb(285, 315), rgb(914, 315)],
        };
    });
    assert.deepEqual(samples.size, [1200, 630]);
    for (const color of samples.circle) assert.deepEqual(color, [231, 100, 21, 255]);
    for (const color of samples.paper) assert.deepEqual(color, [249, 248, 246, 255]);
});

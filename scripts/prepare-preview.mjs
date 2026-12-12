import { createHash } from 'node:crypto';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PREVIEW_APP_ORIGIN } from '../mock/preview-origins.mjs';
import { assertMockBuild } from '../server/sales-policy.mjs';

assertMockBuild();

const overlay = 'dist-dev';
const helper = 'build/mock-postcode.html';

const lock = `<main id="preview-lock" hidden>
    <form id="preview-form" method="post">
        <h1>오렌지포스트카드 미리보기</h1>
        <p id="preview-note">안내받은 PIN 4자리를 입력해 주세요. 실제 결제는 진행되지 않아요.</p>
        <label for="preview-pin">미리보기 PIN</label>
        <input id="preview-pin" type="password" inputmode="numeric" enterkeyhint="go" pattern="[0-9]{4}" maxlength="4"
            autocomplete="off" required aria-describedby="preview-note preview-error">
        <p id="preview-error" role="alert"></p>
        <button type="submit">입장하기</button>
    </form>
</main>
<noscript>미리보기를 열려면 브라우저에서 자바스크립트를 켜 주세요.</noscript>`;

export function configureCloudPage(html) {
    return html.replaceAll('__POSTCARD_PREVIEW_ORIGIN__', PREVIEW_APP_ORIGIN)
        .replace(/<\/head>/i, '<meta name="postcard-runtime" content="cloud"></head>');
}

function withPreviewLock(html, file, digest) {
    // Inert templates keep the original page and its scripts dormant until this tab enters its PIN.
    const inert = html
        .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attrs, body) => {
            const src = attrs.match(/\bsrc="([^"]+)"/i)?.[1];
            if (!src || body.trim() || new URL(src, PREVIEW_APP_ORIGIN).origin !== PREVIEW_APP_ORIGIN) {
                throw new Error('Expected a local external script in ' + file);
            }
            return '<template data-preview-script="' + src + '"></template>';
        });
    if (!/<\/head>/i.test(inert) || !/<body\b[^>]*>[\s\S]*<\/body>/i.test(inert)) {
        throw new Error('Expected a full HTML document in ' + file);
    }
    const robots = /<meta name="robots"/i.test(inert) ? '' : '<meta name="robots" content="noindex,nofollow">';
    return inert.replace(/<\/head>/i, robots + '<meta name="postcard-preview-pin" content="' + digest +
        '"><link rel="stylesheet" href="/build/preview-pin.css"></head>')
        .replace(/(<body\b[^>]*>)([\s\S]*?)<\/body>/i, (_, opening, contents) =>
            opening + lock + '<template id="preview-content">' + contents +
            '</template><script defer src="/build/preview-pin.js"></script></body>');
}

// The preview build always requires a PIN. Cloud initialization is independent of the lock.
export async function buildPreview(output, pin) {
    if (!/^[0-9]{4}$/.test(pin ?? '')) throw new Error('POSTCARD_GATE_PASSWORD must contain four digits for a preview build.');
    const digest = createHash('sha256').update(pin).digest('hex');
    await cp(overlay, output, {
        recursive: true,
        filter: path => relative(overlay, path).split(sep)[0] !== 'inbox',
    });
    await rm(join(output, 'inbox'), { recursive: true, force: true });
    await build({
        entryPoints: { 'mock-pages': 'mock/pages.jsx', 'preview-pin': 'mock/preview-pin.js' },
        outdir: join(output, 'build'), bundle: true, minify: true, platform: 'browser', target: 'es2019',
        define: { 'process.env.NODE_ENV': '"production"', __POSTCARD_INCLUDE_INBOX__: 'false' },
    });
    await cp('mock/preview-pin.css', join(output, 'build/preview-pin.css'));
    for (const file of await readdir(output, { recursive: true })) {
        if (!file.endsWith('.html') || file === helper) continue;
        const path = join(output, file);
        const page = configureCloudPage(await readFile(path, 'utf8'));
        await writeFile(path, withPreviewLock(page, file, digest));
    }
}

// Run after build and build:dev. dist-dev and the Mac server keep their local-only configuration.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await buildPreview('dist', process.env.POSTCARD_GATE_PASSWORD);
}

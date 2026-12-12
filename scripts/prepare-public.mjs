import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PREVIEW_APP_ORIGIN } from '../mock/preview-origins.mjs';
import { assertMockBuild } from '../server/sales-policy.mjs';

const overlay = 'dist-dev';

function cloudPage(html, file) {
    if (!/<\/head>/i.test(html) || !/<body\b[^>]*>[\s\S]*<\/body>/i.test(html)) {
        throw new Error('Expected a full HTML document in ' + file);
    }
    // Keep the original same-origin script restriction after retiring the temporary lock.
    for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const src = attrs.match(/\bsrc="([^"]+)"/i)?.[1];
        if (!src || body.trim() || new URL(src, PREVIEW_APP_ORIGIN).origin !== PREVIEW_APP_ORIGIN) {
            throw new Error('Expected a local external script in ' + file);
        }
    }
    return html.replaceAll('__POSTCARD_PREVIEW_ORIGIN__', PREVIEW_APP_ORIGIN)
        .replace('<meta name="postcard-analytics" content="test">', '')
        .replace(/<\/head>/i, '<meta name="postcard-runtime" content="cloud"></head>');
}

// Run after build and build:dev. Never publish local test tools or the old static writer.
export async function buildPublic(output) {
    assertMockBuild();
    await cp(overlay, output, {
        recursive: true,
        filter: path => relative(overlay, path).split(sep)[0] !== 'inbox',
    });
    for (const stale of ['inbox', 'build/preview-pin.js', 'build/preview-pin.css', 'build/write.js', 'tracking.js']) {
        await rm(join(output, stale), { recursive: true, force: true });
    }
    await build({
        entryPoints: { 'mock-pages': 'mock/pages.jsx', 'mock-write': 'mock/write.jsx', 'mock-home': 'mock/home.js' },
        outdir: join(output, 'build'), bundle: true, minify: true, platform: 'browser', target: 'es2019',
        define: {
            'process.env.NODE_ENV': '"production"', __POSTCARD_INCLUDE_INBOX__: 'false',
            'window.__POSTCARD_SANDBOX__': 'false', 'window.__POSTCARD_LOCAL_ADMIN__': 'false',
        },
    });
    for (const file of await readdir(output, { recursive: true })) {
        if (!file.endsWith('.html') || file === 'build/mock-postcode.html') continue;
        const path = join(output, file);
        await writeFile(path, cloudPage(await readFile(path, 'utf8'), file));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildPublic('dist');

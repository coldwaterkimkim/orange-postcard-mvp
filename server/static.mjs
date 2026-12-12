import { open, realpath } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { postcodeFrame, postcodeScript, postcodeFramePolicy } from './postcode.mjs';
import { HttpError } from './input.mjs';

const pages = ['/', '/write/', '/pay/', '/complete/', '/address/', '/gift-address/', '/my-postcards/', '/inquiries/', '/inbox/', '/admin/'];
const rootAssets = ['robots.txt', 'sitemap.xml', 'favicon.ico', 'style.css', 'marquee.css', 'main.js', 'marquee.js', 'carousel.js', 'tracking.js'];
const types = {
    '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.webp': 'image/webp',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
    '.woff': 'font/woff', '.woff2': 'font/woff2',
};

function publicFile(path) {
    const page = pages.find(page => path === page || path === page + 'index.html');
    if (page) return page.slice(1) + 'index.html';
    const file = path.slice(1);
    if ([postcodeFrame, postcodeScript].includes(path)) throw new HttpError(404, '페이지를 찾을 수 없어요.');
    if (rootAssets.includes(file) || ['mock/postcard-preview.png', 'mock/gift-preview.png'].includes(file)) return file;
    if (/^build\/[\w/-]+\.(js|css)$/.test(file) ||
        /^assets\/[\w /.-]+\.(webp|png|jpe?g|svg|woff2?)$/i.test(file)) return file;
    throw new HttpError(404, '페이지를 찾을 수 없어요.');
}

async function openPublic(roots, file) {
    for (const root of roots) {
        try {
            const base = await realpath(root);
            const path = await realpath(join(base, file));
            if (!path.startsWith(base + sep)) break;
            const handle = await open(path);
            if ((await handle.stat()).isFile()) return handle;
            await handle.close();
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
    }
    throw new HttpError(404, '페이지를 찾을 수 없어요.');
}

export async function servePublic(req, res, path, context, roots) {
    const directory = pages.find(page => page !== '/' && path === page.slice(0, -1));
    if (directory) {
        res.writeHead(308, { Location: directory }).end();
        return;
    }
    const file = publicFile(path);
    const handle = await openPublic(roots, file);
    try {
        res.setHeader('Content-Type', types[extname(file)]);
        if (file.endsWith('.html')) {
            const nonce = randomBytes(18).toString('base64');
            const scripts = ["'self'", "'nonce-" + nonce + "'"];
            const sandbox = Boolean(context.sandboxAdmin);
            const addressPage = ['address/index.html', 'gift-address/index.html', 'complete/index.html'].includes(file);
            res.setHeader('Content-Security-Policy', [
                "default-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
                "form-action 'self'", 'script-src ' + scripts.join(' '),
                sandbox ? "style-src 'self' 'unsafe-inline'" : "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
                sandbox ? "font-src 'self'" : "font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com",
                "img-src 'self' data:", "connect-src 'self'", addressPage && context.postcodeOrigin ? 'frame-src ' + context.postcodeOrigin + postcodeFrame : "frame-src 'none'",
            ].join('; '));
            const config = '<script nonce="' + nonce + '">window.__POSTCARD_MOCK__=true;window.__POSTCARD_SHARE_ORIGIN__=' +
                JSON.stringify(context.shareOrigin) + ';window.__POSTCARD_POSTCODE_ORIGIN__=' +
                JSON.stringify(context.postcodeOrigin) + ';' +
                (sandbox ? 'window.__POSTCARD_SANDBOX__=true;' :
                    context.local && file === 'admin/index.html' ? 'window.__POSTCARD_LOCAL_ADMIN__=true;' : '') + '</script>';
            let html = (await handle.readFile('utf8'))
                .replaceAll('__POSTCARD_PREVIEW_ORIGIN__', context.shareOrigin)
                .replace(/<head\b[^>]*>/i, match => match + config);
            if (sandbox) {
                // Keep the test label on the writer, sender, recipient, admin and inbox pages.
                const banner = `<style>
                    #sandbox-nav { position: sticky; top: 0; z-index: 100; display: flex; flex-wrap: wrap;
                        justify-content: center; align-items: center; gap: 0 16px; padding: 0 8px;
                        background: #713110; color: white; font: 14px/44px sans-serif; }
                    #sandbox-nav a { color: inherit; text-decoration: underline; }
                    #home-menu-toggle { top: calc(44px + var(--menu-top)); }
                </style><aside id="sandbox-nav" aria-label="로컬 테스트">
                    <strong>로컬 테스트</strong>
                    <a href="${context.sandboxAdmin}/admin/#test-orders">테스트 설정</a>
                    <a href="/admin/">주문 관리</a>
                    <a href="/inbox/">문자함</a>
                </aside>`;
                html = html.replace(/<link\b[^>]*href="https?:[^>]*>/gi, '')
                    .replace(/<title>/i, '<title>[로컬 테스트] ')
                    .replace(/<body\b[^>]*>/i, match => match + banner);
            }
            res.end(req.method === 'HEAD' ? undefined : html);
        } else if (req.method === 'HEAD') res.end();
        else await pipeline(handle.createReadStream(), res);
    } finally {
        await handle.close();
    }
}

export async function servePostcode(req, res, path, roots, helperOrigin, parentOrigin) {
    if (path !== postcodeFrame && path !== postcodeScript) throw new HttpError(404, '페이지를 찾을 수 없어요.');
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '지원하지 않는 요청이에요.');
    const file = path.slice(1);
    const handle = await openPublic(roots, file);
    try {
        res.setHeader('Content-Type', types[extname(file)]);
        if (path === postcodeFrame) res.setHeader('Content-Security-Policy', postcodeFramePolicy(helperOrigin, parentOrigin));
        if (req.method === 'HEAD') res.end();
        else await pipeline(handle.createReadStream(), res);
    } finally {
        await handle.close();
    }
}

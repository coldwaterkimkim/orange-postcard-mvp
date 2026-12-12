import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { PREVIEW_APP_ORIGIN as origin } from '../mock/preview-origins.mjs';
import { homeMetadata } from './site-metadata.mjs';
import { withCustomerFooter } from './customer-footer.mjs';
import { assertSalesBuild } from '../server/sales-policy.mjs';

assertSalesBuild();

// Publish only the files served by the two pages.
const publicFiles = [
  'write/index.html', 'favicon.ico',
  'style.css', 'marquee.css', 'main.js', 'marquee.js', 'carousel.js', 'tracking.js',
  'build/tailwind.css', 'build/write.js',
];

const home = withCustomerFooter(await readFile('index.html', 'utf8'));
await rm('dist', { recursive: true, force: true });
await mkdir('dist/write', { recursive: true });
await mkdir('dist/build', { recursive: true });
await writeFile('dist/index.html', homeMetadata(home, origin));
for (const file of publicFiles) {
  await copyFile(file, `dist/${file}`);
}
await cp('assets', 'dist/assets', {
  recursive: true,
  filter: (path) => !basename(path).startsWith('.'),
});

// Let crawlers read noindex on private HTML. API endpoints are never search destinations.
await writeFile('dist/robots.txt', `User-agent: *
Disallow: /api/
Sitemap: ${origin}/sitemap.xml
`);
await writeFile('dist/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/</loc></url>
</urlset>
`);

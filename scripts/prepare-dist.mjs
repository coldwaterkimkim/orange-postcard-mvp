import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { basename } from 'node:path';

// Publish only the files served by the two pages.
const publicFiles = [
  'index.html', 'write/index.html', 'favicon.ico',
  'style.css', 'marquee.css', 'main.js', 'marquee.js', 'carousel.js', 'tracking.js',
  'build/tailwind.css', 'build/write.js',
];

await rm('dist', { recursive: true, force: true });
await mkdir('dist/write', { recursive: true });
await mkdir('dist/build', { recursive: true });
for (const file of publicFiles) {
  await copyFile(file, `dist/${file}`);
}
await cp('assets', 'dist/assets', {
  recursive: true,
  filter: (path) => !basename(path).startsWith('.'),
});

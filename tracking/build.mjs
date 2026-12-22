import { mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(dir, 'dist');
await Promise.all(['w', 't'].map(oldRoute => rm(path.join(dist, oldRoute), { recursive: true, force: true })));
await mkdir(path.join(dist, 'o'), { recursive: true });
await copyFile(path.join(dir, 'page.html'), path.join(dist, 'o', 'index.html'));
await copyFile(path.join(dir, '../public/kitty-shop.jpg'), path.join(dist, 'kitty-shop.jpg'));
await build({
  absWorkingDir: dir,
  entryPoints: { 'ebongiu.track': '../public/track-order.js', 'ebongiu.bundle': '../public/styles.css' },
  outdir: path.join(dist, 'assets'),
  minify: true,
  charset: 'utf8',
});
await writeFile(path.join(dist, '_headers'), `/*
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Robots-Tag: noindex, nofollow
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
`);

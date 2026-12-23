/**
 * Bakes the wall of avatars behind the sign-in card, every preset portrait at least once:
 *   web/public/portraits/splash-wide.webp (landscape) and splash-tall.webp (phones).
 * Run after adding a portrait collection: npx tsx scripts/make-splash-collage.mts
 * Draws in Playwright's Chromium, or in an installed browser with e.g. SPLASH_BROWSER=msedge.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PORTRAIT_GROUPS } from '../server/src/portraits';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/public/portraits');
const MIME: Record<string, string> = { '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };

let first = 0;
const tiles = PORTRAIT_GROUPS.flatMap((group) => {
  const offset = first;
  first += group.names.length;
  return group.names.map((_, i) => ({
    file: group.image ?? `${offset + i}.webp`,
    columns: group.columns,
    rows: group.rows,
    column: i % group.columns,
    row: group.image ? Math.floor(i / group.columns) : 0,
    // Spreads each collection evenly over the wall, so the styles mix.
    at: (i + 0.5) / group.names.length,
  }));
}).sort((a, b) => a.at - b.at);

const sources = Object.fromEntries([...new Set(tiles.map((t) => t.file))].map((file) =>
  [file, `data:${MIME[path.extname(file)]};base64,${fs.readFileSync(path.join(dir, file)).toString('base64')}`]));

const browser = await chromium.launch({ channel: process.env.SPLASH_BROWSER || undefined });
const page = await browser.newPage();

async function bake(name: string, columns: number, size: number) {
  const rows = Math.ceil(tiles.length / columns);
  // A last row that is not full is topped up from the start.
  const wall = Array.from({ length: columns * rows }, (_, i) => tiles[i % tiles.length]);
  const url = await page.evaluate(async ({ wall, sources, columns, rows, size }) => {
    const images: Record<string, HTMLImageElement> = {};
    for (const [file, src] of Object.entries(sources)) {
      const image = new Image();
      image.src = src;
      await image.decode();
      images[file] = image;
    }
    const canvas = document.createElement('canvas');
    canvas.width = columns * size;
    canvas.height = rows * size;
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    wall.forEach((t, i) => {
      const image = images[t.file];
      const w = image.naturalWidth / t.columns;
      const h = image.naturalHeight / t.rows;
      const side = Math.min(w, h);
      // A square of the portrait, nearer the top where the face is.
      ctx.drawImage(image, t.column * w + (w - side) / 2, t.row * h + (h - side) / 3, side, side, (i % columns) * size, Math.floor(i / columns) * size, size, size);
    });
    return canvas.toDataURL('image/webp', 0.78);
  }, { wall, sources, columns, rows, size });
  if (!url.startsWith('data:image/webp')) throw new Error('This browser cannot write WebP.');
  const data = Buffer.from(url.split(',')[1], 'base64');
  fs.writeFileSync(path.join(dir, name), data);
  console.log(`${name}: ${columns}×${rows}, ${tiles.length} portraits, ${Math.round(data.length / 1024)} KB`);
}

try {
  await bake('splash-wide.webp', 11, 180);
  await bake('splash-tall.webp', 6, 150);
} finally {
  await browser.close();
}

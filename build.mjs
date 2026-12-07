// Builds the loadable extension into ./extension (run: npm run build). Everything in that folder is
// generated: the bundles from src/, the page and manifest from static/, the decoder from node_modules.

import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const out = 'extension';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/vendor/draco`, { recursive: true });
mkdirSync(`${out}/icons`, { recursive: true });

// The version lives in package.json; the manifest picks it up here.
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const { manifest_version, name, ...manifest } = JSON.parse(readFileSync('static/manifest.json', 'utf8'));
writeFileSync(`${out}/manifest.json`, JSON.stringify({ manifest_version, name, version, ...manifest }, null, 2) + '\n');
for (const file of ['app.html', 'app.css']) copyFileSync(`static/${file}`, `${out}/${file}`);

await build({
  entryPoints: { app: 'src/app/main.js', worker: 'src/worker.js', background: 'src/background.js' },
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  minify: process.argv.includes('--minify'),
  outdir: out,
  logLevel: 'info',
});

const draco = 'node_modules/three/examples/jsm/libs/draco/gltf';
copyFileSync(`${draco}/draco_wasm_wrapper.js`, `${out}/vendor/draco/draco_wasm_wrapper.js`);
copyFileSync(`${draco}/draco_decoder.wasm`, `${out}/vendor/draco/draco_decoder.wasm`);
copyFileSync('node_modules/leaflet/dist/leaflet.css', `${out}/vendor/leaflet.css`);

// ---- icon: a little city block on a teal tile, drawn here so there are no binary assets to keep --------
function png(size, pixel) {
  const ss = 4;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = pixel((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          acc[0] += c[0] * c[3]; acc[1] += c[1] * c[3]; acc[2] += c[2] * c[3]; acc[3] += c[3];
        }
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      const a = acc[3] / (ss * ss);
      raw[o] = acc[3] ? acc[0] / acc[3] : 0;
      raw[o + 1] = acc[3] ? acc[1] / acc[3] : 0;
      raw[o + 2] = acc[3] ? acc[2] / acc[3] : 0;
      raw[o + 3] = Math.round(a * 255);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const inPoly = (pts, x, y) => {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
// Isometric projection of a point on the ground grid (gx, gy in 0..1) at height h.
const iso = (gx, gy, h) => [0.5 + (gx - gy) * 0.36, 0.60 + (gx + gy - 1) * 0.18 - h];
const block = (x0, y0, x1, y1, h, top, left, right) => [
  { pts: [iso(x0, y1, 0), iso(x1, y1, 0), iso(x1, y1, h), iso(x0, y1, h)], color: left },
  { pts: [iso(x1, y0, 0), iso(x1, y1, 0), iso(x1, y1, h), iso(x1, y0, h)], color: right },
  { pts: [iso(x0, y0, h), iso(x1, y0, h), iso(x1, y1, h), iso(x0, y1, h)], color: top },
];
const faces = [
  ...block(0, 0, 1, 1, 0.07, [226, 246, 240], [120, 190, 176], [86, 160, 148]),
  ...block(0.1, 0.1, 0.45, 0.45, 0.42, [255, 255, 255], [196, 226, 220], [150, 200, 190]),
  ...block(0.55, 0.15, 0.9, 0.5, 0.24, [255, 255, 255], [196, 226, 220], [150, 200, 190]),
  ...block(0.2, 0.58, 0.6, 0.9, 0.3, [255, 255, 255], [196, 226, 220], [150, 200, 190]),
];
const icon = (u, v) => {
  const r = 0.22, dx = Math.max(Math.abs(u - 0.5) - (0.5 - r), 0), dy = Math.max(Math.abs(v - 0.5) - (0.5 - r), 0);
  if (Math.hypot(dx, dy) > r) return [0, 0, 0, 0];
  let c = [18 + 20 * v, 150 - 50 * v, 140 - 30 * v];
  for (const f of faces) if (inPoly(f.pts, u, v)) c = f.color;
  return [c[0], c[1], c[2], 1];
};
for (const size of [16, 32, 48, 128]) writeFileSync(`${out}/icons/icon-${size}.png`, png(size, icon));
console.log(`Mapper ${version} built in ./${out}`);

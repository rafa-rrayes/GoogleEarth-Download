// Smoke test: runs the capture pipeline against a tiny made-up tileset (same structure Google serves:
// nested tileset JSON, session token, Draco-compressed GLB tiles in ECEF) and writes GLB + FBX files.
// Usage: node test/smoke.mjs [output-dir]   (a temporary folder is used when none is given)

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import draco3d from 'draco3d';
import validator from 'gltf-validator';
import { TilesApi } from '../src/core/tileset.js';
import { capture } from '../src/core/pipeline.js';
import { buildGlb } from '../src/core/write-glb.js';
import { buildFbx } from '../src/core/write-fbx.js';
import { planAtlases, applyAtlases, imageSize } from '../src/core/atlas.js';
import { llaToEcef, enuAxes, add, scale } from '../src/core/geo.js';

const outDir = process.argv[2] || mkdtempSync(join(tmpdir(), 'mapper-smoke-'));
mkdirSync(outDir, { recursive: true });

const LAT = 41.8902, LON = 12.4922, KEY = 'TESTKEY', SESSION = 'S123';
const O = llaToEcef(LAT, LON, 0), AX = enuAxes(LAT, LON);
const ecef = (e, n, u) => add(add(add(O, scale(AX.east, e)), scale(AX.north, n)), scale(AX.up, u));
const height = (e, n) => 50 + 0.02 * e + (Math.abs(((e + 400) % 80) - 40) < 20 && Math.abs(((n + 400) % 80) - 40) < 20 ? 30 : 0);

function png(size, color) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw.set(color(x / size, y / size), y * (size * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const enc = await draco3d.createEncoderModule({});
function dracoEncode(pos, uv, idx) {
  const encoder = new enc.Encoder(), builder = new enc.MeshBuilder(), mesh = new enc.Mesh();
  builder.AddFacesToMesh(mesh, idx.length / 3, idx);
  const pid = builder.AddFloatAttributeToMesh(mesh, enc.POSITION, pos.length / 3, 3, pos);
  const tid = builder.AddFloatAttributeToMesh(mesh, enc.TEX_COORD, uv.length / 2, 2, uv);
  encoder.SetAttributeQuantization(enc.POSITION, 16);
  encoder.SetAttributeQuantization(enc.TEX_COORD, 12);
  const out = new enc.DracoInt8Array();
  const len = encoder.EncodeMeshToDracoBuffer(mesh, out);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = out.GetValue(i);
  enc.destroy(out); enc.destroy(mesh); enc.destroy(builder); enc.destroy(encoder);
  return { bytes, pid, tid };
}

/** A tile covering [e0, e0+size] x [n0, n0+size] metres, as a Draco GLB placed in ECEF by its node matrix. */
function tileGlb(e0, n0, size, hue) {
  const N = 16, pos = [], uv = [], idx = [];
  const c = ecef(e0 + size / 2, n0 + size / 2, 0);
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const e = e0 + (i / N) * size, n = n0 + (j / N) * size;
      const p = ecef(e, n, height(e, n));
      const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
      pos.push(d[0], d[2], -d[1]); // tileset Z-up -> glTF Y-up
      uv.push(i / N, 1 - j / N);
    }
  }
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const a = j * (N + 1) + i, b = a + 1, d = a + N + 1, e = d + 1;
    idx.push(a, b, e, a, e, d);
  }
  const { bytes, pid, tid } = dracoEncode(new Float32Array(pos), new Float32Array(uv), new Uint32Array(idx));
  const image = png(64, (u, v) => [Math.round(255 * u), Math.round(255 * (1 - v)), hue]);
  const pad4 = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  const d = pad4(Buffer.from(bytes)), im = pad4(image);
  const json = {
    asset: { version: '2.0', copyright: 'Google;Test Imagery' },
    extensionsUsed: ['KHR_draco_mesh_compression'], extensionsRequired: ['KHR_draco_mesh_compression'],
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, c[0], c[2], -c[1], 1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0, extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: pid, TEXCOORD_0: tid } } } }] }],
    accessors: [
      { componentType: 5126, count: pos.length / 3, type: 'VEC3', min: [-size, -100, -size], max: [size, 100, size] },
      { componentType: 5126, count: uv.length / 2, type: 'VEC2' },
      { componentType: 5125, count: idx.length, type: 'SCALAR' },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }],
    textures: [{ source: 0 }], images: [{ bufferView: 1, mimeType: 'image/png' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bytes.length }, { buffer: 0, byteOffset: d.length, byteLength: image.length }],
    buffers: [{ byteLength: d.length + im.length }],
  };
  const j = pad4(Buffer.from(JSON.stringify(json).padEnd(Math.ceil(JSON.stringify(json).length / 4) * 4, ' ')));
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + d.length + im.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(j.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(d.length + im.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jh, j, bh, d, im]);
}

const box = (e0, n0, size) => {
  const c = ecef(e0 + size / 2, n0 + size / 2, 60);
  return [...c, ...scale(AX.east, size / 2), ...scale(AX.north, size / 2), ...scale(AX.up, 80)];
};
// Level 0: one 400 m tile. Level 1: four 200 m tiles (in a nested tileset). Level 2: sixteen 100 m leaves.
const files = new Map();
const tile = (level, x, y) => {
  const size = 400 / 2 ** level, e0 = -200 + x * size, n0 = -200 + y * size, name = `L${level}_${x}_${y}.glb`;
  files.set(name, () => tileGlb(e0, n0, size, 60 + level * 80));
  const t = { boundingVolume: { box: box(e0, n0, size) }, geometricError: 8 / 2 ** level, content: { uri: name } };
  if (level < 2) t.children = [0, 1, 2, 3].map((k) => tile(level + 1, x * 2 + (k & 1), y * 2 + (k >> 1)));
  return t;
};
const l0 = tile(0, 0, 0);
const kids = l0.children;
l0.children = [{ boundingVolume: l0.boundingVolume, geometricError: 4, content: { uri: 'sub.json' } }];
const tilesets = {
  '/v1/3dtiles/root.json': { asset: { version: '1.0' }, geometricError: 1e6, root: { boundingVolume: { box: [0, 0, 0, 7e6, 0, 0, 0, 7e6, 0, 0, 0, 7e6] }, geometricError: 1e6, refine: 'REPLACE', children: [{ boundingVolume: l0.boundingVolume, geometricError: 16, content: { uri: `/v1/3dtiles/datasets/x/files/top.json?session=${SESSION}` } }] } },
  '/v1/3dtiles/datasets/x/files/top.json': { asset: { version: '1.0' }, geometricError: 16, root: l0 },
  '/v1/3dtiles/datasets/x/files/sub.json': { asset: { version: '1.0' }, geometricError: 4, root: { boundingVolume: l0.boundingVolume, geometricError: 8, children: kids } },
};
let requests = 0;
const fetchFn = async (url) => {
  requests++;
  const u = new URL(url);
  const deny = (m) => new Response(JSON.stringify({ error: { message: m } }), { status: 400 });
  if (u.searchParams.get('key') !== KEY) return deny('API key not valid. Please pass a valid API key.');
  if (u.pathname !== '/v1/3dtiles/root.json' && u.searchParams.get('session') !== SESSION) return deny('Missing session');
  if (tilesets[u.pathname]) return new Response(JSON.stringify(tilesets[u.pathname]));
  const f = files.get(u.pathname.split('/').pop());
  return f ? new Response(f()) : new Response('nope', { status: 404 });
};

const draco = await draco3d.createDecoderModule({});
const D = 180 / Math.PI, E2 = 0.00669437999014, W = 1 - E2 * Math.sin(LAT / D) ** 2;
const ll = (e, n) => [LAT + (n / ((6378137 * (1 - E2)) / W ** 1.5)) * D, LON + (e / ((6378137 / Math.sqrt(W)) * Math.cos(LAT / D))) * D];
const assert = (ok, msg) => { if (!ok) throw new Error('FAILED: ' + msg); console.log('ok  ' + msg); };

// 1. Bad key gives Google's message.
await capture({ api: new TilesApi({ apiKey: 'nope', fetchFn }), ring: [ll(-50, -50), ll(50, -50), ll(50, 50), ll(-50, 50)], draco })
  .then(() => assert(false, 'bad key rejected'), (e) => assert(/API key not valid/.test(e.message) && e.status === 400, 'bad key rejected with the server message'));

// 2. Rotated-ish L-shaped polygon (concave), finest detail, with a base.
const api = new TilesApi({ apiKey: KEY, fetchFn });
const ring = [ll(-150, -150), ll(120, -150), ll(120, -20), ll(-10, -20), ll(-10, 130), ll(-150, 130)];
const log = [];
const scene = await capture({ api, ring, draco, lod: 0, crop: true, base: true, debug: (t) => log.push(t) });
console.log(log.join('\n'));
assert(api.session === SESSION, 'session token picked up from the root tileset');
assert(scene.stats.tiles === 12 && scene.stats.failed === 0, `leaf tiles under the outline: ${scene.stats.tiles} (expected 12 of 16)`);
let maxErr = 0, outside = 0;
const inL = (e, n) => e >= -150.01 && e <= 120.01 && n >= -150.01 && n <= 130.01 && !(e > -9.99 && n > -19.99);
const shift = scene.origin.height;
for (const o of scene.objects) {
  if (o.name === 'base') continue;
  for (const p of o.prims) for (let i = 0; i < p.pos.length; i += 3) {
    const e = p.pos[i] - 15, n = -p.pos[i + 2] - 10; // the model origin is the centre of the outline's bounding box
    if (!inL(e, n)) outside++;
    // Heights on the grid lines match the source function (quantisation aside); cut points are interpolated.
    if (Math.abs(e / 6.25 - Math.round(e / 6.25)) < 1e-3 && Math.abs(n / 6.25 - Math.round(n / 6.25)) < 1e-3 && Math.abs(((e + 400) % 80) - 20) > 1 && Math.abs(((e + 400) % 80) - 60) > 1 && Math.abs(((n + 400) % 80) - 20) > 1 && Math.abs(((n + 400) % 80) - 60) > 1) {
      maxErr = Math.max(maxErr, Math.abs(p.pos[i + 1] + shift - height(e, n)));
    }
  }
}
assert(outside === 0, 'no vertex lies outside the outline after cropping');
assert(maxErr < 0.05, `positions match the source terrain (max error ${maxErr.toFixed(4)} m)`);
assert(scene.objects.at(-1).name === 'base' && scene.objects.at(-1).prims[0].idx.length > 0, 'base walls and floor were built');
assert(scene.copyright === 'Google; Test Imagery', `copyright collected: ${scene.copyright}`);

// 3. Lower detail picks the coarser level.
const coarse = await capture({ api, ring, draco, lod: 1, crop: false });
assert(coarse.stats.tiles === 3, `one level down: ${coarse.stats.tiles} tiles (expected 3: the L shape misses one quadrant)`);
const coarsest = await capture({ api, ring, draco, lod: 2, crop: false });
assert(coarsest.stats.tiles === 1, `two levels down: ${coarsest.stats.tiles} tile (expected 1)`);

// 4. Atlas planning and UV remap (pixels need a browser; pages here are stand-ins).
assert(imageSize(scene.images[0].bytes).width === 64, 'image size read from the header');
const plan = planAtlases(scene, { pageSize: 256 });
assert(plan.pages.length === 2 && plan.slots.filter(Boolean).length === 12, `atlas plan: ${plan.pages.length} pages for 12 textures`);
const atlased = applyAtlases(scene, plan, plan.pages.map((pg) => ({ bytes: new Uint8Array(png(pg.width, (u, v) => [255 * u, 255 * v, 128])), mimeType: 'image/png' })));
assert(atlased.materials.length === 3, `atlas scene has ${atlased.materials.length} materials (2 pages + base)`);

// 5. Write files and validate the GLBs.
const write = async (name, s, opts) => {
  const glb = buildGlb(s, { ...opts, name });
  const glbBytes = Buffer.concat(glb.parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  assert(glbBytes.length === glb.byteLength, `${name}.glb length matches header`);
  const report = await validator.validateBytes(new Uint8Array(glbBytes));
  if (report.issues.numErrors || report.issues.numWarnings) console.log(JSON.stringify(report.issues.messages.slice(0, 8), null, 1));
  assert(report.issues.numErrors === 0, `${name}.glb passes the Khronos validator (${report.issues.numWarnings} warnings, ${report.info.totalTriangleCount} triangles)`);
  writeFileSync(`${outDir}/${name}.glb`, glbBytes);
  const fbx = await buildFbx(s, { ...opts, name });
  const fbxBytes = Buffer.concat(fbx.parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  assert(fbxBytes.length === fbx.byteLength, `${name}.fbx length matches (${fbxBytes.length} bytes)`);
  writeFileSync(`${outDir}/${name}.fbx`, fbxBytes);
};
await write('joined', scene, { join: true });
await write('separate', scene, { join: false });
await write('atlas', atlased, { join: true });
writeFileSync(`${outDir}/expect.json`, JSON.stringify({ stats: scene.stats, tiles: scene.objects.length - 1 }));
console.log(`requests made: ${requests}\nall smoke checks passed; files in ${outDir}`);

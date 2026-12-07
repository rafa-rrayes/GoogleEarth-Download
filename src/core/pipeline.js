// The whole capture: find the tiles for an area, download and decode them, and assemble one scene
// that the GLB and FBX writers can turn into files.

import { ecefToLla, llaToEcef, makeRegion, add, scale } from './geo.js';
import { collectTiles, probeDetail, isAbort } from './tileset.js';
import { parseTile, extractPrimitives } from './glb.js';
import { toLocal, cropMesh, compact, buildBase } from './process.js';

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'AbortError';
  }
}

const pad = (n, w = 4) => String(n).padStart(w, '0');
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/ktx2': 'ktx2' };

/** One-line summary of a tile's glTF, for the debug log. */
function describeTile(buffer) {
  try {
    const { json, bin } = parseTile(buffer);
    const prim = json.meshes?.[0]?.primitives?.[0] || {};
    const acc = (i) => (json.accessors?.[i] ? `${json.accessors[i].type}/${json.accessors[i].componentType}${json.accessors[i].normalized ? 'n' : ''}` : '-');
    return 'tile format: ' + JSON.stringify({
      bytes: buffer.byteLength,
      bin: bin.byteLength,
      extensionsUsed: json.extensionsUsed || [],
      nodes: (json.nodes || []).length,
      node0: Object.keys(json.nodes?.[0] || {}),
      meshes: (json.meshes || []).length,
      prims: (json.meshes || []).reduce((n, m) => n + (m.primitives?.length || 0), 0),
      primKeys: Object.keys(prim),
      attributes: Object.keys(prim.attributes || {}),
      position: acc(prim.attributes?.POSITION),
      uv: acc(prim.attributes?.TEXCOORD_0),
      mode: prim.mode ?? 4,
      images: (json.images || []).map((im) => im.mimeType || (im.uri ? 'uri' : '?')),
      material: json.materials?.[0] ? Object.keys(json.materials[0]) : [],
      texExt: Object.keys(json.materials?.[0]?.pbrMetallicRoughness?.baseColorTexture?.extensions || {}),
      copyright: json.asset?.copyright || '',
    });
  } catch (e) {
    return `tile format: could not be read (${e?.message || e}); first bytes ${[...new Uint8Array(buffer.slice(0, 8))].join(',')}`;
  }
}

function processTile(buffer, tile, region, draco, crop, segments) {
  const { prims, copyright } = extractPrimitives(parseTile(buffer), draco);
  const out = [];
  for (const p of prims) {
    let mesh = { pos: toLocal(p.pos, p.matrix, tile.transform, region), uv: p.uv, idx: p.idx };
    if (crop) mesh = cropMesh(mesh.pos, mesh.uv, mesh.idx, region.footprint, segments);
    if (!mesh) continue;
    mesh = compact(mesh.pos, mesh.uv, mesh.idx);
    if (!mesh.idx.length) continue;
    out.push({ ...mesh, image: p.image, color: p.color });
  }
  return { prims: out, copyright };
}

/**
 * @param {object} o
 * @param {import('./tileset.js').TilesApi} o.api
 * @param {number[][]} o.ring     selection outline as [lat, lng] corners
 * @param {object} o.draco        Draco decoder module
 * @param {number} [o.lod]        0 = finest available, n = n levels coarser
 * @param {boolean} [o.crop]      cut the model exactly at the selection outline
 * @param {boolean} [o.base]      close the cut with walls and a floor (needs crop)
 * @param {(p:object)=>void} [o.onProgress]
 * @param {(info:{tiles:number})=>Promise<boolean>|boolean} [o.confirm]  asked once the tile count is known
 */
export async function capture({ api, ring, draco, lod = 0, crop = true, base = false, onProgress = () => {}, confirm, debug = () => {} }) {
  const region = makeRegion(ring);
  const segments = crop && base ? [] : null;

  onProgress({ phase: 'scan', tiles: 0, tilesets: 0 });
  let maxError = 0;
  if (lod > 0) {
    const chain = await probeDetail(api, region.lat0, region.lon0);
    if (chain.length) maxError = chain[Math.max(0, chain.length - 1 - lod)] * 1.05;
    debug(`detail chain at centre (geometric error, coarse to fine): ${chain.map((v) => +v.toPrecision(4)).join(', ')} -> refine above ${+maxError.toPrecision(4)}`);
  }
  const tiles = await collectTiles(api, region, { maxError, onProgress: (p) => onProgress({ phase: 'scan', ...p }) });
  debug(`session ${api.session ? 'found' : 'NOT found'}; ${tiles.length} tiles, geometric error ${Math.min(...tiles.map((t) => t.geometricError))}..${Math.max(...tiles.map((t) => t.geometricError))}, depth ${Math.min(...tiles.map((t) => t.depth))}..${Math.max(...tiles.map((t) => t.depth))}, tile transforms: ${tiles.some((t) => t.transform) ? 'yes' : 'no'}`);
  if (tiles.length) debug(`first tile: ${new URL(tiles[0].url).pathname.slice(0, 80)}`);
  if (!tiles.length) throw new Error('No 3D data was found for this area.');
  if (confirm && !(await confirm({ tiles: tiles.length }))) throw new CancelledError();

  const results = new Array(tiles.length);
  const bytesBefore = api.bytes;
  let next = 0, done = 0, failed = 0, firstError = null;
  onProgress({ phase: 'download', done, total: tiles.length, bytes: 0 });
  const worker = async () => {
    while (next < tiles.length) {
      const i = next++;
      try {
        const buf = await api.binary(tiles[i].url);
        if (i === 0) debug(describeTile(buf));
        results[i] = processTile(buf, tiles[i], region, draco, crop, segments);
      } catch (e) {
        if (isAbort(e) || api.signal?.aborted) throw e;
        if (failed < 5) debug(`tile ${i} failed: ${e?.message || e}`);
        failed++;
        firstError ??= e;
      }
      done++;
      onProgress({ phase: 'download', done, total: tiles.length, bytes: api.bytes - bytesBefore });
    }
  };
  await Promise.all(Array.from({ length: Math.min(api.concurrency, tiles.length) }, worker));
  if (failed === tiles.length) throw firstError;

  onProgress({ phase: 'assemble' });
  const scene = { objects: [], materials: [], images: [], copyright: '', origin: null, bbox: null, stats: null };
  const credits = new Map();
  const plainMaterials = new Map();
  let triangles = 0, vertices = 0, minY = Infinity;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];

  results.forEach((res, i) => {
    if (!res) return;
    for (const c of res.copyright.split(';')) {
      const name = c.trim();
      if (name) credits.set(name, (credits.get(name) || 0) + 1);
    }
    const object = { name: `tile_${pad(i + 1)}`, prims: [] };
    const byImage = new Map();
    for (const p of res.prims) {
      let material;
      if (p.image) {
        material = byImage.get(p.image.key);
        if (material === undefined) {
          const n = scene.images.length + 1;
          scene.images.push({ name: `tex_${pad(n)}.${EXT[p.image.mimeType] || 'jpg'}`, bytes: p.image.bytes, mimeType: p.image.mimeType });
          material = scene.materials.length;
          scene.materials.push({ name: `mat_${pad(n)}`, image: n - 1, color: p.color });
          byImage.set(p.image.key, material);
        }
      } else {
        const key = p.color.join(',');
        material = plainMaterials.get(key);
        if (material === undefined) {
          material = scene.materials.length;
          scene.materials.push({ name: `plain_${pad(plainMaterials.size + 1, 2)}`, image: null, color: p.color });
          plainMaterials.set(key, material);
        }
      }
      for (let k = 0; k < p.pos.length; k += 3) {
        for (let a = 0; a < 3; a++) {
          const v = p.pos[k + a];
          if (v < min[a]) min[a] = v;
          if (v > max[a]) max[a] = v;
        }
      }
      triangles += p.idx.length / 3;
      vertices += p.pos.length / 3;
      object.prims.push({ pos: p.pos, uv: p.image ? p.uv : null, idx: p.idx, material });
    }
    if (object.prims.length) scene.objects.push(object);
  });
  if (!scene.objects.length) throw new Error('The tiles for this area contained no geometry inside the selection.');

  // Rest the model on the grid: the lowest point (or the underside of the base) becomes height 0.
  const fp = region.footprint;
  const thickness = segments ? Math.max(3, 0.04 * Math.max(fp.maxX - fp.minX, fp.maxY - fp.minY)) : 0;
  minY = min[1] - thickness;
  for (const o of scene.objects) for (const p of o.prims) for (let k = 1; k < p.pos.length; k += 3) p.pos[k] -= minY;
  max[1] -= minY;
  min[1] = 0;
  if (segments) {
    for (let k = 0; k < segments.length; k += 8) { segments[k + 1] -= minY; segments[k + 4] -= minY; }
    const mesh = buildBase(segments, fp, 0);
    scene.materials.push({ name: 'base', image: null, color: [0.13, 0.14, 0.16, 1] });
    scene.objects.push({ name: 'base', prims: [{ ...mesh, material: scene.materials.length - 1 }] });
    triangles += mesh.idx.length / 3;
    vertices += mesh.pos.length / 3;
  }

  const originEcef = add(llaToEcef(region.lat0, region.lon0, 0), scale(region.axes.up, minY));
  const [lat, lon, height] = ecefToLla(...originEcef);
  scene.origin = { lat, lon, height };
  scene.bbox = { min, max };
  scene.copyright = [...credits.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name).join('; ');
  debug(`assembled: ${triangles} triangles, ${scene.images.length} textures, ${failed} failed tiles, bbox ${min.map((v) => v.toFixed(1))} .. ${max.map((v) => v.toFixed(1))}`);
  scene.stats = {
    tiles: tiles.length,
    failed,
    triangles,
    vertices,
    textures: scene.images.length,
    downloaded: api.bytes - bytesBefore,
    width: fp.maxX - fp.minX,
    depth: fp.maxY - fp.minY,
    area: fp.area,
    height: max[1],
    finestError: Math.min(...tiles.map((t) => t.geometricError)),
    coarsestError: Math.max(...tiles.map((t) => t.geometricError)),
  };
  return scene;
}

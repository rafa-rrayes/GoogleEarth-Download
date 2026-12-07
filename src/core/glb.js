// Reads a tile (binary glTF, optionally wrapped in b3dm) into plain triangle data:
// positions, UVs, indices, the node transform and the raw bytes of the colour texture.

import { IDENTITY, mat4FromTRS, mat4Mul, mat4Translation } from './geo.js';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const B3DM_MAGIC = 0x6d643362; // 'b3dm'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT = {
  5120: { size: 1, get: 'getInt8', max: 127, signed: true },
  5121: { size: 1, get: 'getUint8', max: 255 },
  5122: { size: 2, get: 'getInt16', max: 32767, signed: true },
  5123: { size: 2, get: 'getUint16', max: 65535 },
  5125: { size: 4, get: 'getUint32', max: 4294967295 },
  5126: { size: 4, get: 'getFloat32' },
};
const TYPE_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

const text = new TextDecoder();

export function parseTile(buffer) {
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 20) throw new Error('Tile is too small to be a model');
  const magic = dv.getUint32(0, true);
  if (magic === B3DM_MAGIC) {
    const ftJson = dv.getUint32(12, true), ftBin = dv.getUint32(16, true);
    const btJson = dv.getUint32(20, true), btBin = dv.getUint32(24, true);
    const glb = parseTile(u8.subarray(28 + ftJson + ftBin + btJson + btBin));
    if (ftJson) {
      try {
        const ft = JSON.parse(text.decode(u8.subarray(28, 28 + ftJson)));
        if (Array.isArray(ft.RTC_CENTER)) glb.rtcCenter = ft.RTC_CENTER;
      } catch { /* feature table is optional */ }
    }
    return glb;
  }
  if (magic !== GLB_MAGIC) throw new Error('Tile is not a binary glTF model');
  if (dv.getUint32(4, true) !== 2) throw new Error('Unsupported glTF version');
  let off = 12, json = null, bin = null;
  while (off + 8 <= u8.byteLength) {
    const len = dv.getUint32(off, true);
    const type = dv.getUint32(off + 4, true);
    const chunk = u8.subarray(off + 8, off + 8 + len);
    if (type === CHUNK_JSON) json = JSON.parse(text.decode(chunk));
    else if (type === CHUNK_BIN && !bin) bin = chunk;
    off += 8 + len;
  }
  if (!json) throw new Error('Tile has no glTF JSON chunk');
  return { json, bin: bin || new Uint8Array(0) };
}

function bufferViewBytes(gltf, bin, index) {
  const bv = gltf.bufferViews?.[index];
  if (!bv) throw new Error('Missing bufferView');
  if ((bv.buffer ?? 0) !== 0 || gltf.buffers?.[0]?.uri) throw new Error('External glTF buffers are not supported');
  return bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
}

/** Reads an accessor into a Float32Array (normalised if the accessor says so) or a Uint32Array. */
function readAccessor(gltf, bin, index, asFloat) {
  const acc = gltf.accessors?.[index];
  if (!acc) throw new Error('Missing accessor');
  const comp = COMPONENT[acc.componentType];
  const n = TYPE_SIZE[acc.type];
  if (!comp || !n) throw new Error('Unsupported accessor type');
  const out = asFloat ? new Float32Array(acc.count * n) : new Uint32Array(acc.count * n);
  if (acc.bufferView === undefined) return out;
  const bv = gltf.bufferViews[acc.bufferView];
  const bytes = bufferViewBytes(gltf, bin, acc.bufferView);
  const stride = bv.byteStride || comp.size * n;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + (acc.byteOffset || 0));
  const norm = asFloat && acc.normalized && comp.max ? 1 / comp.max : 0;
  for (let i = 0; i < acc.count; i++) {
    for (let c = 0; c < n; c++) {
      let v = dv[comp.get](i * stride + c * comp.size, true);
      if (norm) v = comp.signed ? Math.max(v * norm, -1) : v * norm;
      out[i * n + c] = v;
    }
  }
  return out;
}

function normalizeInPlace(arr, acc) {
  const comp = COMPONENT[acc?.componentType];
  if (!acc?.normalized || !comp?.max) return arr;
  const k = 1 / comp.max;
  for (let i = 0; i < arr.length; i++) arr[i] = comp.signed ? Math.max(arr[i] * k, -1) : arr[i] * k;
  return arr;
}

function decodeDraco(draco, bytes, ext, gltf, prim, uvSemantic) {
  const decoder = new draco.Decoder();
  const buffer = new draco.DecoderBuffer();
  let geom = null;
  try {
    buffer.Init(bytes, bytes.byteLength);
    if (decoder.GetEncodedGeometryType(buffer) !== draco.TRIANGULAR_MESH) throw new Error('Draco data is not a triangle mesh');
    geom = new draco.Mesh();
    const status = decoder.DecodeBufferToMesh(buffer, geom);
    if (!status.ok() || !geom.ptr) throw new Error('Draco decode failed: ' + status.error_msg());

    const numPoints = geom.num_points();
    const readFloat = (semantic) => {
      const id = ext.attributes?.[semantic];
      if (id === undefined) return null;
      const attr = decoder.GetAttributeByUniqueId(geom, id);
      const comps = attr.num_components();
      const count = numPoints * comps;
      const ptr = draco._malloc(count * 4);
      try {
        decoder.GetAttributeDataArrayForAllPoints(geom, attr, draco.DT_FLOAT32, count * 4, ptr);
        const data = new Float32Array(draco.HEAPF32.buffer, ptr, count).slice();
        return { data: normalizeInPlace(data, gltf.accessors?.[prim.attributes?.[semantic]]), comps };
      } finally {
        draco._free(ptr);
      }
    };

    const p = readFloat('POSITION');
    if (!p || p.comps !== 3) throw new Error('Draco mesh has no usable positions');
    const t = readFloat(uvSemantic);
    const numIndices = geom.num_faces() * 3;
    const ptr = draco._malloc(numIndices * 4);
    let idx;
    try {
      decoder.GetTrianglesUInt32Array(geom, numIndices * 4, ptr);
      idx = new Uint32Array(draco.HEAPU32.buffer, ptr, numIndices).slice();
    } finally {
      draco._free(ptr);
    }
    return { pos: p.data, uv: t && t.comps >= 2 ? (t.comps === 2 ? t.data : takeTwo(t.data, t.comps)) : null, idx };
  } finally {
    if (geom) draco.destroy(geom);
    draco.destroy(buffer);
    draco.destroy(decoder);
  }
}

function takeTwo(data, comps) {
  const out = new Float32Array((data.length / comps) * 2);
  for (let i = 0, j = 0; i < data.length; i += comps, j += 2) { out[j] = data[i]; out[j + 1] = data[i + 1]; }
  return out;
}

function trianglesFromMode(idx, mode) {
  if (mode === 4) return idx.length % 3 ? idx.subarray(0, idx.length - (idx.length % 3)) : idx;
  const n = Math.max(0, idx.length - 2);
  const out = new Uint32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (mode === 5) { // strip
      out[i * 3] = idx[i + (i & 1)];
      out[i * 3 + 1] = idx[i + 1 - (i & 1)];
      out[i * 3 + 2] = idx[i + 2];
    } else { // fan
      out[i * 3] = idx[0];
      out[i * 3 + 1] = idx[i + 1];
      out[i * 3 + 2] = idx[i + 2];
    }
  }
  return out;
}

function applyTextureTransform(uv, tt) {
  const [ox, oy] = tt.offset || [0, 0];
  const [sx, sy] = tt.scale || [1, 1];
  const r = tt.rotation || 0;
  const c = Math.cos(r), s = Math.sin(r);
  for (let i = 0; i < uv.length; i += 2) {
    const u = uv[i] * sx, v = uv[i + 1] * sy;
    uv[i] = c * u + s * v + ox;
    uv[i + 1] = -s * u + c * v + oy;
  }
}

function dataUriBytes(uri) {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(uri);
  if (!m || !m[2]) return null;
  const bin = atob(m[3]);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return { bytes: out, mimeType: m[1] || 'image/jpeg' };
}

function sniffMime(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp';
  if (bytes[0] === 0xab && bytes[1] === 0x4b) return 'image/ktx2';
  return null;
}

function readImage(gltf, bin, texInfo, cache) {
  const tex = gltf.textures?.[texInfo.index];
  if (!tex) return null;
  const source = tex.source ?? tex.extensions?.EXT_texture_webp?.source ?? tex.extensions?.KHR_texture_basisu?.source;
  if (source === undefined) return null;
  if (cache.has(source)) return cache.get(source);
  const img = gltf.images?.[source];
  let out = null;
  if (img?.bufferView !== undefined) {
    const bytes = bufferViewBytes(gltf, bin, img.bufferView).slice();
    out = { key: source, bytes, mimeType: sniffMime(bytes) || img.mimeType || 'image/jpeg' };
  } else if (typeof img?.uri === 'string' && img.uri.startsWith('data:')) {
    const d = dataUriBytes(img.uri);
    if (d) out = { key: source, bytes: d.bytes, mimeType: sniffMime(d.bytes) || d.mimeType };
  }
  cache.set(source, out);
  return out;
}

function readPrimitive(gltf, bin, prim, draco, imageCache) {
  const mode = prim.mode ?? 4;
  if (mode !== 4 && mode !== 5 && mode !== 6) return null;
  const material = gltf.materials?.[prim.material];
  const pbr = material?.pbrMetallicRoughness || {};
  const texInfo = pbr.baseColorTexture;
  const uvSemantic = 'TEXCOORD_' + (texInfo?.extensions?.KHR_texture_transform?.texCoord ?? texInfo?.texCoord ?? 0);

  let pos, uv, idx;
  const dracoExt = prim.extensions?.KHR_draco_mesh_compression;
  if (dracoExt) {
    if (!draco) throw new Error('Tile is Draco-compressed but no decoder is loaded');
    ({ pos, uv, idx } = decodeDraco(draco, bufferViewBytes(gltf, bin, dracoExt.bufferView), dracoExt, gltf, prim, uvSemantic));
  } else {
    if (prim.attributes?.POSITION === undefined) return null;
    pos = readAccessor(gltf, bin, prim.attributes.POSITION, true);
    uv = prim.attributes[uvSemantic] !== undefined ? readAccessor(gltf, bin, prim.attributes[uvSemantic], true) : null;
    if (prim.indices !== undefined) idx = readAccessor(gltf, bin, prim.indices, false);
    else {
      idx = new Uint32Array(pos.length / 3);
      for (let i = 0; i < idx.length; i++) idx[i] = i;
    }
  }
  idx = trianglesFromMode(idx, mode);
  if (!idx.length || !pos.length) return null;
  if (uv && uv.length !== (pos.length / 3) * 2) uv = null;
  const tt = texInfo?.extensions?.KHR_texture_transform;
  if (uv && tt) applyTextureTransform(uv, tt);

  return {
    pos,
    uv,
    idx,
    image: texInfo && uv ? readImage(gltf, bin, texInfo, imageCache) : null,
    color: Array.isArray(pbr.baseColorFactor) ? pbr.baseColorFactor.slice(0, 4) : [1, 1, 1, 1],
    matrix: IDENTITY,
  };
}

/**
 * Returns { prims, copyright, skipped }. Each primitive carries `matrix`: its node's world transform in the
 * tile's own (glTF, Y-up) frame.
 */
export function extractPrimitives(tile, draco) {
  const { json: gltf, bin } = tile;
  const prims = [];
  let skipped = 0;
  const imageCache = new Map();
  const nodes = gltf.nodes || [];
  let base = IDENTITY;
  const rtc = tile.rtcCenter || gltf.extensions?.CESIUM_RTC?.center;
  // RTC centres are given in the tileset (Z-up) frame; undo the Y-up to Z-up swap so it can sit in the node chain.
  if (Array.isArray(rtc)) base = mat4Translation([rtc[0], rtc[2], -rtc[1]]);

  const walk = (ni, parent, guard) => {
    const node = nodes[ni];
    if (!node || guard > 64) return;
    const local = Array.isArray(node.matrix) ? node.matrix : mat4FromTRS(node.translation, node.rotation, node.scale);
    const world = mat4Mul(parent, local);
    if (node.mesh !== undefined) {
      for (const prim of gltf.meshes?.[node.mesh]?.primitives || []) {
        const p = readPrimitive(gltf, bin, prim, draco, imageCache);
        if (p) { p.matrix = world; prims.push(p); } else skipped++;
      }
    }
    for (const child of node.children || []) walk(child, world, guard + 1);
  };

  let roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes;
  if (!roots) {
    const isChild = new Set(nodes.flatMap((n) => n.children || []));
    roots = nodes.map((_, i) => i).filter((i) => !isChild.has(i));
  }
  for (const r of roots) walk(r, base, 0);
  return { prims, skipped, copyright: typeof gltf.asset?.copyright === 'string' ? gltf.asset.copyright : '' };
}

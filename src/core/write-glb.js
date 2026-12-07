// Writes a captured scene as one binary glTF (.glb): geometry plus the original texture bytes, untouched.

import { mergeByMaterial } from './atlas.js';

const enc = new TextEncoder();

/**
 * @returns {{ parts: Uint8Array[], byteLength: number }} pieces to hand to `new Blob(parts)`
 */
export function buildGlb(scene, { join = true, name = 'Mapper' } = {}) {
  const json = {
    asset: { version: '2.0', generator: 'Mapper (Google Photorealistic 3D Tiles)' },
    scene: 0,
    scenes: [{ name, nodes: [0] }],
    nodes: [],
    meshes: [],
    materials: [],
    textures: [],
    images: [],
    samplers: [],
    accessors: [],
    bufferViews: [],
    buffers: [{ byteLength: 0 }],
  };
  if (scene.copyright) json.asset.copyright = scene.copyright;
  if (scene.origin) json.asset.extras = { origin: scene.origin, axes: '+X east, +Y up, -Z north, metres' };

  const parts = [];
  let offset = 0;
  const addView = (typed, target) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    const padLen = (4 - (offset % 4)) % 4;
    if (padLen) { parts.push(new Uint8Array(padLen)); offset += padLen; }
    const view = { buffer: 0, byteOffset: offset, byteLength: bytes.byteLength };
    if (target) view.target = target;
    json.bufferViews.push(view);
    parts.push(bytes);
    offset += bytes.byteLength;
    return json.bufferViews.length - 1;
  };

  const primitive = (p) => {
    const count = p.pos.length / 3;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.pos.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        const v = p.pos[i + a];
        if (v < min[a]) min[a] = v;
        if (v > max[a]) max[a] = v;
      }
    }
    const attributes = {};
    json.accessors.push({ bufferView: addView(p.pos, 34962), componentType: 5126, count, type: 'VEC3', min, max });
    attributes.POSITION = json.accessors.length - 1;
    if (p.uv) {
      json.accessors.push({ bufferView: addView(p.uv, 34962), componentType: 5126, count, type: 'VEC2' });
      attributes.TEXCOORD_0 = json.accessors.length - 1;
    }
    const small = count <= 65535;
    const idx = small ? Uint16Array.from(p.idx) : p.idx;
    json.accessors.push({ bufferView: addView(idx, 34963), componentType: small ? 5123 : 5125, count: idx.length, type: 'SCALAR' });
    return { attributes, indices: json.accessors.length - 1, material: p.material, mode: 4 };
  };

  if (join) {
    json.meshes.push({ name, primitives: mergeByMaterial(scene.objects.flatMap((o) => o.prims)).map(primitive) });
    json.nodes.push({ name, mesh: 0 });
  } else {
    json.nodes.push({ name, children: scene.objects.map((_, i) => i + 1) });
    scene.objects.forEach((o, i) => {
      json.meshes.push({ name: o.name, primitives: mergeByMaterial(o.prims).map(primitive) });
      json.nodes.push({ name: o.name, mesh: i });
    });
  }

  scene.images.forEach((img) => {
    json.images.push({ name: img.name, mimeType: img.mimeType, bufferView: addView(img.bytes) });
    json.textures.push({ sampler: 0, source: json.images.length - 1 });
  });
  if (json.textures.length) json.samplers.push({ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 });

  for (const m of scene.materials) {
    const pbr = { metallicFactor: 0, roughnessFactor: 1 };
    if (m.image !== null && m.image !== undefined) pbr.baseColorTexture = { index: m.image };
    if (m.color && m.color.some((c) => c !== 1)) pbr.baseColorFactor = m.color;
    json.materials.push({ name: m.name, pbrMetallicRoughness: pbr });
  }

  const tailPad = (4 - (offset % 4)) % 4;
  if (tailPad) { parts.push(new Uint8Array(tailPad)); offset += tailPad; }
  json.buffers[0].byteLength = offset;
  for (const key of ['textures', 'images', 'samplers', 'materials']) if (!json[key].length) delete json[key];

  let jsonBytes = enc.encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPad) {
    const padded = new Uint8Array(jsonBytes.length + jsonPad).fill(0x20);
    padded.set(jsonBytes);
    jsonBytes = padded;
  }
  const total = 12 + 8 + jsonBytes.length + 8 + offset;
  if (total > 0xffffffff) throw new Error('The model is larger than 4 GB, which a GLB file cannot hold. Export a smaller area.');
  const head = new DataView(new ArrayBuffer(20));
  head.setUint32(0, 0x46546c67, true);
  head.setUint32(4, 2, true);
  head.setUint32(8, total, true);
  head.setUint32(12, jsonBytes.length, true);
  head.setUint32(16, 0x4e4f534a, true);
  const binHead = new DataView(new ArrayBuffer(8));
  binHead.setUint32(0, offset, true);
  binHead.setUint32(4, 0x004e4942, true);
  return { parts: [new Uint8Array(head.buffer), jsonBytes, new Uint8Array(binHead.buffer), ...parts], byteLength: total };
}

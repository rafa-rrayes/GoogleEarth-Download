// Texture atlases: packs the many small per-tile textures onto a few large pages and rewrites the UVs,
// so the exported model has a handful of materials instead of hundreds.

/** Width and height straight from a JPEG or PNG header, without decoding the image. */
export function imageSize(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let o = 2;
    while (o + 9 < bytes.length) {
      if (bytes[o] !== 0xff) { o++; continue; }
      const marker = bytes[o + 1];
      if (marker === 0xff) { o++; continue; }
      if ((marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) { o += 2; continue; }
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { height: dv.getUint16(o + 5), width: dv.getUint16(o + 7) };
      o += 2 + dv.getUint16(o + 2);
    }
  }
  return null;
}

const nextPow2 = (v) => 2 ** Math.ceil(Math.log2(Math.max(1, v)));

/**
 * Shelf packing. `items` are { w, h } in pixels; each gets `gutter` pixels of breathing room on every side.
 * Returns { pages: [{ width, height }], placements: [{ page, x, y }] } with placements in item order.
 */
export function packShelves(items, pageSize, gutter = 4) {
  const order = items.map((_, i) => i).sort((a, b) => items[b].h - items[a].h || items[b].w - items[a].w);
  const placements = new Array(items.length);
  const pages = [];
  let page = null, x = 0, y = 0, shelf = 0;
  const open = () => { page = { usedW: 0, usedH: 0 }; pages.push(page); x = 0; y = 0; shelf = 0; };
  open();
  for (const i of order) {
    const w = items[i].w + gutter * 2, h = items[i].h + gutter * 2;
    if (x + w > pageSize) { x = 0; y += shelf; shelf = 0; }
    if (y + h > pageSize) open();
    placements[i] = { page: pages.length - 1, x: x + gutter, y: y + gutter };
    x += w;
    shelf = Math.max(shelf, h);
    page.usedW = Math.max(page.usedW, x);
    page.usedH = Math.max(page.usedH, y + shelf);
  }
  return {
    pages: pages.map((p) => ({ width: Math.min(pageSize, nextPow2(p.usedW)), height: Math.min(pageSize, nextPow2(p.usedH)) })),
    placements,
  };
}

/**
 * Works out which textures can go on atlas pages and where. Pure bookkeeping, no pixels touched.
 * A texture stays on its own when its size is unknown, it is too big for a page, or its UVs tile.
 */
export function planAtlases(scene, { pageSize = 8192, scale = 1, gutter = 4 } = {}) {
  const sizes = scene.images.map((img) => imageSize(img.bytes));
  const eligible = sizes.map((s) => !!s && s.width > 0 && s.height > 0);
  for (const o of scene.objects) {
    for (const p of o.prims) {
      const image = scene.materials[p.material].image;
      if (image === null || image === undefined || !eligible[image] || !p.uv) continue;
      for (let i = 0; i < p.uv.length; i++) {
        const v = p.uv[i];
        if (!(v >= -0.002 && v <= 1.002)) { eligible[image] = false; break; }
      }
    }
  }
  const items = [], itemImage = [];
  scene.images.forEach((img, i) => {
    if (!eligible[i]) return;
    const w = Math.max(1, Math.round(sizes[i].width * scale)), h = Math.max(1, Math.round(sizes[i].height * scale));
    if (w + gutter * 2 > pageSize || h + gutter * 2 > pageSize) { eligible[i] = false; return; }
    items.push({ w, h });
    itemImage.push(i);
  });
  const { pages, placements } = packShelves(items, pageSize, gutter);
  const slots = new Array(scene.images.length).fill(null);
  itemImage.forEach((img, k) => { slots[img] = { ...placements[k], w: items[k].w, h: items[k].h }; });
  return { pages: items.length ? pages : [], slots, gutter };
}

/**
 * Rebuilds the scene around finished atlas pages. `pageImages[i]` is { bytes, mimeType } for plan.pages[i].
 * Geometry arrays are shared with the input scene; only UVs are copied.
 */
export function applyAtlases(scene, plan, pageImages) {
  const images = pageImages.map((img, i) => ({ name: `atlas_${String(i + 1).padStart(2, '0')}.jpg`, ...img }));
  const materials = pageImages.map((_, i) => ({ name: `atlas_${String(i + 1).padStart(2, '0')}`, image: i, color: [1, 1, 1, 1] }));
  const imageMap = new Map();
  const materialMap = scene.materials.map((m) => {
    if (m.image !== null && m.image !== undefined && plan.slots[m.image]) return plan.slots[m.image].page;
    let image = null;
    if (m.image !== null && m.image !== undefined) {
      if (!imageMap.has(m.image)) { imageMap.set(m.image, images.length); images.push(scene.images[m.image]); }
      image = imageMap.get(m.image);
    }
    materials.push({ ...m, image });
    return materials.length - 1;
  });
  const objects = scene.objects.map((o) => ({
    name: o.name,
    prims: o.prims.map((p) => {
      const slot = plan.slots[scene.materials[p.material].image ?? -1];
      if (!slot || !p.uv) return { ...p, material: materialMap[p.material] };
      const page = plan.pages[slot.page];
      const uv = new Float32Array(p.uv.length);
      for (let i = 0; i < uv.length; i += 2) {
        uv[i] = (slot.x + Math.min(1, Math.max(0, p.uv[i])) * slot.w) / page.width;
        uv[i + 1] = (slot.y + Math.min(1, Math.max(0, p.uv[i + 1])) * slot.h) / page.height;
      }
      return { ...p, uv, material: slot.page };
    }),
  }));
  return { ...scene, objects, materials, images };
}

/** Paints the atlas pages (needs OffscreenCanvas + createImageBitmap, i.e. a browser) and returns the new scene. */
export async function bakeAtlases(scene, options = {}, onProgress = () => {}) {
  const plan = planAtlases(scene, options);
  if (!plan.pages.length) return scene;
  const quality = options.quality ?? 0.92;
  const g = plan.gutter;
  const total = plan.slots.filter(Boolean).length;
  let done = 0;
  const pageImages = [];
  for (let pi = 0; pi < plan.pages.length; pi++) {
    const page = plan.pages[pi];
    const canvas = new OffscreenCanvas(page.width, page.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#2b2b2b';
    ctx.fillRect(0, 0, page.width, page.height);
    ctx.imageSmoothingQuality = 'high';
    for (let i = 0; i < plan.slots.length; i++) {
      const slot = plan.slots[i];
      if (!slot || slot.page !== pi) continue;
      const img = scene.images[i];
      const bmp = await createImageBitmap(new Blob([img.bytes], { type: img.mimeType }));
      // A slightly enlarged copy underneath gives every tile a border of its own colours, so neighbours
      // never bleed into each other when the texture is filtered or mip-mapped.
      ctx.drawImage(bmp, slot.x - g, slot.y - g, slot.w + g * 2, slot.h + g * 2);
      ctx.drawImage(bmp, slot.x, slot.y, slot.w, slot.h);
      bmp.close();
      onProgress({ done: ++done, total });
    }
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    pageImages.push({ bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: 'image/jpeg' });
  }
  return applyAtlases(scene, plan, pageImages);
}

/** Joins primitives that share a material into one primitive each. */
export function mergeByMaterial(prims) {
  const groups = new Map();
  for (const p of prims) {
    const key = p.material + (p.uv ? 'u' : 'n');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length === 1) { out.push(list[0]); continue; }
    let nV = 0, nI = 0;
    for (const p of list) { nV += p.pos.length / 3; nI += p.idx.length; }
    const pos = new Float32Array(nV * 3), idx = new Uint32Array(nI);
    const uv = list[0].uv ? new Float32Array(nV * 2) : null;
    let vo = 0, io = 0;
    for (const p of list) {
      pos.set(p.pos, vo * 3);
      if (uv) uv.set(p.uv, vo * 2);
      for (let i = 0; i < p.idx.length; i++) idx[io + i] = p.idx[i] + vo;
      vo += p.pos.length / 3;
      io += p.idx.length;
    }
    out.push({ pos, uv, idx, material: list[0].material });
  }
  return out;
}

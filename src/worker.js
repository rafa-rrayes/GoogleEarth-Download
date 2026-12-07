// Background worker: all downloading, decoding, texture packing and file writing happens here so the
// page (map, preview) stays responsive.

import { TilesApi, GOOGLE_ROOT, isAbort } from './core/tileset.js';
import { capture } from './core/pipeline.js';
import { buildGlb } from './core/write-glb.js';
import { buildFbx } from './core/write-fbx.js';
import { bakeAtlases } from './core/atlas.js';

let dracoPromise = null;
let api = null;
let scene = null;
let baked = new Map();
let abort = null;
let pendingConfirm = null;

const post = (msg) => self.postMessage(msg);
const debug = (text) => post({ type: 'debug', text });

function loadDraco() {
  dracoPromise ??= (async () => {
    importScripts('vendor/draco/draco_wasm_wrapper.js');
    const wasmBinary = await (await fetch('vendor/draco/draco_decoder.wasm')).arrayBuffer();
    // The module object is thenable in some builds, so it is wrapped before being handed to a promise.
    const { module } = await new Promise((resolve) => {
      self.DracoDecoderModule({ wasmBinary, onModuleLoaded: (m) => resolve({ module: m }) });
    });
    return module;
  })();
  return dracoPromise;
}

function getApi(apiKey, rootUrl) {
  const fresh = api && api.apiKey === apiKey && api.rootUrl === rootUrl && Date.now() - api.created < 2 * 3600 * 1000;
  if (!fresh) api = new TilesApi({ apiKey, rootUrl });
  return api;
}

async function runCapture(msg) {
  abort?.abort();
  abort = new AbortController();
  const mine = abort;
  scene = null;
  baked = new Map();
  try {
    const draco = await loadDraco();
    const tiles = getApi(msg.apiKey, msg.rootUrl || GOOGLE_ROOT);
    tiles.signal = mine.signal;
    const result = await capture({
      api: tiles,
      ring: msg.ring,
      draco,
      lod: msg.lod,
      crop: msg.crop,
      base: msg.base,
      debug,
      onProgress: (p) => post({ type: 'progress', ...p }),
      confirm: ({ tiles: count }) => {
        if (count <= msg.confirmAbove) return true;
        return new Promise((resolve) => {
          pendingConfirm = resolve;
          mine.signal.addEventListener('abort', () => resolve(false), { once: true });
          post({ type: 'confirm', tiles: count });
        });
      },
    });
    if (mine.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    scene = result;
    post({ type: 'captured', stats: result.stats, copyright: result.copyright, origin: result.origin });
  } catch (e) {
    if (isAbort(e) || mine.signal.aborted) post({ type: 'cancelled' });
    else {
      // A session the server no longer accepts should not be reused for the next attempt.
      if (e?.status === 400 || e?.status === 401 || e?.status === 403) api = null;
      debug(`capture failed: ${e?.stack || e}`);
      post({ type: 'error', message: e?.message || String(e), status: e?.status ?? null });
    }
  }
}

async function runBuild(msg) {
  try {
    if (!scene) throw new Error('Nothing has been captured yet.');
    let s = scene;
    if (msg.textures?.mode === 'atlas' && scene.images.length > 1) {
      const key = `${msg.textures.pageSize}:${msg.textures.scale}`;
      if (!baked.has(key)) {
        baked.set(key, bakeAtlases(scene, { pageSize: msg.textures.pageSize, scale: msg.textures.scale }, (p) =>
          post({ type: 'progress', phase: 'atlas', ...p })));
        baked.get(key).catch(() => baked.delete(key));
      }
      s = await baked.get(key);
    }
    post({ type: 'progress', phase: 'write', format: msg.format });
    const out = msg.format === 'fbx' ? await buildFbx(s, { join: msg.join, name: msg.name }) : buildGlb(s, { join: msg.join, name: msg.name });
    const blob = new Blob(out.parts, { type: msg.format === 'fbx' ? 'application/octet-stream' : 'model/gltf-binary' });
    post({ type: 'built', id: msg.id, blob, materials: s.materials.length, textures: s.images.length });
  } catch (e) {
    debug(`build failed: ${e?.stack || e}`);
    post({ type: 'buildError', id: msg.id, message: e?.message || String(e) });
  }
}

self.onmessage = ({ data }) => {
  if (data.type === 'capture') runCapture(data);
  else if (data.type === 'cancel') abort?.abort();
  else if (data.type === 'confirm') { pendingConfirm?.(data.ok); pendingConfirm = null; }
  else if (data.type === 'build') runBuild(data);
};

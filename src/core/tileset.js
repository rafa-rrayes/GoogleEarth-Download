// Talks to a 3D Tiles server (Google's Photorealistic 3D Tiles by default) and walks the tileset tree
// to find the tiles that cover a region at a chosen level of detail.

import { IDENTITY, mat4Mul, makeRegion, ringFromBounds, volumeIntersectsRegion } from './geo.js';

export const GOOGLE_ROOT = 'https://tile.googleapis.com/v1/3dtiles/root.json';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export const isAbort = (e) => e?.name === 'AbortError';

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); }, { once: true });
  });

export class TilesApi {
  constructor({ apiKey = '', rootUrl = GOOGLE_ROOT, fetchFn, concurrency = 8, cacheBytes = 384 * 1024 * 1024 } = {}) {
    this.apiKey = apiKey;
    this.rootUrl = rootUrl;
    this.origin = new URL(rootUrl).origin;
    this.fetchFn = fetchFn || ((...a) => fetch(...a));
    this.concurrency = concurrency;
    this.session = null;
    this.signal = undefined;
    this.created = Date.now();
    this.bytes = 0;
    this.requests = 0;
    this._active = 0;
    this._queue = [];
    this._tilesets = new Map();
    this._tiles = new Map();
    this._tileBytes = 0;
    this.cacheBytes = cacheBytes;
  }

  /** Adds the API key and the session token to requests that go to the tile server (and only there). */
  sign(url) {
    const u = new URL(url);
    if (u.origin !== this.origin) return u.toString();
    if (this.apiKey && !u.searchParams.has('key')) u.searchParams.set('key', this.apiKey);
    if (this.session && !u.searchParams.has('session')) u.searchParams.set('session', this.session);
    return u.toString();
  }

  async _acquire() {
    if (this._active < this.concurrency) { this._active++; return; }
    await new Promise((resolve) => this._queue.push(resolve));
  }

  _release() {
    const next = this._queue.shift();
    if (next) next(); else this._active--;
  }

  async _request(url, type) {
    await this._acquire();
    try {
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        this.signal?.throwIfAborted();
        if (attempt) await sleep(400 * 2 ** attempt, this.signal);
        let res;
        try {
          this.requests++;
          res = await this.fetchFn(this.sign(url), { signal: this.signal });
        } catch (e) {
          if (isAbort(e) || this.signal?.aborted) throw e;
          lastErr = new ApiError('Network error while contacting the tile server. Check your connection.', 0);
          continue;
        }
        if (res.ok) {
          if (type === 'json') return await res.json();
          const buf = await res.arrayBuffer();
          this.bytes += buf.byteLength;
          return buf;
        }
        let detail = '';
        try {
          const body = await res.json();
          detail = body?.error?.message || '';
        } catch { /* not JSON */ }
        lastErr = new ApiError(detail || `Tile server answered ${res.status} ${res.statusText || ''}`.trim(), res.status);
        if (res.status !== 429 && res.status < 500) break;
      }
      throw lastErr;
    } finally {
      this._release();
    }
  }

  /** Fetches (and caches) a tileset JSON. Resolves to { data, url }. */
  tileset(url) {
    let p = this._tilesets.get(url);
    if (!p) {
      p = this._request(url, 'json').then((data) => {
        if (!this.session) this.session = findSession(data?.root, url);
        return { data, url };
      });
      p.catch(() => this._tilesets.delete(url));
      this._tilesets.set(url, p);
    }
    return p;
  }

  root() {
    return this.tileset(this.rootUrl);
  }

  /** Fetches a tile. Recently used tiles stay in memory so re-capturing an area with other settings is instant. */
  async binary(url) {
    const hit = this._tiles.get(url);
    if (hit) {
      this._tiles.delete(url);
      this._tiles.set(url, hit);
      return hit;
    }
    const buf = await this._request(url, 'binary');
    this._tiles.set(url, buf);
    this._tileBytes += buf.byteLength;
    for (const [key, old] of this._tiles) {
      if (this._tileBytes <= this.cacheBytes) break;
      this._tiles.delete(key);
      this._tileBytes -= old.byteLength;
    }
    return buf;
  }
}

/** Google hands out a session token inside the first content URIs of the root tileset. */
function findSession(root, base) {
  const stack = root ? [root] : [];
  while (stack.length) {
    const tile = stack.pop();
    for (const uri of contentUris(tile)) {
      try {
        const s = new URL(uri, base).searchParams.get('session');
        if (s) return s;
      } catch { /* ignore malformed uri */ }
    }
    if (tile.children) stack.push(...tile.children);
  }
  return null;
}

function contentUris(tile) {
  const out = [];
  const push = (c) => {
    const u = c && (c.uri ?? c.url);
    if (typeof u === 'string' && u) out.push(u);
  };
  push(tile.content);
  if (Array.isArray(tile.contents)) tile.contents.forEach(push);
  return out;
}

function isTilesetUri(uri, base) {
  try {
    return new URL(uri, base).pathname.toLowerCase().endsWith('.json');
  } catch {
    return false;
  }
}

function splitContent(tile, base) {
  const models = [];
  const external = [];
  for (const uri of contentUris(tile)) {
    const abs = new URL(uri, base).toString();
    (isTilesetUri(uri, base) ? external : models).push(abs);
  }
  return { models, external };
}

/**
 * Collects the model tiles that cover `region`.
 * A tile is refined into its children while its geometric error is above `maxError` (0 = go to the leaves).
 */
export async function collectTiles(api, region, { maxError = 0, maxTiles = 60000, onProgress } = {}) {
  const out = [];
  let tilesets = 0;
  const report = () => onProgress?.({ tiles: out.length, tilesets });

  async function visit(tile, base, parentXf, parentRefine, depth) {
    if (!tile) return;
    const xf = tile.transform ? mat4Mul(parentXf, tile.transform) : parentXf;
    if (!volumeIntersectsRegion(tile.boundingVolume, xf, region)) return;
    const refine = String(tile.refine || parentRefine || 'REPLACE').toUpperCase();
    const { models, external } = splitContent(tile, base);
    const kids = tile.children || [];
    const err = Number(tile.geometricError) || 0;
    const descend = kids.length > 0 && (err > maxError || models.length === 0);
    const pending = [];
    for (const url of external) {
      pending.push(
        api.tileset(url).then(({ data }) => {
          tilesets++;
          report();
          return visit(data.root, url, xf, refine, depth + 1);
        }),
      );
    }
    if (descend) for (const kid of kids) pending.push(visit(kid, base, xf, refine, depth + 1));
    if (models.length && (!descend || refine === 'ADD')) {
      for (const url of models) out.push({ url, geometricError: err, depth, transform: xf === IDENTITY ? null : xf });
      if (out.length > maxTiles) {
        throw new Error(`This area needs more than ${maxTiles.toLocaleString()} tiles. Pick a smaller area or a lower level of detail.`);
      }
      report();
    }
    await Promise.all(pending);
  }

  const { data, url } = await api.root();
  await visit(data.root, url, IDENTITY, 'REPLACE', 0);
  out.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  return out;
}

/**
 * Follows the tree straight down at one point and returns the geometric errors of the model tiles on the
 * deepest path, coarsest first. Used to calibrate "N levels below maximum" against whatever the data offers there.
 */
export async function probeDetail(api, lat, lon) {
  const d = 1e-5;
  const region = makeRegion(ringFromBounds({ south: lat - d, north: lat + d, west: lon - d, east: lon + d }));

  async function visit(tile, base, parentXf) {
    if (!tile) return null;
    const xf = tile.transform ? mat4Mul(parentXf, tile.transform) : parentXf;
    if (!volumeIntersectsRegion(tile.boundingVolume, xf, region)) return null;
    const { models, external } = splitContent(tile, base);
    const pending = external.map((url) => api.tileset(url).then(({ data }) => visit(data.root, url, xf)));
    for (const kid of tile.children || []) pending.push(visit(kid, base, xf));
    let best = [];
    for (const chain of await Promise.all(pending)) if (chain && chain.length > best.length) best = chain;
    return models.length ? [Number(tile.geometricError) || 0, ...best] : best;
  }

  const { data, url } = await api.root();
  return (await visit(data.root, url, IDENTITY)) || [];
}

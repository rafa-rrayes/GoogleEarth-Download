// Page logic: settings, search, the selection, and driving the worker through a capture.

import { MapView, selectionRing, selectionSize, selectionCenter, moveSelection, convertSelection } from './map.js';
import { Preview } from './preview.js';
import { parseLatLng, parseMapUrl } from '../core/urls.js';

const $ = (id) => document.getElementById(id);
const fmt = (n) => Math.round(n).toLocaleString();
const fmtBytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' kB');
const fmtMeters = (m) => (m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m');

// ---- storage (extension storage when installed, localStorage when the page is opened on its own) -------
const hasChromeStorage = !!globalThis.chrome?.storage?.local;
const store = {
  async get(keys) {
    if (hasChromeStorage) return chrome.storage.local.get(keys);
    const out = {};
    for (const k of keys) {
      const v = localStorage.getItem('mapper:' + k);
      if (v !== null) out[k] = JSON.parse(v);
    }
    return out;
  },
  async set(values) {
    if (hasChromeStorage) return chrome.storage.local.set(values);
    for (const [k, v] of Object.entries(values)) localStorage.setItem('mapper:' + k, JSON.stringify(v));
  },
};

const LOD_NAMES = ['Maximum', 'High', 'Medium', 'Low', 'Lower', 'Lowest'];
const CONFIRM_ABOVE = 1500;
const DEFAULTS = {
  sel: { type: 'rect', center: [41.8902, 12.4922], width: 320, height: 320, rotation: 0 }, // Colosseum, Rome
  options: { lod: 0, crop: true, base: false, join: true, textures: 'atlas:8192', texScale: '1', basemap: 'satellite' },
};

const state = {
  apiKey: '',
  options: { ...DEFAULTS.options },
  place: '',
  pendingName: '', // the place name at the moment a capture started
  running: false,
  captured: null, // { stats, copyright, origin, name }
  blobs: new Map(),
  builds: new Map(),
  nextBuild: 1,
};

let map, preview, worker;
const debugLines = [];

function debug(text) {
  debugLines.push(`[${new Date().toISOString().slice(11, 19)}] ${text}`);
  if (debugLines.length > 400) debugLines.shift();
  $('debugLog').textContent = debugLines.join('\n');
}

// ---- small UI helpers ----------------------------------------------------------------------------------
function segmented(el, onPick) {
  const set = (value) => {
    for (const b of el.querySelectorAll('button')) b.classList.toggle('on', b.dataset.value === value);
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    set(b.dataset.value);
    onPick(b.dataset.value);
  });
  return set;
}

function showError(message, detail = '') {
  $('errorText').textContent = message;
  $('errorDetail').textContent = detail;
  $('errorBox').hidden = !message;
}

function explainError(message, status) {
  const m = message || '';
  if (/api key not valid|invalid api key/i.test(m)) return 'Google rejected the API key. Check that the whole key was pasted (use "Change API key" below).';
  if (/has not been used in project|is disabled|not been enabled|SERVICE_DISABLED/i.test(m)) return "The Map Tiles API is not enabled for this key's project. Enable it in Google Cloud, wait a minute, and try again.";
  if (/billing/i.test(m)) return 'Google needs billing to be switched on for the project that owns this key.';
  if (/referer|referrer|not authorized to use this api key|are blocked|restriction/i.test(m)) return 'This key has restrictions that block Mapper. Remove website (HTTP referrer) restrictions from the key; limiting it to the Map Tiles API is fine.';
  if (status === 429 || /quota|rate limit|exhausted/i.test(m)) return 'Google is limiting requests for this key (quota reached). Wait a little, or pick a smaller area or lower detail.';
  if (status === 403) return 'Google refused the request for this key.';
  return m || 'Something went wrong.';
}

// ---- selection panel -----------------------------------------------------------------------------------
let setShapeType;
const HINTS = {
  rect: 'Drag the shape to move it, the corners to resize, the green dot to rotate.',
  circle: 'Drag the shape to move it, the dot on the edge to resize.',
  polygon: 'Drag corners to reshape. Drag a small dot to add a corner; double-click a corner to remove it.',
};

function renderSelection(sel) {
  setShapeType(sel.type);
  $('rectFields').hidden = sel.type !== 'rect';
  $('circleFields').hidden = sel.type !== 'circle';
  $('shapeHint').textContent = HINTS[sel.type];
  const active = document.activeElement;
  const put = (id, v) => { if ($(id) !== active) $(id).value = v; };
  if (sel.type === 'rect') {
    put('rectWidth', Math.round(sel.width));
    put('rectHeight', Math.round(sel.height));
    put('rectRotation', Math.round(sel.rotation || 0));
  } else if (sel.type === 'circle') {
    put('circleRadius', Math.round(sel.radius));
  }
  const size = selectionSize(sel);
  const area = size.area >= 1e6 ? (size.area / 1e6).toFixed(2) + ' km²' : size.area >= 1e4 ? (size.area / 1e4).toFixed(1) + ' ha' : fmt(size.area) + ' m²';
  $('areaInfo').textContent = `${fmtMeters(size.width)} × ${fmtMeters(size.height)} · ${area}`;
}

let saveTimer;
function selectionChanged(sel, live = false) {
  renderSelection(sel);
  if (live) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.set({ sel }), 300);
}

function renderOptions() {
  const o = state.options;
  $('lod').value = 5 - o.lod;
  $('lodLabel').textContent = LOD_NAMES[o.lod];
  $('optCrop').checked = o.crop;
  $('optBase').checked = o.base && o.crop;
  $('optBase').disabled = !o.crop;
  $('optJoin').checked = o.join;
  $('optTextures').value = o.textures;
  $('optTexScale').value = o.texScale;
  $('optTexScale').disabled = o.textures === 'original';
}

function setOption(patch) {
  Object.assign(state.options, patch);
  renderOptions();
  store.set({ options: state.options });
  updateBuildNote();
}

// ---- search --------------------------------------------------------------------------------------------
function goTo(lat, lng, { label = '', span } = {}) {
  state.place = label;
  let sel = moveSelection(map.sel, [lat, lng]);
  if (span) {
    const side = Math.min(3000, Math.max(60, span * 0.5));
    sel = { type: 'rect', center: [lat, lng], width: Math.round(side), height: Math.round(side), rotation: 0 };
  }
  map.setSelection(sel);
  map.frameSelection();
  setView('map');
}

async function runSearch(query) {
  const list = $('searchResults');
  list.hidden = true;
  list.textContent = '';
  const direct = parseLatLng(query) || parseMapUrl(query);
  if (direct) return goTo(direct.lat, direct.lng, { span: direct.span });
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, { headers: { 'Accept-Language': navigator.language || 'en' } });
    if (!res.ok) throw new Error(String(res.status));
    const places = await res.json();
    if (!places.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No place found. Try different words, or paste coordinates.';
      list.append(li);
    }
    for (const p of places) {
      const li = document.createElement('li');
      li.textContent = p.display_name;
      li.addEventListener('click', () => {
        list.hidden = true;
        goTo(Number(p.lat), Number(p.lon), { label: p.name || p.display_name.split(',')[0] });
      });
      list.append(li);
    }
    list.hidden = false;
  } catch {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Search is unavailable right now. You can still paste coordinates or a Google Maps link.';
    list.append(li);
    list.hidden = false;
  }
}

// ---- views ---------------------------------------------------------------------------------------------
let setViewToggle;
function setView(view) {
  const is3d = view === '3d';
  setViewToggle(view);
  $('map').hidden = is3d;
  $('mapTools').hidden = is3d;
  $('viewer').hidden = !is3d;
  $('viewerTools').hidden = !is3d;
  $('viewerHint').hidden = !is3d;
  preview?.setActive(is3d);
  if (!is3d) map.map.invalidateSize();
}

// ---- capture -------------------------------------------------------------------------------------------
function setRunning(on) {
  state.running = on;
  $('captureBtn').hidden = on;
  $('progress').hidden = !on;
  if (!on) $('confirmBox').hidden = true;
}

function setProgress(text, fraction) {
  $('progressText').textContent = text;
  const bar = $('progressBar');
  bar.classList.toggle('busy', fraction === null);
  if (fraction !== null) bar.style.width = `${Math.round(fraction * 100)}%`;
}

function onProgress(p) {
  if (p.phase === 'scan') setProgress(p.tiles ? `Finding tiles… ${fmt(p.tiles)} so far` : 'Finding tiles…', null);
  else if (p.phase === 'download') setProgress(`Downloading ${fmt(p.done)} / ${fmt(p.total)} tiles · ${fmtBytes(p.bytes)}`, p.total ? p.done / p.total : 0);
  else if (p.phase === 'assemble') setProgress('Assembling the model…', null);
  else if (p.phase === 'atlas') setProgress(`Combining textures ${fmt(p.done)} / ${fmt(p.total)}`, p.total ? p.done / p.total : 0);
  else if (p.phase === 'write') setProgress(`Writing ${String(p.format).toUpperCase()} file…`, null);
}

function fileBase() {
  const c = state.captured?.origin;
  const slug = (state.captured?.name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || (c ? `mapper_${c.lat.toFixed(4)}_${c.lon.toFixed(4)}` : 'mapper');
}

function buildSettings() {
  const o = state.options;
  const [mode, pageSize] = o.textures.split(':');
  return { join: o.join, textures: { mode, pageSize: Number(pageSize) || 8192, scale: mode === 'atlas' ? Number(o.texScale) : 1 } };
}

const buildKey = (format) => `${format}|${JSON.stringify(buildSettings())}`;

/** Returns a promise for the file blob, building it in the worker if this exact variant does not exist yet. */
function getFile(format) {
  const key = buildKey(format);
  if (state.blobs.has(key)) return state.blobs.get(key);
  const promise = new Promise((resolve, reject) => {
    const id = state.nextBuild++;
    state.builds.set(id, { resolve, reject });
    worker.postMessage({ type: 'build', id, format, name: fileBase(), ...buildSettings() });
  });
  state.blobs.set(key, promise);
  promise.catch(() => state.blobs.delete(key));
  return promise;
}

function updateBuildNote() {
  if (!state.captured) return;
  const o = state.options;
  const tex = o.textures === 'original' ? 'one texture per tile' : `textures combined on ${o.textures.endsWith('4096') ? '4K' : '8K'} pages${o.texScale !== '1' ? ` at ${o.texScale === '0.5' ? 'half' : 'quarter'} size` : ''}`;
  $('buildNote').textContent = `Files are written as ${o.join ? 'a single object' : 'one object per tile'} with ${tex}. Metres, north along −Z (Blender: +Y), ground at 0.`;
}

function renderResult(info) {
  const s = state.captured.stats;
  const rows = [
    ['Size', `${fmtMeters(s.width)} × ${fmtMeters(s.depth)} × ${fmtMeters(s.height)} high`],
    ['Triangles', fmt(s.triangles)],
    ['Tiles', s.failed ? `${fmt(s.tiles - s.failed)} of ${fmt(s.tiles)} (${fmt(s.failed)} failed)` : fmt(s.tiles)],
    ['Downloaded', fmtBytes(s.downloaded)],
  ];
  if (info) rows.push(['Materials', `${fmt(info.materials)} (from ${fmt(s.textures)} tile textures)`], ['GLB file', fmtBytes(info.size)]);
  const dl = $('stats');
  dl.textContent = '';
  for (const [k, v] of rows) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k;
    dd.textContent = v;
    dl.append(dt, dd);
  }
  $('attribution').textContent = state.captured.copyright
    ? `Imagery © ${state.captured.copyright}. Google's terms apply to this data; keep the credit when you show it.`
    : "Google's Map Tiles terms apply to this data.";
  $('result').hidden = false;
  updateBuildNote();
}

async function afterCapture() {
  try {
    renderResult(null);
    const { blob, materials } = await getFile('glb');
    renderResult({ materials, size: blob.size });
    $('viewToggle').querySelector('[data-value="3d"]').disabled = false;
    if (blob.size < 700e6) {
      setProgress('Loading the preview…', null);
      preview ??= new Preview($('viewer'));
      setView('3d');
      await preview.show(blob);
    }
  } catch (e) {
    debug(`preview failed: ${e?.stack || e}`);
    showError('The model was captured, but the preview could not be built.', e?.message || String(e));
  } finally {
    setRunning(false);
  }
}

function startCapture() {
  if (state.running) return;
  if (!state.apiKey) {
    $('keyCard').hidden = false;
    $('keyInput').focus();
    return;
  }
  showError('');
  $('result').hidden = true;
  state.captured = null;
  state.blobs.clear();
  const sel = map.sel;
  let ring;
  try {
    ring = selectionRing(sel);
  } catch (e) {
    return showError(e.message);
  }
  const o = state.options;
  const c = selectionCenter(sel);
  debug(`capture: ${sel.type} at ${c[0].toFixed(5)},${c[1].toFixed(5)} · ${$('areaInfo').textContent} · lod ${o.lod} crop ${o.crop} base ${o.base}`);
  state.pendingName = state.place;
  setRunning(true);
  setProgress('Connecting to Google…', null);
  const rootUrl = devRootUrl();
  worker.postMessage({ type: 'capture', apiKey: state.apiKey, rootUrl, ring, lod: o.lod, crop: o.crop, base: o.base && o.crop, confirmAbove: CONFIRM_ABOVE });
}

/** Developer hook: ?root=http://localhost:PORT/... points Mapper at a local test tile server. Local hosts only. */
function devRootUrl() {
  const root = new URLSearchParams(location.search).get('root');
  if (!root) return undefined;
  try {
    const u = new URL(root);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function onWorkerMessage({ data }) {
  switch (data.type) {
    case 'debug':
      debug(data.text);
      break;
    case 'progress':
      onProgress(data);
      break;
    case 'confirm':
      $('confirmText').textContent = `This area needs ${fmt(data.tiles)} tiles at this detail. That is a big download and a heavy model. A smaller area or lower detail is lighter.`;
      $('confirmBox').hidden = false;
      $('progress').hidden = true;
      break;
    case 'captured':
      state.captured = { stats: data.stats, copyright: data.copyright, origin: data.origin, name: state.pendingName };
      afterCapture();
      break;
    case 'cancelled':
      setRunning(false);
      break;
    case 'error':
      setRunning(false);
      showError(explainError(data.message, data.status), data.message);
      if (/api key/i.test(data.message || '')) $('keyCard').hidden = false;
      break;
    case 'built': {
      const b = state.builds.get(data.id);
      state.builds.delete(data.id);
      b?.resolve({ blob: data.blob, materials: data.materials, textures: data.textures });
      break;
    }
    case 'buildError': {
      const b = state.builds.get(data.id);
      state.builds.delete(data.id);
      b?.reject(new Error(data.message));
      break;
    }
  }
}

async function download(format, button) {
  if (!state.captured) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Preparing…';
  showError('');
  const wasRunning = state.running;
  if (!wasRunning) { $('progress').hidden = false; $('cancelBtn').hidden = true; setProgress(`Writing ${format.toUpperCase()} file…`, null); }
  try {
    const { blob } = await getFile(format);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${fileBase()}.${format}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } catch (e) {
    showError(`The ${format.toUpperCase()} file could not be written.`, e?.message || String(e));
  } finally {
    button.disabled = false;
    button.textContent = label;
    if (!wasRunning) { $('progress').hidden = true; $('cancelBtn').hidden = false; }
  }
}

// ---- start-up ------------------------------------------------------------------------------------------
function applyHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const ll = parseLatLng(params.get('ll') || '');
  if (!ll) return false;
  goTo(ll.lat, ll.lng, { span: Number(params.get('span')) || 400 });
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}

async function init() {
  const saved = await store.get(['apiKey', 'sel', 'options']);
  state.apiKey = saved.apiKey || '';
  Object.assign(state.options, saved.options || {});

  map = new MapView($('map'), { onChange: selectionChanged, basemap: state.options.basemap });
  setShapeType = segmented($('shapeType'), (type) => map.setSelection(convertSelection(map.sel, type)));
  setViewToggle = segmented($('viewToggle'), setView);
  const setBasemap = segmented($('basemapToggle'), (name) => { map.setBasemap(name); setOption({ basemap: name }); });
  setBasemap(state.options.basemap);
  setViewToggle('map');

  let sel = DEFAULTS.sel;
  try {
    if (saved.sel) { selectionRing(saved.sel); sel = saved.sel; }
  } catch { /* ignore a damaged saved selection */ }
  map.setSelection(sel, { silent: true });
  renderSelection(sel);
  map.frameSelection(false);
  renderOptions();
  $('keyCard').hidden = !!state.apiKey;
  $('changeKey').hidden = !state.apiKey;
  applyHash();
  window.addEventListener('hashchange', applyHash);

  worker = new Worker('worker.js');
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    debug(`worker error: ${e.message}`);
    if (state.running) { setRunning(false); showError('The background worker stopped unexpectedly.', e.message); }
  };

  $('keyForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('keyInput').value.trim();
    if (!key) return;
    state.apiKey = key;
    store.set({ apiKey: key });
    $('keyInput').value = '';
    $('keyCard').hidden = true;
    $('changeKey').hidden = false;
    showError('');
  });
  $('changeKey').addEventListener('click', () => { $('keyCard').hidden = false; $('keyInput').focus(); $('panel').scrollTop = 0; });

  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('searchInput').value.trim();
    if (q) runSearch(q);
  });

  const numeric = (id, apply) => $(id).addEventListener('input', () => {
    const v = Number($(id).value);
    if (Number.isFinite(v)) apply(v);
  });
  numeric('rectWidth', (v) => v >= 10 && map.setSelection({ ...map.sel, width: v }));
  numeric('rectHeight', (v) => v >= 10 && map.setSelection({ ...map.sel, height: v }));
  numeric('rectRotation', (v) => map.setSelection({ ...map.sel, rotation: ((v % 360) + 360) % 360 }));
  numeric('circleRadius', (v) => v >= 5 && map.setSelection({ ...map.sel, radius: v }));
  $('centerSelection').addEventListener('click', () => {
    const c = map.map.getCenter();
    map.setSelection(moveSelection(map.sel, [c.lat, c.lng]));
  });

  $('lod').addEventListener('input', () => setOption({ lod: 5 - Number($('lod').value) }));
  $('optCrop').addEventListener('change', () => setOption({ crop: $('optCrop').checked }));
  $('optBase').addEventListener('change', () => setOption({ base: $('optBase').checked }));
  $('optJoin').addEventListener('change', () => setOption({ join: $('optJoin').checked }));
  $('optTextures').addEventListener('change', () => setOption({ textures: $('optTextures').value }));
  $('optTexScale').addEventListener('change', () => setOption({ texScale: $('optTexScale').value }));

  $('captureBtn').addEventListener('click', startCapture);
  $('cancelBtn').addEventListener('click', () => worker.postMessage({ type: 'cancel' }));
  $('confirmYes').addEventListener('click', () => { $('confirmBox').hidden = true; $('progress').hidden = false; worker.postMessage({ type: 'confirm', ok: true }); });
  $('confirmNo').addEventListener('click', () => worker.postMessage({ type: 'confirm', ok: false }));
  $('downloadGlb').addEventListener('click', (e) => download('glb', e.currentTarget));
  $('downloadFbx').addEventListener('click', (e) => download('fbx', e.currentTarget));
  $('resetView').addEventListener('click', () => preview?.frame());
  $('wireframe').addEventListener('change', () => preview?.setWireframe($('wireframe').checked));
  $('copyDebug').addEventListener('click', async () => {
    await navigator.clipboard.writeText(debugLines.join('\n'));
    $('copyDebug').textContent = 'Copied';
    setTimeout(() => { $('copyDebug').textContent = 'Copy log'; }, 1500);
  });
  debug(`Mapper ready · ${navigator.userAgent.replace(/^.*(Chrome\/[\d.]+).*$/, '$1')}`);
}

init();

// The 2D picker: a Leaflet map with one editable selection (rotatable rectangle, circle or polygon).

import L from 'leaflet';

const DEG = 180 / Math.PI;
const WGS84_A = 6378137;
const WGS84_E2 = 0.00669437999014;

/** Metres per radian of latitude and of longitude at a latitude, on the WGS84 ellipsoid. */
function radii(lat) {
  const s = Math.sin(lat / DEG);
  const w = 1 - WGS84_E2 * s * s;
  return [(WGS84_A * (1 - WGS84_E2)) / (w * Math.sqrt(w)), (WGS84_A / Math.sqrt(w)) * Math.cos(lat / DEG)];
}

/** Point `e` metres east and `n` metres north of a [lat, lng] point, and the inverse. */
export const offset = ([lat, lng], e, n) => {
  const [m, p] = radii(lat);
  return [lat + (n / m) * DEG, lng + (e / p) * DEG];
};
export const toLocal = ([lat0, lng0], [lat, lng]) => {
  const [m, p] = radii(lat0);
  return [((lng - lng0) / DEG) * p, ((lat - lat0) / DEG) * m];
};
// Rotation is a compass bearing: clockwise, in degrees.
const rotate = (x, y, deg) => {
  const t = deg / DEG;
  return [x * Math.cos(t) + y * Math.sin(t), -x * Math.sin(t) + y * Math.cos(t)];
};
const unrotate = (e, n, deg) => {
  const t = deg / DEG;
  return [e * Math.cos(t) - n * Math.sin(t), e * Math.sin(t) + n * Math.cos(t)];
};

export function selectionCenter(sel) {
  if (sel.type !== 'polygon') return sel.center;
  let lat = 0, lng = 0;
  for (const p of sel.points) { lat += p[0]; lng += p[1]; }
  return [lat / sel.points.length, lng / sel.points.length];
}

/** The selection outline as [lat, lng] corners. */
export function selectionRing(sel) {
  if (sel.type === 'rect') {
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) =>
      offset(sel.center, ...rotate((sx * sel.width) / 2, (sy * sel.height) / 2, sel.rotation || 0)));
  }
  if (sel.type === 'circle') {
    const out = [];
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      out.push(offset(sel.center, Math.cos(a) * sel.radius, Math.sin(a) * sel.radius));
    }
    return out;
  }
  return sel.points.map((p) => [p[0], p[1]]);
}

/** Bounding size in metres and area in square metres. */
export function selectionSize(sel) {
  if (sel.type === 'rect') return { width: sel.width, height: sel.height, area: sel.width * sel.height };
  if (sel.type === 'circle') return { width: sel.radius * 2, height: sel.radius * 2, area: Math.PI * sel.radius ** 2 };
  const c = selectionCenter(sel);
  const pts = sel.points.map((p) => toLocal(c, p));
  let area = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  pts.forEach(([x, y], i) => {
    const [x2, y2] = pts[(i + 1) % pts.length];
    area += x * y2 - x2 * y;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  });
  return { width: maxX - minX, height: maxY - minY, area: Math.abs(area) / 2 };
}

export function moveSelection(sel, center) {
  if (sel.type !== 'polygon') return { ...sel, center };
  const old = selectionCenter(sel);
  return { ...sel, points: sel.points.map((p) => [p[0] + center[0] - old[0], p[1] + center[1] - old[1]]) };
}

/** Same place, different kind of shape. */
export function convertSelection(sel, type) {
  if (sel.type === type) return sel;
  const center = selectionCenter(sel);
  const size = selectionSize(sel);
  if (type === 'rect') return { type, center, width: Math.max(20, size.width), height: Math.max(20, size.height), rotation: 0 };
  if (type === 'circle') return { type, center, radius: Math.max(10, Math.min(size.width, size.height) / 2) };
  if (sel.type === 'rect') return { type, points: selectionRing(sel) };
  const points = [];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    points.push(offset(center, Math.cos(a) * sel.radius, Math.sin(a) * sel.radius));
  }
  return { type, points };
}

const handleIcon = (kind) => {
  const size = kind === 'mid' ? 11 : 16;
  return L.divIcon({ className: `handle handle-${kind}`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
};

export class MapView {
  constructor(el, { onChange, basemap = 'satellite' }) {
    this.onChange = onChange;
    this.map = L.map(el, { zoomControl: false, worldCopyJump: true, zoomSnap: 0.5, doubleClickZoom: false, center: [20, 0], zoom: 2 });
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);
    L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(this.map);
    const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services';
    this.layers = {
      satellite: L.layerGroup([
        L.tileLayer(`${esri}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, {
          maxZoom: 21, maxNativeZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
        }),
        L.tileLayer(`${esri}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 21, maxNativeZoom: 19 }),
      ]),
      streets: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 21, maxNativeZoom: 19, attribution: '&copy; OpenStreetMap contributors',
      }),
    };
    this.setBasemap(basemap);
    this.shape = L.polygon([], { color: '#35d0ba', weight: 2, fillColor: '#35d0ba', fillOpacity: 0.14, className: 'selection-shape' }).addTo(this.map);
    this.handles = new Map();
    this.sel = null;
    this.pendingInsert = null;
    this.shape.on('mousedown', (e) => this.startBodyDrag(e));
    this.map.on('zoomend', () => this.sync());
  }

  setBasemap(name) {
    for (const layer of Object.values(this.layers)) this.map.removeLayer(layer);
    this.layers[name in this.layers ? name : 'satellite'].addTo(this.map);
    this.basemap = name;
  }

  setSelection(sel, { silent = false } = {}) {
    this.sel = sel;
    this.pendingInsert = null;
    this.sync();
    if (!silent) this.onChange?.(sel);
  }

  /** Zoom so the selection fills a comfortable part of the map. */
  frameSelection(animate = true) {
    const b = L.latLngBounds(selectionRing(this.sel)).pad(0.6);
    if (animate) this.map.flyToBounds(b, { duration: 0.8, maxZoom: 19 });
    else this.map.fitBounds(b, { maxZoom: 19 });
  }

  metersPerPixel() {
    const c = this.map.getCenter();
    return (156543.03392 * Math.cos(c.lat / DEG)) / 2 ** this.map.getZoom();
  }

  ring() {
    const ring = selectionRing(this.sel);
    if (this.pendingInsert) ring.splice(this.pendingInsert.index, 0, this.pendingInsert.pos);
    return ring;
  }

  /** Handle descriptions for the current shape: [key, kind, position]. */
  handleSpecs() {
    const s = this.sel;
    if (s.type === 'rect') {
      const corners = selectionRing(s).map((p, i) => [`c${i}`, 'corner', p]);
      const gap = 30 * this.metersPerPixel();
      return [...corners, ['rot', 'rotate', offset(s.center, ...rotate(0, s.height / 2 + gap, s.rotation || 0))]];
    }
    if (s.type === 'circle') return [['rad', 'corner', offset(s.center, s.radius, 0)]];
    const out = s.points.map((p, i) => [`v${i}`, 'corner', p]);
    s.points.forEach((p, i) => {
      const q = s.points[(i + 1) % s.points.length];
      out.push([`m${i}`, 'mid', [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]]);
    });
    return out;
  }

  sync(draggingKey = null) {
    if (!this.sel) return;
    this.shape.setLatLngs(this.ring());
    const specs = this.handleSpecs();
    const keys = new Set(specs.map((s) => s[0]));
    for (const [key, marker] of this.handles) {
      if (!keys.has(key)) { marker.remove(); this.handles.delete(key); }
    }
    for (const [key, kind, pos] of specs) {
      let marker = this.handles.get(key);
      if (!marker) {
        marker = L.marker(pos, { icon: handleIcon(kind), draggable: true, keyboard: false, zIndexOffset: kind === 'mid' ? 500 : 1000 }).addTo(this.map);
        marker.on('drag', () => this.dragHandle(key, marker.getLatLng()));
        marker.on('dragend', () => this.endHandle(key));
        marker.on('dblclick', (e) => { L.DomEvent.stop(e); this.removeVertex(key); });
        this.handles.set(key, marker);
      } else if (key !== draggingKey) {
        marker.setLatLng(pos);
      }
    }
  }

  dragHandle(key, ll) {
    const s = this.sel;
    const p = [ll.lat, ll.lng];
    if (s.type === 'rect') {
      const [e, n] = toLocal(s.center, p);
      if (key === 'rot') {
        let deg = Math.atan2(e, n) * DEG;
        const snapped = Math.round(deg / 45) * 45;
        if (Math.abs(deg - snapped) < 2.5) deg = snapped;
        this.sel = { ...s, rotation: Math.round(((deg + 360) % 360) * 10) / 10 };
      } else {
        const [x, y] = unrotate(e, n, s.rotation || 0);
        this.sel = { ...s, width: Math.max(10, Math.abs(x) * 2), height: Math.max(10, Math.abs(y) * 2) };
      }
    } else if (s.type === 'circle') {
      const [e, n] = toLocal(s.center, p);
      this.sel = { ...s, radius: Math.max(5, Math.hypot(e, n)) };
    } else if (key[0] === 'v') {
      const points = s.points.slice();
      points[Number(key.slice(1))] = p;
      this.sel = { ...s, points };
    } else {
      this.pendingInsert = { index: Number(key.slice(1)) + 1, pos: p };
      this.shape.setLatLngs(this.ring());
      return;
    }
    this.sync(key);
    this.onChange?.(this.sel, true);
  }

  endHandle() {
    if (this.pendingInsert) {
      const points = this.sel.points.slice();
      points.splice(this.pendingInsert.index, 0, this.pendingInsert.pos);
      this.pendingInsert = null;
      // Handle keys shift after an insert, so rebuild them all.
      for (const marker of this.handles.values()) marker.remove();
      this.handles.clear();
      this.sel = { ...this.sel, points };
    }
    this.sync();
    this.onChange?.(this.sel);
  }

  removeVertex(key) {
    if (this.sel.type !== 'polygon' || key[0] !== 'v' || this.sel.points.length <= 3) return;
    const points = this.sel.points.slice();
    points.splice(Number(key.slice(1)), 1);
    for (const marker of this.handles.values()) marker.remove();
    this.handles.clear();
    this.setSelection({ ...this.sel, points });
  }

  startBodyDrag(e) {
    L.DomEvent.stop(e);
    const start = e.latlng;
    const startCenter = selectionCenter(this.sel);
    const original = this.sel;
    this.map.dragging.disable();
    const move = (ev) => {
      this.sel = moveSelection(original, [startCenter[0] + ev.latlng.lat - start.lat, startCenter[1] + ev.latlng.lng - start.lng]);
      this.sync();
      this.onChange?.(this.sel, true);
    };
    const up = () => {
      this.map.off('mousemove', move);
      document.removeEventListener('mouseup', up);
      this.map.dragging.enable();
      this.onChange?.(this.sel);
    };
    this.map.on('mousemove', move);
    document.addEventListener('mouseup', up);
  }
}

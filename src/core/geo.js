// Geodesy and small linear-algebra helpers.
// Matrices are 4x4, column-major (same layout glTF and 3D Tiles use), stored as plain arrays of doubles.

import { buildFootprint, footprintTouchesBox } from './footprint.js';

const RAD = Math.PI / 180;
export const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a) => Math.hypot(a[0], a[1], a[2]);

export function llaToEcef(lat, lon, h = 0) {
  const p = lat * RAD;
  const l = lon * RAD;
  const s = Math.sin(p);
  const c = Math.cos(p);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
  return [(n + h) * c * Math.cos(l), (n + h) * c * Math.sin(l), (n * (1 - WGS84_E2) + h) * s];
}

export function ecefToLla(x, y, z) {
  const lon = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  let h = 0;
  for (let i = 0; i < 8; i++) {
    const s = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - (WGS84_E2 * n) / (n + h)));
  }
  return [lat / RAD, lon / RAD, h];
}

/** Unit east / north / up vectors (in ECEF) at a point on the ellipsoid. */
export function enuAxes(lat, lon) {
  const p = lat * RAD;
  const l = lon * RAD;
  const sp = Math.sin(p), cp = Math.cos(p), sl = Math.sin(l), cl = Math.cos(l);
  return {
    east: [-sl, cl, 0],
    north: [-sp * cl, -sp * sl, cp],
    up: [cp * cl, cp * sl, sp],
  };
}

export const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** glTF is Y-up, 3D Tiles is Z-up: (x, y, z) -> (x, -z, y). */
export const Y_UP_TO_Z_UP = Object.freeze([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1]);

export function mat4Mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

export function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

export function mat4Translation(t) {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
}

export function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

export function transformDir(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
  ];
}

const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

/**
 * A capture region built from a ring of [lat, lng] corners. It carries a local east/north/up frame at the
 * centre of the ring, the ring as a 2D footprint in that frame, and a tall box used to find tiles.
 * Output model space is glTF-style: +X east, +Y up, -Z north, metres.
 */
export function makeRegion(ring, { minHeight = -1000, maxHeight = 9000 } = {}) {
  if (!Array.isArray(ring) || ring.length < 3) throw new Error('A selection needs at least three corners.');
  // Unwrap longitudes around the first corner so a selection may straddle the antimeridian.
  const pts = ring.map(([lat, lon]) => [lat, ring[0][1] + wrapLon(lon - ring[0][1])]);
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
  for (const [lat, lon] of pts) {
    south = Math.min(south, lat); north = Math.max(north, lat);
    west = Math.min(west, lon); east = Math.max(east, lon);
  }
  const lat0 = (south + north) / 2;
  const lon0 = wrapLon((west + east) / 2);
  const origin = llaToEcef(lat0, lon0, 0);
  const axes = enuAxes(lat0, lon0);
  const R = [axes.east, axes.up, scale(axes.north, -1)]; // rows
  const t = R.map((row) => -dot(row, origin));
  const localFromEcef = [
    R[0][0], R[1][0], R[2][0], 0,
    R[0][1], R[1][1], R[2][1], 0,
    R[0][2], R[1][2], R[2][2], 0,
    t[0], t[1], t[2], 1,
  ];
  const footprint = buildFootprint(
    pts.map(([lat, lon]) => {
      const p = transformPoint(localFromEcef, llaToEcef(lat, lon, 0));
      return [p[0], -p[2]];
    }),
  );
  const hx = Math.max(Math.abs(footprint.minX), Math.abs(footprint.maxX));
  const hy = Math.max(Math.abs(footprint.minY), Math.abs(footprint.maxY));
  const midH = (minHeight + maxHeight) / 2;
  return {
    south, west, north, east, lat0, lon0, origin, axes, hx, hy, minHeight, maxHeight, localFromEcef, footprint,
    obb: {
      c: add(origin, scale(axes.up, midH)),
      u: [axes.east, axes.north, axes.up],
      e: [hx, hy, (maxHeight - minHeight) / 2],
    },
  };
}

/** Ring for a plain lat/lng rectangle. */
export const ringFromBounds = ({ south, west, north, east }) => [[south, west], [south, east], [north, east], [north, west]];

/** Oriented box from a 3D Tiles `box` (centre + three half-axis vectors), with the tile transform applied. */
export function obbFromBox(box, xf) {
  const c = transformPoint(xf, [box[0], box[1], box[2]]);
  const u = [];
  const e = [];
  for (let i = 0; i < 3; i++) {
    const v = transformDir(xf, [box[3 + i * 3], box[4 + i * 3], box[5 + i * 3]]);
    const l = length(v);
    e.push(l);
    u.push(l > 0 ? scale(v, 1 / l) : [0, 0, 0]);
  }
  return { c, u, e };
}

/** Separating-axis test between two oriented boxes. */
export function obbIntersects(a, b) {
  const t = sub(b.c, a.c);
  const axes = [...a.u, ...b.u];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const c = cross(a.u[i], b.u[j]);
      const l = length(c);
      if (l > 1e-9) axes.push(scale(c, 1 / l));
    }
  }
  for (const L of axes) {
    if (L[0] === 0 && L[1] === 0 && L[2] === 0) continue;
    let ra = 0, rb = 0;
    for (let k = 0; k < 3; k++) {
      ra += a.e[k] * Math.abs(dot(a.u[k], L));
      rb += b.e[k] * Math.abs(dot(b.u[k], L));
    }
    if (Math.abs(dot(t, L)) > ra + rb) return false;
  }
  return true;
}

function sphereIntersectsObb(center, radius, obb) {
  const d = sub(center, obb.c);
  let dist2 = 0;
  for (let k = 0; k < 3; k++) {
    const p = dot(d, obb.u[k]);
    const over = Math.abs(p) - obb.e[k];
    if (over > 0) dist2 += over * over;
  }
  return dist2 <= radius * radius;
}

/** Does a 3D Tiles bounding volume (box | sphere | region) touch the capture region? Unknown volumes count as yes. */
export function volumeIntersectsRegion(bv, xf, region) {
  if (!bv) return true;
  if (bv.box) {
    const box = obbFromBox(bv.box, xf);
    if (!obbIntersects(box, region.obb)) return false;
    // The tall search box is axis-aligned; check the real outline too so slanted or odd shapes skip far tiles.
    const flat = (v) => [v[0], -v[2]];
    const c = flat(transformPoint(region.localFromEcef, box.c));
    const axes = box.u.map((u, k) => flat(transformDir(region.localFromEcef, scale(u, box.e[k]))));
    return footprintTouchesBox(region.footprint, c, axes);
  }
  if (bv.sphere) {
    const s = bv.sphere;
    const c = transformPoint(xf, [s[0], s[1], s[2]]);
    const k = Math.max(length(transformDir(xf, [1, 0, 0])), length(transformDir(xf, [0, 1, 0])), length(transformDir(xf, [0, 0, 1])));
    return sphereIntersectsObb(c, s[3] * k, region.obb);
  }
  if (bv.region) {
    const [w, s, e, n, minH, maxH] = bv.region;
    const d = 180 / Math.PI;
    if (n * d < region.south || s * d > region.north) return false;
    if (maxH < region.minHeight || minH > region.maxHeight) return false;
    const inLon = (lon) => (w <= e ? lon >= w * d && lon <= e * d : lon >= w * d || lon <= e * d);
    const lonSpan = Math.abs(region.east - region.west) / 2;
    // Compare longitudes around the region centre so the antimeridian does not matter.
    for (let i = -1; i <= 1; i++) if (inLon(wrapLon(region.lon0 + i * lonSpan))) return true;
    const tw = wrapLon(w * d - region.lon0), te = wrapLon(e * d - region.lon0);
    return Math.abs(tw) <= lonSpan || Math.abs(te) <= lonSpan;
  }
  return true;
}

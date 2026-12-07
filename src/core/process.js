// Moves tile geometry into the local model frame (+X east, +Y up, -Z north, metres), cuts it to the
// selection outline, and can close the cut with walls and a floor.

import { IDENTITY, Y_UP_TO_Z_UP, mat4Mul } from './geo.js';

/** Float32 positions in the tile's own frame -> Float32 positions in the local frame, via double precision. */
export function toLocal(pos, nodeMatrix, tileTransform, region) {
  let m = mat4Mul(Y_UP_TO_Z_UP, nodeMatrix);
  if (tileTransform && tileTransform !== IDENTITY) m = mat4Mul(tileTransform, m);
  m = mat4Mul(region.localFromEcef, m);
  const out = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  return out;
}

/**
 * Cuts a triangle mesh to the footprint. Triangles crossing the outline are split, so the model ends in a
 * clean cut. With `segments` (an array to append to), every cut edge on the outline is recorded as
 * [x1, y1, z1, x2, y2, z2, outwardX, outwardZ] so a wall can be hung from it later.
 * Returns null when nothing is left.
 */
export function cropMesh(pos, uv, idx, footprint, segments) {
  const nV = pos.length / 3;
  let minX = Infinity, maxX = -Infinity, minN = Infinity, maxN = -Infinity;
  for (let i = 0; i < nV; i++) {
    const x = pos[i * 3], n = -pos[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (n < minN) minN = n;
    if (n > maxN) maxN = n;
  }

  const remap = new Int32Array(nV).fill(-1);
  const oPos = [], oUv = [], oIdx = [];
  let count = 0, untouched = footprint.pieces.length === 1;
  const keep = (i) => {
    let r = remap[i];
    if (r < 0) {
      r = remap[i] = count++;
      oPos.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      if (uv) oUv.push(uv[i * 2], uv[i * 2 + 1]);
    }
    return r;
  };
  // Polygon vertex: [x, y, z, u, v, originalIndex, edgeA, edgeB]; edgeA/B name the outline edges it lies on.
  const vert = (i) => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], uv ? uv[i * 2] : 0, uv ? uv[i * 2 + 1] : 0, i, -1, -1];
  const inside = new Uint8Array(nV);

  for (const piece of footprint.pieces) {
    if (maxX < piece.minX || minX > piece.maxX || maxN < piece.minY || minN > piece.maxY) { untouched = false; continue; }
    const edges = piece.edges;
    let allInside = true;
    for (let i = 0; i < nV; i++) {
      const x = pos[i * 3], n = -pos[i * 3 + 2];
      let ok = 1;
      for (let k = 0; k < edges.length; k++) {
        const e = edges[k];
        if ((x - e.ax) * e.nx + (n - e.ay) * e.ny > 0) { ok = 0; break; }
      }
      inside[i] = ok;
      if (!ok) allInside = false;
    }
    if (allInside && untouched) return { pos, uv, idx };
    untouched = false;

    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      if (inside[a] && inside[b] && inside[c]) { oIdx.push(keep(a), keep(b), keep(c)); continue; }

      // Cheap reject: all three corners beyond the same edge.
      const ax = pos[a * 3], an = -pos[a * 3 + 2], bx = pos[b * 3], bn = -pos[b * 3 + 2], cx = pos[c * 3], cn = -pos[c * 3 + 2];
      let out = false;
      for (let k = 0; k < edges.length && !out; k++) {
        const e = edges[k];
        out = (ax - e.ax) * e.nx + (an - e.ay) * e.ny > 0 && (bx - e.ax) * e.nx + (bn - e.ay) * e.ny > 0 && (cx - e.ax) * e.nx + (cn - e.ay) * e.ny > 0;
      }
      if (out) continue;

      let poly = [vert(a), vert(b), vert(c)];
      for (let k = 0; k < edges.length && poly.length >= 3; k++) {
        const e = edges[k];
        const next = [];
        for (let i = 0; i < poly.length; i++) {
          const p = poly[i], q = poly[(i + 1) % poly.length];
          const dp = (p[0] - e.ax) * e.nx + (-p[2] - e.ay) * e.ny;
          const dq = (q[0] - e.ax) * e.nx + (-q[2] - e.ay) * e.ny;
          if (dp <= 0) next.push(p);
          if ((dp < 0 && dq > 0) || (dp > 0 && dq < 0)) {
            const f = dp / (dp - dq);
            const v = [0, 0, 0, 0, 0, -1, k, -1];
            for (let j = 0; j < 5; j++) v[j] = p[j] + (q[j] - p[j]) * f;
            // A point between two points of an earlier cut edge still lies on that edge (outline corners).
            for (const pe of [p[6], p[7]]) if (pe >= 0 && (pe === q[6] || pe === q[7])) v[7] = pe;
            next.push(v);
          }
        }
        poly = next;
      }
      if (poly.length < 3) continue;

      if (segments) {
        for (let i = 0; i < poly.length; i++) {
          const p = poly[i], q = poly[(i + 1) % poly.length];
          for (const pe of [p[6], p[7]]) {
            if (pe >= 0 && (pe === q[6] || pe === q[7]) && edges[pe].outer) {
              segments.push(p[0], p[1], p[2], q[0], q[1], q[2], edges[pe].nx, -edges[pe].ny);
              break;
            }
          }
        }
      }
      const ids = poly.map((v) => {
        if (v[5] >= 0) return keep(v[5]);
        oPos.push(v[0], v[1], v[2]);
        if (uv) oUv.push(v[3], v[4]);
        return count++;
      });
      for (let i = 1; i < ids.length - 1; i++) oIdx.push(ids[0], ids[i], ids[i + 1]);
    }
  }
  if (!oIdx.length) return null;
  return { pos: new Float32Array(oPos), uv: uv ? new Float32Array(oUv) : null, idx: new Uint32Array(oIdx) };
}

/** Drops vertices no triangle uses (cropping and Draco both leave some behind). */
export function compact(pos, uv, idx) {
  const nV = pos.length / 3;
  const remap = new Int32Array(nV).fill(-1);
  let count = 0;
  for (let i = 0; i < idx.length; i++) if (remap[idx[i]] < 0) remap[idx[i]] = count++;
  if (count === nV) return { pos, uv, idx };
  const p = new Float32Array(count * 3);
  const t = uv ? new Float32Array(count * 2) : null;
  for (let i = 0; i < nV; i++) {
    const r = remap[i];
    if (r < 0) continue;
    p[r * 3] = pos[i * 3]; p[r * 3 + 1] = pos[i * 3 + 1]; p[r * 3 + 2] = pos[i * 3 + 2];
    if (t) { t[r * 2] = uv[i * 2]; t[r * 2 + 1] = uv[i * 2 + 1]; }
  }
  const o = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) o[i] = remap[idx[i]];
  return { pos: p, uv: t, idx: o };
}

/**
 * Walls from every cut edge down to `floorY`, plus a floor in the shape of the footprint: the "diorama block".
 * `segments` is the flat array filled by cropMesh.
 */
export function buildBase(segments, footprint, floorY) {
  const nSeg = segments.length / 8;
  const nFloor = footprint.outline.length;
  const pos = new Float32Array(nSeg * 12 + nFloor * 3);
  const idx = new Uint32Array(nSeg * 6 + footprint.triangles.length * 3);
  for (let s = 0; s < nSeg; s++) {
    const o = s * 8;
    const x1 = segments[o], y1 = segments[o + 1], z1 = segments[o + 2];
    const x2 = segments[o + 3], y2 = segments[o + 4], z2 = segments[o + 5];
    pos.set([x1, y1, z1, x2, y2, z2, x2, floorY, z2, x1, floorY, z1], s * 12);
    // Face the wall away from the model.
    const facesOut = (z2 - z1) * segments[o + 6] - (x2 - x1) * segments[o + 7] > 0;
    const v = s * 4;
    idx.set(facesOut ? [v, v + 1, v + 2, v, v + 2, v + 3] : [v, v + 2, v + 1, v, v + 3, v + 2], s * 6);
  }
  const base = nSeg * 4;
  footprint.outline.forEach(([e, n], i) => pos.set([e, floorY, -n], nSeg * 12 + i * 3));
  footprint.triangles.forEach(([a, b, c], i) => idx.set([base + a, base + c, base + b], nSeg * 6 + i * 3)); // facing down
  return { pos, uv: null, idx };
}

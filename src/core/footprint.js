// 2D footprint of a selection in local metres: [east, north] points.
// A footprint is stored as its outline plus a set of convex pieces (one piece when the outline is already
// convex), because clipping triangles against convex polygons is simple and exact.

const cross2 = (ax, ay, bx, by) => ax * by - ay * bx;

function signedArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += cross2(p[i][0], p[i][1], q[0], q[1]);
  }
  return a / 2;
}

function clean(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-6) out.push([p[0], p[1]]);
  }
  while (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= 1e-6) out.pop();
  return out;
}

function isConvex(p) {
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length], c = p[(i + 2) % p.length];
    if (cross2(b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]) < -1e-9) return false;
  }
  return true;
}

function pointInTriangle(p, a, b, c) {
  const d1 = cross2(b[0] - a[0], b[1] - a[1], p[0] - a[0], p[1] - a[1]);
  const d2 = cross2(c[0] - b[0], c[1] - b[1], p[0] - b[0], p[1] - b[1]);
  const d3 = cross2(a[0] - c[0], a[1] - c[1], p[0] - c[0], p[1] - c[1]);
  return d1 >= 0 && d2 >= 0 && d3 >= 0;
}

/** Ear clipping of a counter-clockwise simple polygon. Returns index triples. */
function earClip(p) {
  const n = p.length;
  const idx = p.map((_, i) => i);
  const tris = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < n * n) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = p[ia], b = p[ib], c = p[ic];
      if (cross2(b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]) <= 1e-12) continue; // reflex or flat corner
      let blocked = false;
      for (const j of idx) {
        if (j === ia || j === ib || j === ic) continue;
        if (pointInTriangle(p[j], a, b, c)) { blocked = true; break; }
      }
      if (blocked) continue;
      tris.push([ia, ib, ic]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) throw new Error('The selection outline crosses itself. Redraw it without crossing lines.');
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

function makePiece(pts, outer) {
  const edges = pts.map((a, i) => {
    const b = pts[(i + 1) % pts.length];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    // Counter-clockwise outline: the inside is on the left, so the outward normal points right.
    return { ax: a[0], ay: a[1], nx: dy / l, ny: -dx / l, outer: outer[i] };
  });
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { pts, edges, minX, minY, maxX, maxY };
}

export function buildFootprint(points) {
  const outline = clean(points);
  if (outline.length < 3) throw new Error('A selection needs at least three corners.');
  const area = signedArea(outline);
  if (Math.abs(area) < 1e-3) throw new Error('The selection has no area.');
  if (area < 0) outline.reverse();
  const n = outline.length;
  const triangles = earClip(outline);
  const pieces = isConvex(outline)
    ? [makePiece(outline, outline.map(() => true))]
    : triangles.map(([a, b, c]) =>
        makePiece([outline[a], outline[b], outline[c]], [b === (a + 1) % n, c === (b + 1) % n, a === (c + 1) % n]));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of outline) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { outline, triangles, pieces, area: Math.abs(area), minX, minY, maxX, maxY };
}

/**
 * Does a box, seen from above, touch the footprint? `c` is the box centre and `axes` its three half-axis
 * vectors, all already projected to [east, north].
 */
export function footprintTouchesBox(footprint, c, axes) {
  for (const piece of footprint.pieces) {
    const tests = piece.edges.map((e) => [e.nx, e.ny]);
    for (const a of axes) {
      const l = Math.hypot(a[0], a[1]);
      if (l > 1e-9) tests.push([-a[1] / l, a[0] / l]);
    }
    let separated = false;
    for (const [lx, ly] of tests) {
      let lo = Infinity, hi = -Infinity;
      for (const [x, y] of piece.pts) {
        const d = x * lx + y * ly;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
      const cc = c[0] * lx + c[1] * ly;
      let r = 0;
      for (const a of axes) r += Math.abs(a[0] * lx + a[1] * ly);
      if (cc + r < lo || cc - r > hi) { separated = true; break; }
    }
    if (!separated) return true;
  }
  return false;
}

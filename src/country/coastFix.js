import { RAOUCHE_COAST } from './raoucheCoast.js';

// The 20 m elevation tiles blur Beirut's western cliffs (Raouché, Manara: 20-40 m sheer) out over the
// water, so the sea there came out as a slope of land and the Raouché rocks stood on grass. Here the real
// coastline (OSM) decides: every grid point on the water side is set below sea level, a little deeper the
// further out it is. Applied to each height tile as it loads, before anything else reads it.

let segs = null, box = null, keep = [];
// solid ground kept around landmarks built on the water's edge: Beirut lighthouse (src/landmarks.js)
const KEEP = [[33.900039, 35.469838, 25]];
function prepare(proj) {
  segs = [];
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const way of RAOUCHE_COAST) {
    const p = way.map(([la, lo]) => proj.toXZ(la, lo));
    for (let i = 0; i < p.length - 1; i++) segs.push([p[i][0], p[i][1], p[i + 1][0], p[i + 1][1]]);
    for (const [x, z] of p) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  }
  box = [x0 - 60, z0 - 60, x1 + 60, z1 + 60];
  keep = KEEP.map(([la, lo, r]) => [...proj.toXZ(la, lo), r]);
}

// signed distance to the coast: > 0 on the water side (right of the way), < 0 on land
function coastSide(x, z) {
  let best = Infinity, side = -1;
  for (const [ax, az, bx, bz] of segs) {
    const ex = bx - ax, ez = bz - az, wx = x - ax, wz = z - az;
    const t = Math.max(0, Math.min(1, (wx * ex + wz * ez) / (ex * ex + ez * ez || 1)));
    const dx = wx - ex * t, dz = wz - ez * t, d = dx * dx + dz * dz;
    if (d < best) { best = d; side = ex * wz - ez * wx; } // x east, z south: cross > 0 is the right (water)
  }
  return side > 0 ? Math.sqrt(best) : -Math.sqrt(best);
}

/** h: Int16 decimetres, N x N, tile (tx, tz) of size T with grid step. Modified in place. */
export function carveSea(h, key, { T, N, step, proj }) {
  if (!segs) prepare(proj);
  const [tx, tz] = key.split('_').map(Number);
  const ox = tx * T, oz = tz * T;
  if (ox > box[2] || oz > box[3] || ox + T < box[0] || oz + T < box[1]) return h;
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
    const x = ox + c * step, z = oz + r * step;
    if (x < box[0] || x > box[2] || z < box[1] || z > box[3]) continue;
    if (keep.some(([kx, kz, kr]) => (x - kx) ** 2 + (z - kz) ** 2 < kr * kr)) continue;
    const d = coastSide(x, z);
    if (d > 4) h[r * N + c] = Math.min(h[r * N + c], Math.round(-(15 + Math.min(d, 400) * 0.25))); // decimetres: 1.5 m down, deeper out to sea
  }
  return h;
}

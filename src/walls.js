// Spatial index of building walls, used to fake ambient occlusion from the street layout:
// for a point, cast horizontal rays and see how close and how tall the facing buildings are.
// That gives a "sky view" estimate for street canyons without any GPU cost per frame.

const CELL = 16;

export class WallIndex {
  constructor() {
    this.segs = []; // [x0, z0, x1, z1, topY, buildingIndex]
    this.cells = new Map();
  }

  add(x0, z0, x1, z1, topY, building) {
    const i = this.segs.length;
    this.segs.push([x0, z0, x1, z1, topY, building]);
    const cx0 = Math.floor(Math.min(x0, x1) / CELL), cx1 = Math.floor(Math.max(x0, x1) / CELL);
    const cz0 = Math.floor(Math.min(z0, z1) / CELL), cz1 = Math.floor(Math.max(z0, z1) / CELL);
    for (let x = cx0; x <= cx1; x++) for (let z = cz0; z <= cz1; z++) {
      const k = x * 100003 + z;
      let list = this.cells.get(k);
      if (!list) this.cells.set(k, (list = []));
      list.push(i);
    }
  }

  /**
   * Nearest wall hit along a horizontal ray. Returns { dist, top } or null.
   * `ignore` skips one building (the one the ray starts from).
   */
  raycast(px, pz, dx, dz, maxDist, ignore = -1) {
    let best = null, bestT = maxDist;
    const seen = this._seen || (this._seen = new Set());
    seen.clear();
    for (let t = 0; t <= maxDist + CELL; t += CELL * 0.5) {
      const k = Math.floor((px + dx * t) / CELL) * 100003 + Math.floor((pz + dz * t) / CELL);
      if (seen.has(k)) continue;
      seen.add(k);
      const list = this.cells.get(k);
      if (!list) continue;
      for (const i of list) {
        const s = this.segs[i];
        if (s[5] === ignore) continue;
        // ray p + t*d against segment a + u*(b - a)
        const ex = s[2] - s[0], ez = s[3] - s[1];
        const den = dx * ez - dz * ex;
        if (Math.abs(den) < 1e-9) continue;
        const ax = s[0] - px, az = s[1] - pz;
        const tt = (ax * ez - az * ex) / den;
        const u = (ax * dz - az * dx) / den;
        if (tt > 0.05 && tt < bestT && u >= 0 && u <= 1) {
          bestT = tt;
          best = s;
        }
      }
      if (best && t > bestT) break; // nothing further along can be closer
    }
    return best ? { dist: bestT, top: best[4] } : null;
  }

  /**
   * Fraction of the sky blocked (0 = open, 1 = fully enclosed) seen from a point at height `y`,
   * estimated from walls on both sides along the direction (nx, nz).
   */
  blockedBothSides(px, pz, y, nx, nz, maxDist, ignore = -1) {
    let sum = 0;
    for (const s of [1, -1]) {
      const hit = this.raycast(px, pz, nx * s, nz * s, maxDist, ignore);
      if (!hit) continue;
      const dh = hit.top - y;
      if (dh > 0) sum += dh / Math.hypot(dh, hit.dist);
    }
    return sum / 2;
  }
}

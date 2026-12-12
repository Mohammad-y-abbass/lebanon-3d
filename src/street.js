// Street props placed along OSM roads: street lamps and overhead cables.
// Placement runs in the city worker (country/cityWorker.js); country/streets.js draws them with kit
// pieces (blender/kit.py).

export const STREET_PIECES = ['street_lamp'];
const LAMP = 0; // index in STREET_PIECES
const ROAD_LIFT = 0.16;   // roads.js: road surface above the terrain
const LAMP_KINDS = new Set(['primary', 'secondary', 'tertiary', 'trunk', 'primary_link', 'secondary_link', 'tertiary_link']);
const LAMP_SPACING = 32;
const SIDEWALK_LIFT = 0.12;
const WIRE_KINDS = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'service', 'living_street', 'primary']);
const CELL = 250;

function hash(i, salt) {
  let h = Math.imul(i ^ Math.imul(salt, 0x9e3779b1), 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Ambient light for a lamp post at street level (same units as the kit instance light): open sky, less where the
// street canyon hides it, plus warm bounce from the walls.
function streetLight(blocked) {
  const k = 1 - 0.75 * blocked;
  return [0.30 * k + 0.17 * blocked, 0.32 * k + 0.14 * blocked, 0.35 * k + 0.11 * blocked];
}

export function placeLamps(roads, terrain, walls) {
  const tiles = new Map(); // "i,j" -> number[]
  // street lamps along the bigger roads, alternating sides, on the sidewalk just behind the kerb
  let lamps = 0;
  roads.forEach((r, ri) => {
    if (!LAMP_KINDS.has(r.kind) || !(r.width >= 7)) return;
    const off = r.width / 2 + 0.45;
    let a = hash(ri, 21) * LAMP_SPACING, k = 0;
    for (let i = 0; i < r.pts.length - 1; i++) {
      const [x0, z0] = r.pts[i], [x1, z1] = r.pts[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.5) continue;
      const dx = (x1 - x0) / len, dz = (z1 - z0) / len, lx = -dz, lz = dx;
      for (; a < len; a += LAMP_SPACING, k++) {
        const side = k % 2 ? 1 : -1;
        const cx = x0 + dx * a, cz = z0 + dz * a;
        if (walls.raycast(cx, cz, lx * side, lz * side, off + 0.4)) continue; // no sidewalk here
        const x = cx + lx * off * side, z = cz + lz * off * side;
        const y = terrain.heightAt(x, z) + SIDEWALK_LIFT;
        const light = streetLight(walls.blockedBothSides(x, z, y, lx, lz, 40));
        const tk = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
        if (!tiles.has(tk)) tiles.set(tk, []);
        tiles.get(tk).push(LAMP, x, y, z, -side * lx, -side * lz, 1, 1, hash(ri, k), ...light);
        lamps++;
      }
      a -= len;
    }
  });
  const out = new Map();
  for (const [k, v] of tiles) out.set(k, new Float32Array(v));
  return { tiles: out, lamps };
}

// Overhead cables across the streets (power and neighbourhood-generator lines, everywhere in Dahye):
// sagging spans between facing buildings, 1-3 per crossing. Returns tile key -> line positions.
export function placeWires(roads, terrain, walls) {
  const tiles = new Map();
  let spans = 0;
  const SEG = 10;
  roads.forEach((r, ri) => {
    if (!WIRE_KINDS.has(r.kind)) return;
    let a = 3 + hash(ri, 31) * 8, k = 0;
    for (let i = 0; i < r.pts.length - 1; i++) {
      const [x0, z0] = r.pts[i], [x1, z1] = r.pts[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.5) continue;
      const dx = (x1 - x0) / len, dz = (z1 - z0) / len, lx = -dz, lz = dx;
      for (; a < len; a += 7 + hash(ri * 977 + k, 33) * 9, k++) {
        if (hash(ri * 977 + k, 35) > 0.75) continue;
        const cx = x0 + dx * a, cz = z0 + dz * a;
        // a wall on each side: rays slip through gaps between buildings, so also try a few metres along
        const findWall = (sx) => {
          for (const o of [0, 2.5, -2.5, 5, -5]) {
            const h = walls.raycast(cx + dx * o, cz + dz * o, lx * sx, lz * sx, 20);
            if (h) return { ...h, along: o };
          }
          return null;
        };
        const hl = findWall(1), hr = findWall(-1);
        if (!hl || !hr || hl.dist + hr.dist > 26) continue;
        const nWires = 1 + Math.floor(hash(ri * 977 + k, 37) * 3);
        const s0 = hl.along + (hash(ri * 977 + k, 39) - 0.5) * 2, s1 = hr.along + (hash(ri * 977 + k, 41) - 0.5) * 2;
        const pa = [cx + lx * (hl.dist - 0.05) + dx * s0, cz + lz * (hl.dist - 0.05) + dz * s0];
        const pb = [cx - lx * (hr.dist - 0.05) + dx * s1, cz - lz * (hr.dist - 0.05) + dz * s1];
        const ya0 = Math.min(terrain.heightAt(...pa) + 3.6 + hash(ri * 977 + k, 43) * 3.5, hl.top - 0.4);
        const yb0 = Math.min(terrain.heightAt(...pb) + 3.6 + hash(ri * 977 + k, 45) * 3.5, hr.top - 0.4);
        const span = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
        const tk = `${Math.floor(cx / CELL)},${Math.floor(cz / CELL)}`;
        if (!tiles.has(tk)) tiles.set(tk, []);
        const out = tiles.get(tk);
        for (let w = 0; w < nWires; w++) {
          const ya = ya0 - w * 0.18, yb = yb0 - w * 0.12, sag = 0.2 + span * 0.035 + w * 0.08;
          const shift = (w - (nWires - 1) / 2) * 0.25;
          let prev = null;
          for (let q = 0; q <= SEG; q++) {
            const t = q / SEG;
            const x = pa[0] + (pb[0] - pa[0]) * t + dx * shift, z = pa[1] + (pb[1] - pa[1]) * t + dz * shift;
            const y = ya + (yb - ya) * t - sag * 4 * t * (1 - t);
            if (prev) out.push(...prev, x, y, z);
            prev = [x, y, z];
          }
          spans++;
        }
      }
      a -= len;
    }
  });
  const out = new Map();
  for (const [k, v] of tiles) out.set(k, new Float32Array(v));
  return { tiles: out, spans };
}

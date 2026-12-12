// Settlement type of each building, for the country build (pipeline/country.mjs).
//
// The Dahye height tables (heights.mjs) describe a dense concrete city. Most of Lebanon is towns and
// mountain villages: two- and three-storey houses, many of them in sandstone with red-tile hip roofs.
// Density tells them apart. Measured 2026-12-10 as buildings within the 600 m square around each one:
// Dahye / south Beirut median ~400 (10th percentile ~190), Metn and north villages median 40-75
// (90th percentile ~150). Height above the sea pushes towards the village look.
//
// Writes on each building: style 'v' (village) or 't' (town), roof 'hip' where a pitched roof fits,
// and, for estimated heights only, new levels/height (eave height: hip roofs have no parapet).

import { seeded, FLOOR_HEIGHT } from './heights.mjs';

const CELL = 200;
const CITY = 220, TOWN = 110; // counts in the 3x3-cell window
const VILLAGE_FLOORS = [[1, 3], [2, 5], [3, 2]];
const TOWN_FLOORS = [[2, 3], [3, 4], [4, 3], [5, 2], [6, 1]];
const FLAT_KINDS = new Set(['industrial', 'warehouse', 'commercial', 'retail', 'school', 'hospital', 'mosque', 'church', 'garage', 'garages', 'roof', 'shed', 'hut', 'kiosk', 'part']);

function pick(table, r) {
  const total = table.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  for (const [f, w] of table) { acc += w / total; if (r <= acc) return f; }
  return table[table.length - 1][0];
}

function centroid(ring) {
  let x = 0, z = 0;
  for (const [px, pz] of ring) { x += px; z += pz; }
  return [x / ring.length, z / ring.length];
}

function ringArea(r) {
  let s = 0;
  for (let i = 0; i < r.length; i++) { const [x0, z0] = r[i], [x1, z1] = r[(i + 1) % r.length]; s += x0 * z1 - x1 * z0; }
  return Math.abs(s / 2);
}

/** @param buildings from extractFeatures; @param altitude (x, z) -> metres above sea level */
export function classifySettlements(buildings, altitude) {
  const cells = new Map();
  const cs = buildings.map((b) => {
    const c = centroid(b.outer);
    const k = `${Math.floor(c[0] / CELL)}_${Math.floor(c[1] / CELL)}`;
    cells.set(k, (cells.get(k) || 0) + 1);
    return c;
  });
  const stats = { city: 0, town: 0, village: 0, hip: 0 };
  buildings.forEach((b, i) => {
    const [x, z] = cs[i];
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    let n = 0;
    for (let a = -1; a <= 1; a++) for (let c = -1; c <= 1; c++) n += cells.get(`${cx + a}_${cz + c}`) || 0;
    const alt = altitude(x, z);
    const up = alt > 700 ? 1.6 : alt > 350 ? 1.25 : 1; // mountain towns stay low and roofed at higher densities
    const style = n >= CITY * up ? null : n >= TOWN * up ? 't' : 'v';
    if (!style) { stats.city++; return; }
    stats[style === 'v' ? 'village' : 'town']++;
    b.style = style;
    const area = ringArea(b.outer);
    const house = !FLAT_KINDS.has(b.kind) && b.minHeight <= 0 && area >= 30 && area <= (style === 'v' ? 320 : 260);
    if (b.estimated) {
      const levels = pick(style === 'v' ? VILLAGE_FLOORS : TOWN_FLOORS, seeded(String(b.id), 11));
      b.levels = area > 600 ? Math.min(levels, 3) : levels;
    }
    // red tiles: common in villages, rarer in towns, and more so up the mountain
    const pRoof = (style === 'v' ? 0.5 : 0.22) * (alt > 600 ? 1.3 : 1);
    if (house && b.levels <= 4 && seeded(String(b.id), 12) < pRoof) { b.roof = 'hip'; stats.hip++; }
    if (b.estimated) {
      const extra = 0.3 + seeded(String(b.id), 7) * 0.5;
      b.height = Math.round((b.levels * FLOOR_HEIGHT * 0.95 + extra + (b.roof ? 0 : 1.2)) * 100) / 100;
    }
  });
  return stats;
}

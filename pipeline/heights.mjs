// Step 3: building heights. Real tags first, then estimates. Rules documented in docs/ARCHITECTURE.md.
// In Haret Hreik (test area, 2026-12-08) 0 of 511 buildings had a height and 1 had levels,
// so the estimate is what most buildings get. Tune it here.

export const FLOOR_HEIGHT = 3.2; // metres, typical Dahye concrete frame
const PARAPET = 1.2;

// Deterministic 0..1 random from a string id (stable between runs).
export function seeded(id, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

function parseMetres(v) {
  if (v == null) return null;
  const m = String(v).replace(',', '.').match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  let n = parseFloat(m[0]);
  if (/ft|'/.test(v)) n *= 0.3048;
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Weighted pick of a floor count from [[floors, weight], ...].
function pickFloors(table, r) {
  const total = table.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  for (const [f, w] of table) {
    acc += w / total;
    if (r <= acc) return f;
  }
  return table[table.length - 1][0];
}

// Dahye residential: dense 5-10 storey blocks, most commonly 6-8.
const RESIDENTIAL = [[4, 1], [5, 3], [6, 5], [7, 6], [8, 5], [9, 3], [10, 2], [11, 1], [12, 0.5]];
const SMALL = [[2, 2], [3, 3], [4, 3], [5, 2]];
const TINY = [[1, 3], [2, 1]];
const LOW_WIDE = [[1, 2], [2, 2], [3, 1]];

const KIND_TABLES = {
  school: [[3, 2], [4, 3], [5, 1]],
  hospital: [[4, 1], [5, 2], [6, 2], [8, 1]],
  commercial: [[3, 1], [4, 2], [6, 2], [8, 1]],
  retail: [[1, 2], [2, 2], [3, 1]],
  industrial: LOW_WIDE,
  warehouse: LOW_WIDE,
  garage: [[1, 1]],
  garages: [[1, 1]],
  shed: [[1, 1]],
  hut: [[1, 1]],
  kiosk: [[1, 1]],
  roof: [[1, 1]],
};

/**
 * @returns {{ height: number, minHeight: number, levels: number, estimated: boolean }}
 */
export function buildingHeight(tags, id, footprintArea) {
  const kind = tags.building || tags['building:part'] || 'yes';
  const minHeight =
    parseMetres(tags.min_height) ??
    (tags['building:min_level'] ? parseFloat(tags['building:min_level']) * FLOOR_HEIGHT : 0);

  const tagged = parseMetres(tags.height) ?? parseMetres(tags['building:height']);
  const levelsTag = parseFloat(tags['building:levels']);
  const roofLevels = parseFloat(tags['roof:levels']) || 0;

  if (tagged) {
    const levels = Number.isFinite(levelsTag) ? levelsTag : Math.max(1, Math.round((tagged - minHeight) / FLOOR_HEIGHT));
    return { height: tagged, minHeight, levels, estimated: false };
  }
  if (Number.isFinite(levelsTag) && levelsTag > 0) {
    const levels = levelsTag + roofLevels;
    return { height: levels * FLOOR_HEIGHT + PARAPET, minHeight, levels, estimated: false };
  }

  const r = seeded(id);
  let table;
  if (kind === 'mosque') {
    // Prayer hall; minarets come from separate building:part / man_made=minaret when mapped.
    table = [[2, 1], [3, 1]];
  } else if (KIND_TABLES[kind]) table = KIND_TABLES[kind];
  else if (footprintArea < 40) table = TINY;
  else if (footprintArea < 120) table = SMALL;
  else if (footprintArea > 1500 && !['residential', 'apartments'].includes(kind)) table = LOW_WIDE;
  else table = RESIDENTIAL;

  const levels = pickFloors(table, r);
  // Ground floors in Dahye are often taller shops; add a little per-building variation.
  const extra = 0.6 + seeded(id, 7) * 0.8;
  return { height: levels * FLOOR_HEIGHT + extra + PARAPET, minHeight, levels, estimated: true };
}

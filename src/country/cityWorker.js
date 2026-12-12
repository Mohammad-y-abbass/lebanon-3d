// Background thread for the country view's city tiles (world.js). Building and road geometry, street lamps,
// lamps and cables for a 2 km tile take 0.3-0.7 s of JavaScript; done here, the frame never waits for it.
// The main thread only wraps the returned typed arrays in meshes, a 250 m cell at a time.
//
// Messages in:  { type: 'init', base, T, N, step, ov }            overview heights for far fallback
//               { type: 'build', key, heights: [[key, Int16Array]] } 20 m heights of the tile and neighbours
//               { type: 'far', key, heights }                    plain blocks for the far ring (far.js)
// Messages out: { type, key, data } or { type, key, error }
import { buildingData } from '../buildings.js';
import { roadData } from '../roads.js';
import { placeLamps, placeWires } from '../street.js';
import { farData } from './far.js';

let cfg = null;
const heights = new Map();

function bilerp(h, cols, fc, fr, rows = cols) {
  fc = Math.min(cols - 1.001, Math.max(0, fc)); fr = Math.min(rows - 1.001, Math.max(0, fr));
  const c = Math.floor(fc), r = Math.floor(fr), u = fc - c, v = fr - r, i = r * cols + c;
  return ((h[i] * (1 - u) + h[i + 1] * u) * (1 - v) + (h[i + cols] * (1 - u) + h[i + cols + 1] * u) * v) / 10;
}

// same as CountryWorld.heightAt
const terrain = {
  heightAt(x, z) {
    const { T, N, step, ov } = cfg, tx = Math.floor(x / T), tz = Math.floor(z / T);
    const h = heights.get(`${tx}_${tz}`);
    if (h) return bilerp(h, N, (x - tx * T) / step, (z - tz * T) / step);
    return bilerp(ov.h, ov.cols, (x - ov.minX) / ov.step, (z - ov.minZ) / ov.step, ov.rows);
  },
};

// Buildings as solids for the plane to hit (world.hitAt): per building its box, bottom, top and footprint.
// meta: 8 floats each (minX, minZ, maxX, maxZ, bottom, top, first point, point count); pts: x, z pairs.
function solidData(buildings, bases) {
  let n = 0;
  for (const bd of buildings) n += bd.outer.length;
  const meta = new Float32Array(buildings.length * 8), pts = new Float32Array(n * 2);
  let p = 0;
  buildings.forEach((bd, i) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    const first = p;
    for (const [x, z] of bd.outer) {
      pts[p * 2] = x; pts[p * 2 + 1] = z; p++;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
    meta.set([x0, z0, x1, z1, bases[i] + (bd.minHeight || 0), bases[i] + bd.height, first, bd.outer.length], i * 8);
  });
  return { meta, pts };
}

self.onmessage = async ({ data: m }) => {
  if (m.type === 'init') { cfg = m; return; }
  if (m.type !== 'build' && m.type !== 'far') return;
  const reply = (msg, transfer) => self.postMessage({ type: m.type, key: m.key, ...msg }, transfer);
  try {
    for (const [k, h] of m.heights) heights.set(k, h);
    const tile = await fetch(`${cfg.base}tiles/${m.key}.json`).then((r) => (r.ok ? r.json() : null));
    if (!tile) { reply({ data: null }); return; }
    if (m.type === 'far') {
      const f = farData(tile.buildings, terrain);
      reply({ data: f }, [f.pos.buffer, f.nrm.buffer, f.info.buffer, f.wall.buffer]);
      return;
    }
    const { buildings, roads, areas } = tile;
    const b = buildingData(buildings, terrain);
    const solids = solidData(buildings, b.bases);
    const r = roads.length ? roadData(roads, terrain, b.walls) : null;
    const lamps = roads.length ? placeLamps(roads, terrain, b.walls) : null;
    // facade kit pieces, per 250 m cell (the same keys as the cells)
    const facade = new Map();
    for (const [k, g] of b.cells) { if (g.kit.length) facade.set(k, g.kit); delete g.kit; }
    const wires = roads.length ? placeWires(roads, terrain, b.walls) : null;
    // heights of tiles far from here are not needed again: keep the worker's copy small
    for (const k of heights.keys()) {
      const [tx, tz] = k.split('_').map(Number), [cx, cz] = m.key.split('_').map(Number);
      if (Math.abs(tx - cx) > 3 || Math.abs(tz - cz) > 3) heights.delete(k);
    }
    const transfer = [];
    transfer.push(solids.meta.buffer, solids.pts.buffer);
    for (const g of b.cells.values()) {
      transfer.push(g.pos.buffer, g.nrm.buffer, g.uv.buffer, g.info.buffer, g.kind.buffer, g.canyon.buffer, g.bal.buffer, g.roof.pos.buffer, g.roof.uv.buffer, g.roof.col.buffer);
    }
    if (r) for (const t of Object.values(r)) transfer.push(t.pos.buffer, t.nrm.buffer, t.uv.buffer, t.width.buffer, t.block.buffer);
    for (const p of [lamps, wires]) if (p) for (const a of p.tiles.values()) transfer.push(a.buffer);
    reply({
      data: {
        nBuildings: buildings.length, cells: b.cells, roads: r, areas, facade, solids,
        lamps: lamps && { tiles: lamps.tiles, lamps: lamps.lamps },
        wires: wires && { tiles: wires.tiles, spans: wires.spans },
      },
    }, transfer);
  } catch (e) {
    reply({ error: e.message });
  }
};

// The whole of Lebanon, cut into 2 km tiles the viewer streams around the camera (docs/ARCHITECTURE.md).
//
//   node pipeline/country.mjs fetch-terrain   elevation, AWS Terrain Tiles z13 (~16 m/px; source is 30 m SRTM)
//   node pipeline/country.mjs fetch-osm       OpenStreetMap in 8 km blocks via Overpass (resumable)
//   node pipeline/country.mjs build           -> public/data/lb/ (index.json, tiles/, terrain/, overview.bin)
//   ... --only=bx_bz,bx_bz   limit fetch-osm / build to some blocks (block = 4x4 tiles)
//
// Same local frame as everything else (pipeline/geo.mjs, origin at Dahye): east +x, north -z, metres.
// Tile (tx, tz) covers x in [tx*2000, (tx+1)*2000), z likewise. Block (bx, bz) = tiles 4bx..4bx+3.
import { readFile, writeFile, mkdir, access, readdir } from 'node:fs/promises';
import { ORIGIN, OVERPASS_MIRRORS, USER_AGENT, TERRAIN } from './config.mjs';
import { makeProjection, lonToPx, latToPx } from './geo.mjs';
import { decodePng } from './png.mjs';
import { extractFeatures } from './osm-features.mjs';
import { classifySettlements } from './settlement.mjs';
import { buildAirports } from './airports.mjs';

export const LEBANON = { south: 33.03, west: 35.08, north: 34.71, east: 36.65 };
export const TILE = 2000, BLOCK = 4, TERRAIN_STEP = 20, TERRAIN_Z = 13, OVERVIEW_STEP = 200;
const RAW = 'data/raw/lb', OUT = 'public/data/lb';
const proj = makeProjection(ORIGIN);
const r2 = (v) => Math.round(v * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => access(p).then(() => true, () => false);

// Local-metre extent of Lebanon's bbox, snapped to tiles
const [X0, Z0] = proj.toXZ(LEBANON.north, LEBANON.west);
const [X1, Z1] = proj.toXZ(LEBANON.south, LEBANON.east);
export const GRID = { tx0: Math.floor(X0 / TILE), tz0: Math.floor(Z0 / TILE), tx1: Math.floor(X1 / TILE), tz1: Math.floor(Z1 / TILE) };
const bx0 = Math.floor(GRID.tx0 / BLOCK), bz0 = Math.floor(GRID.tz0 / BLOCK), bx1 = Math.floor(GRID.tx1 / BLOCK), bz1 = Math.floor(GRID.tz1 / BLOCK);

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
function blocks() {
  const out = [];
  for (let bz = bz0; bz <= bz1; bz++) for (let bx = bx0; bx <= bx1; bx++) if (!only || only.includes(`${bx}_${bz}`)) out.push([bx, bz]);
  return out;
}
const blockBBox = (bx, bz, pad = 0) => {
  const x0 = bx * BLOCK * TILE - pad, z0 = bz * BLOCK * TILE - pad, x1 = (bx + 1) * BLOCK * TILE + pad, z1 = (bz + 1) * BLOCK * TILE + pad;
  const [north, west] = proj.toLatLon(x0, z0), [south, east] = proj.toLatLon(x1, z1);
  return { south, west, north, east };
};

// ---------------- terrain ----------------
const terrainPath = (x, y) => `data/raw/terrain/${TERRAIN_Z}/${x}/${y}.png`;
async function fetchTerrain() {
  const z = TERRAIN_Z;
  const xs = [Math.floor(lonToPx(LEBANON.west, z) / 256), Math.floor(lonToPx(LEBANON.east, z) / 256)];
  const ys = [Math.floor(latToPx(LEBANON.north, z) / 256), Math.floor(latToPx(LEBANON.south, z) / 256)];
  const queue = [];
  for (let x = xs[0]; x <= xs[1]; x++) for (let y = ys[0]; y <= ys[1]; y++) queue.push([x, y]);
  console.log(`terrain: ${queue.length} tiles at z${z}`);
  let got = 0, done = 0;
  const worker = async () => {
    while (queue.length) {
      const [x, y] = queue.shift();
      const p = terrainPath(x, y);
      if (!(await exists(p))) {
        for (let a = 0; ; a++) {
          try {
            const res = await fetch(TERRAIN.url(z, x, y), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60_000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await mkdir(p.slice(0, p.lastIndexOf('/')), { recursive: true });
            await writeFile(p, Buffer.from(await res.arrayBuffer()));
            got++;
            break;
          } catch (e) { if (a >= 4) throw e; await sleep(1000 * 2 ** a); }
        }
      }
      if (++done % 50 === 0) process.stdout.write(`  ${done}\r`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log(`terrain: downloaded ${got}, already had ${done - got}`);
}

async function terrainSampler() {
  const z = TERRAIN_Z, imgs = new Map();
  const dir = `data/raw/terrain/${z}`;
  for (const x of await readdir(dir)) for (const f of await readdir(`${dir}/${x}`)) imgs.set(`${x}/${parseInt(f)}`, decodePng(await readFile(`${dir}/${x}/${f}`)));
  const px = (gx, gy) => {
    const tx = Math.floor(gx / 256), ty = Math.floor(gy / 256), img = imgs.get(`${tx}/${ty}`);
    if (!img) return 0;
    const o = ((gy - ty * 256) * 256 + (gx - tx * 256)) * img.channels;
    return img.data[o] * 256 + img.data[o + 1] + img.data[o + 2] / 256 - 32768;
  };
  // bilinear, metres above sea level, sea floor clamped to 0
  return (x, zz) => {
    const [lat, lon] = proj.toLatLon(x, zz);
    const fx = lonToPx(lon, z) - 0.5, fy = latToPx(lat, z) - 0.5;
    const ix = Math.floor(fx), iy = Math.floor(fy), u = fx - ix, v = fy - iy;
    const h = (px(ix, iy) * (1 - u) + px(ix + 1, iy) * u) * (1 - v) + (px(ix, iy + 1) * (1 - u) + px(ix + 1, iy + 1) * u) * v;
    return Math.max(0, h);
  };
}

// ---------------- OSM ----------------
function query(b) {
  const bb = `(area.lb)(${b.south},${b.west},${b.north},${b.east})`;
  return `[out:json][timeout:300][maxsize:1073741824];
area["ISO3166-1"="LB"][admin_level=2]->.lb;
(
  way["building"]${bb}; relation["building"]${bb};
  way["highway"]${bb};
  way["landuse"]${bb}; relation["landuse"]${bb};
  way["leisure"]${bb}; relation["leisure"]${bb};
  way["natural"]${bb}; relation["natural"]${bb};
  way["amenity"~"^(parking|school|university|college|hospital|place_of_worship|marketplace|grave_yard)$"]${bb};
  way["waterway"]${bb};
  way["man_made"~"^(pier|breakwater)$"]${bb};
  node["natural"="tree"]${bb};
);
out body;
>;
out skel qt;`;
}

async function overpass(q) {
  let last;
  for (let round = 0; round < 4; round++) {
    for (const url of OVERPASS_MIRRORS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(q),
          signal: AbortSignal.timeout(400_000),
        });
        const text = await res.text();
        if (!res.ok || !text.trimStart().startsWith('{')) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
        const json = JSON.parse(text);
        if (json.remark && /error|timed out|runtime/i.test(json.remark)) throw new Error(json.remark.slice(0, 80));
        return text;
      } catch (e) { last = e; process.stdout.write(`(${e.message.split('\n')[0]}) `); }
    }
    await sleep(15_000 * 2 ** round);
  }
  throw last;
}

async function fetchOsm() {
  await mkdir(`${RAW}/osm`, { recursive: true });
  const list = blocks();
  console.log(`osm: ${list.length} blocks of ${BLOCK * TILE / 1000} km`);
  let i = 0;
  for (const [bx, bz] of list) {
    i++;
    const p = `${RAW}/osm/${bx}_${bz}.json`;
    if (await exists(p)) continue;
    process.stdout.write(`  [${i}/${list.length}] block ${bx}_${bz} ... `);
    // a little padding so buildings straddling the edge arrive whole (they're assigned by centroid)
    const text = await overpass(query(blockBBox(bx, bz, 150)));
    await writeFile(p, text);
    console.log(`${(text.length / 1e6).toFixed(1)} MB`);
    await sleep(1500); // be gentle with the public servers
  }
  console.log('osm: done');
}

// ---------------- build ----------------
// Country-scale trees: sparser than the Dahye detail areas, and capped per tile.
const TREE_SPACING = { park: 10, trees: 12, cemetery: 14, grass: 30 };

async function build() {
  const height = await terrainSampler();
  await mkdir(`${OUT}/tiles`, { recursive: true });
  await mkdir(`${OUT}/terrain`, { recursive: true });
  const index = {};
  const prev = await readFile(`${OUT}/index.json`, 'utf8').then(JSON.parse, () => null);
  if (prev && only) Object.assign(index, prev.tiles);

  // terrain for every tile in the grid that has land (also Syria's side of the border: mountains you see)
  const N = TILE / TERRAIN_STEP + 1;
  let land = 0;
  for (let tz = GRID.tz0; tz <= GRID.tz1; tz++) for (let tx = GRID.tx0; tx <= GRID.tx1; tx++) {
    if (only && !only.includes(`${Math.floor(tx / BLOCK)}_${Math.floor(tz / BLOCK)}`)) continue;
    const h = new Int16Array(N * N); // decimetres
    let max = 0;
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      const v = height(tx * TILE + c * TERRAIN_STEP, tz * TILE + r * TERRAIN_STEP);
      h[r * N + c] = Math.round(Math.min(3270, v) * 10);
      max = Math.max(max, v);
    }
    const key = `${tx}_${tz}`;
    if (max > 0.5) { await writeFile(`${OUT}/terrain/${key}.bin`, Buffer.from(h.buffer)); land++; index[key] = { ...(index[key] || {}), t: 1, max: Math.round(max) }; }
  }
  console.log(`terrain: ${land} land tiles`);

  // features, block by block
  let nb = 0;
  for (const [bx, bz] of blocks()) {
    const p = `${RAW}/osm/${bx}_${bz}.json`;
    if (!(await exists(p))) continue;
    const osm = JSON.parse(await readFile(p, 'utf8'));
    if (!osm.elements.length) continue;
    const bx0m = bx * BLOCK * TILE, bz0m = bz * BLOCK * TILE, size = BLOCK * TILE;
    const inBlock = ([x, z]) => x >= bx0m && x < bx0m + size && z >= bz0m && z < bz0m + size;
    const f = extractFeatures(osm, { inArea: inBlock, inTerrain: inBlock, treeSpacing: TREE_SPACING, maxTreeArea: 300 * 300 });
    const sett = classifySettlements(f.buildings, height);
    const tiles = new Map();
    const tileOf = ([x, z]) => {
      // stay inside this block: a neighbouring block writes its own tiles
      x = Math.min(bx0m + size - 1, Math.max(bx0m, x)); z = Math.min(bz0m + size - 1, Math.max(bz0m, z));
      const key = `${Math.floor(x / TILE)}_${Math.floor(z / TILE)}`;
      if (!tiles.has(key)) tiles.set(key, { buildings: [], roads: [], areas: [], trees: [] });
      return tiles.get(key);
    };
    const center = (ring) => { let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity; for (const [x, z] of ring) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); } return [(x0 + x1) / 2, (z0 + z1) / 2]; };
    for (const b of f.buildings) tileOf(center(b.outer)).buildings.push(b);
    for (const a of f.areas) tileOf(center(a.outer)).areas.push(a);
    for (const t of f.trees) tileOf(t).trees.push(t);
    // roads: split into per-tile pieces (a shared point on the edge keeps them joined)
    for (const r of f.roads) {
      let seg = [], key = null;
      const flush = () => { if (seg.length > 1) tileOf(seg[Math.floor(seg.length / 2)]).roads.push({ ...r, pts: seg }); };
      for (const pt of r.pts) {
        const k = `${Math.floor(pt[0] / TILE)}_${Math.floor(pt[1] / TILE)}`;
        if (key !== null && k !== key) { seg.push(pt); flush(); seg = [seg[seg.length - 1]]; }
        else seg.push(pt);
        key = k;
      }
      flush();
    }
    for (const [key, t] of tiles) {
      if (t.trees.length > 6000) t.trees.length = 6000;
      await writeFile(`${OUT}/tiles/${key}.json`, JSON.stringify(t));
      index[key] = { ...(index[key] || {}), b: t.buildings.length, r: t.roads.length, a: t.areas.length, tr: t.trees.length };
    }
    nb++;
    process.stdout.write(`  block ${bx}_${bz}: ${f.buildings.length} buildings (${sett.town} town, ${sett.village} village, ${sett.hip} tiled roofs) in ${tiles.size} tiles\n`);
  }

  // overview: the whole grid at 200 m, for far terrain
  const ocols = Math.round(((GRID.tx1 - GRID.tx0 + 1) * TILE) / OVERVIEW_STEP) + 1;
  const orows = Math.round(((GRID.tz1 - GRID.tz0 + 1) * TILE) / OVERVIEW_STEP) + 1;
  const ov = new Int16Array(ocols * orows);
  for (let r = 0; r < orows; r++) for (let c = 0; c < ocols; c++) ov[r * ocols + c] = Math.round(Math.min(3270, height(GRID.tx0 * TILE + c * OVERVIEW_STEP, GRID.tz0 * TILE + r * OVERVIEW_STEP)) * 10);
  await writeFile(`${OUT}/overview.bin`, Buffer.from(ov.buffer));

  const meta = {
    origin: ORIGIN, tile: TILE, terrainStep: TERRAIN_STEP, grid: GRID,
    overview: { cols: ocols, rows: orows, step: OVERVIEW_STEP, minX: GRID.tx0 * TILE, minZ: GRID.tz0 * TILE },
    generatedAt: new Date().toISOString(),
    attribution: ['© OpenStreetMap contributors (ODbL)', 'Elevation: AWS Terrain Tiles (Mapzen), incl. NASA SRTM'],
    tiles: index,
  };
  await writeFile(`${OUT}/index.json`, JSON.stringify(meta));
  await buildAirports(height, { OUT, TILE, TERRAIN_STEP }).catch((e) => console.warn('airports skipped:', e.message));
  const totals = Object.values(index).reduce((s, t) => ({ b: s.b + (t.b || 0), r: s.r + (t.r || 0) }), { b: 0, r: 0 });
  console.log(`build: ${nb} blocks, ${Object.keys(index).length} tiles, ${totals.b} buildings, ${totals.r} road pieces -> ${OUT}/`);
}

const cmd = process.argv[2];
if (cmd === 'fetch-terrain') await fetchTerrain();
else if (cmd === 'fetch-osm') await fetchOsm();
else if (cmd === 'build') await build();
else if (cmd === 'airports') await buildAirports(await terrainSampler(), { OUT, TILE, TERRAIN_STEP });
else console.log('usage: node pipeline/country.mjs fetch-terrain | fetch-osm | build | airports  [--only=bx_bz,...]\n'
  + `grid: tiles x ${GRID.tx0}..${GRID.tx1}, z ${GRID.tz0}..${GRID.tz1}; blocks x ${bx0}..${bx1}, z ${bz0}..${bz1}`);

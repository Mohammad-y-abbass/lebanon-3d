import * as THREE from 'three';
import { NOISE_GLSL, LIGHT_GLSL, KIT_GLSL, FACADE_GLSL, patchMaterial } from './shaders.js';
import { SAT_GLSL, satUniforms } from './satellite.js';
import { ATMOS_GLSL, atmos } from './atmosphere.js';
import { cellKey, blockKey, RANGES } from './lod.js';
import { WallIndex } from './walls.js';

const PARAPET = 1.2;
const CANYON_RANGE = 45; // metres to look across the street for a facing building
const OPEN = 999; // canyon distance meaning "nothing in front"

function hash(str, salt = 0) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

// The facade shader's hash12 (src/shaders.js) in float32 steps, so the worker can predict which ground-floor bays
// the shader paints as shops (awnings go over those).
const f32 = Math.fround;
const fract32 = (x) => f32(x - Math.floor(x));
/** Per-building facade values, the same for the near buildings and the far blocks (country/far.js):
 *  [floor height, seed, ground floor height, total height] and the kind (0 apartments, 1 low/shed, 2 mosque,
 *  3 village/town house). */
export function facadeInfo(b) {
  const seed = hash(b.id);
  const levels = Math.max(1, b.levels);
  const groundFloor = levels >= 3 ? 4.0 + seed * 0.6 : 3.2;
  const floorH = levels > 1 ? (b.height - PARAPET - groundFloor) / (levels - 1) : b.height - PARAPET;
  const kind = b.kind === 'mosque' ? 2 : b.style && levels <= 3 ? 3 : levels <= 2 && b.outer.length > 0 && b.height < 8 ? 1 : 0;
  return { info: [floorH, seed, groundFloor, b.height], kind, seed, levels, groundFloor, floorH };
}

export function hash12(px, py) {
  let x = fract32(f32(px * f32(0.1031))), y = fract32(f32(py * f32(0.1031))), z = x;
  const d = f32(f32(f32(x * f32(y + f32(33.33))) + f32(y * f32(z + f32(33.33)))) + f32(z * f32(x + f32(33.33))));
  x = f32(x + d); y = f32(y + d); z = f32(z + d);
  return fract32(f32(f32(x + y) * z));
}

// Facade kit pieces (blender/kit.py) placed on the walls by buildingData and drawn near the camera by
// country/streets.js. Records: piece, x, y, z, nx, nz (wall normal), sx, sy, seed, light rgb (src/kit.js).
export const FACADE_PIECES = ['railing', 'ac_unit', 'window_grille', 'awning', 'balcony_awning'];
const [P_RAIL, P_AC, P_GRILLE, P_AWNING, P_BAL_AWNING] = [0, 1, 2, 3, 4];
const BAL_BITS = 22; // balcony bays per wall the shader can be told about (float32 holds 24 bits exactly)

// Ambient light at a point of a wall facing a building `cw` away and `dh` metres taller (same units as
// street.js): open sky, less in a canyon, plus warm bounce.
function wallLight(cw, dh) {
  const b = dh > 0 ? 0.85 * dh / Math.hypot(dh, cw) : 0;
  const k = 1 - 0.75 * b;
  return [0.30 * k + 0.17 * b, 0.32 * k + 0.14 * b, 0.35 * k + 0.11 * b];
}

/**
 * Building geometry (walls, flat and tiled roofs, rooftop props) as plain typed arrays, per 250 m cell: no three.js objects, no DOM,
 * so it runs in the worker (src/country/cityWorker.js). buildingMeshSteps() turns it into meshes.
 */
export function buildingData(buildings, terrain) {
  const cells = new Map();
  const colliders = [];
  const walls = new WallIndex();

  // Pass 1: ground level and roof height of every building, and every wall into the index,
  // so pass 2 can look across the street at the neighbours.
  const bases = new Float32Array(buildings.length);
  buildings.forEach((b, bi) => {
    let gMin = Infinity;
    for (const [x, z] of b.outer) gMin = Math.min(gMin, terrain.heightAt(x, z));
    bases[bi] = gMin;
    if (b.minHeight > 0) return; // overhanging parts don't wall in the street
    for (const ring of [b.outer, ...(b.holes || [])]) {
      for (let i = 0; i < ring.length; i++) {
        const [x0, z0] = ring[i], [x1, z1] = ring[(i + 1) % ring.length];
        walls.add(x0, z0, x1, z1, gMin + b.height, bi);
      }
    }
  });

  // Pass 2: geometry.
  for (let bi = 0; bi < buildings.length; bi++) {
    const b = buildings[bi];
    const rings = [b.outer, ...(b.holes || [])];
    let cx = 0, cz = 0;
    for (const [x, z] of b.outer) { cx += x; cz += z; }
    cx /= b.outer.length; cz /= b.outer.length;

    const fi = facadeInfo(b);
    const seed = fi.seed;
    const base = bases[bi]; // facade coordinates are measured from here so floor lines stay level
    const bottom = b.minHeight > 0 ? base + b.minHeight : base - 1.0; // sink into slopes
    const top = base + b.height;
    const hip = b.roof === 'hip' ? hipFrame(b.outer) : null; // pitched tile roof: no parapet, eaves at `top`
    const roofY = hip ? top : top - PARAPET; // roof slab; the parapet rises above it to `top`
    const { levels, groundFloor, floorH, info, kind: kindCode } = fi;

    const key = cellKey(cx, cz);
    if (!cells.has(key)) cells.set(key, { pos: [], nrm: [], uv: [], info: [], kind: [], canyon: [], bal: [], props: [], kit: [], roof: { pos: [], uv: [], col: [] } });
    const g = cells.get(key);
    let cw = OPEN, ch = 0; // canyon of the current wall: distance to and height of the facing building
    let balM = 0, balR = 0, balBase = 0; // balcony bays of the current wall (bit masks from bay balBase), see the shader
    const push = (x, y, z, nx, ny, nz, u, v) => {
      g.pos.push(x, y, z); g.nrm.push(nx, ny, nz); g.uv.push(u, v);
      g.info.push(...info); g.kind.push(kindCode); g.canyon.push(cw, ch); g.bal.push(balM, balR, balBase);
    };
    // same bay width and storeys as the facade shader
    const bay = f32(3.0 + fract32(f32(f32(seed) * f32(13.7))) * 1.3);
    const upper = levels > 1 ? Math.floor((b.height - PARAPET - 1.2 - groundFloor) / floorH + 1e-3) : 0; // storeys the shader opens
    const apartments = kindCode === 0 && b.minHeight <= 0 && levels >= 2;

    // Walls
    for (const ring of rings) {
      let u = 0;
      for (let i = 0; i < ring.length; i++) {
        const [x0, z0] = ring[i];
        const [x1, z1] = ring[(i + 1) % ring.length];
        const dx = x1 - x0, dz = z1 - z0;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nx = -dz / len, nz = dx / len; // outward for CCW outer / CW holes (see ARCHITECTURE.md)
        const vb = bottom - base, vt = top - base;
        const hit = walls.raycast(x0 + dx / 2 + nx * 0.2, z0 + dz / 2 + nz * 0.2, nx, nz, CANYON_RANGE, bi);
        cw = hit ? hit.dist : OPEN;
        ch = hit ? hit.top - base : 0;
        balM = 0; balR = 0; balBase = 0;
        if (apartments && cw >= 2.5) {
          // whole bays on this wall; balcony columns (rail or solid parapet), then the kit pieces
          const b0 = Math.ceil((u + 0.2) / bay), b1 = Math.floor((u + len - 0.2) / bay) - 1;
          balBase = b0;
          const tx = dx / len, tz = dz / len;
          const at = (uu, vv, out) => [x0 + tx * (uu - u) + nx * out, base + vv, z0 + tz * (uu - u) + nz * out];
          const rec = (piece, uu, vv, sx, sy, r) => {
            const [px, py, pz] = at(uu, vv, 0);
            g.kit.push(piece, px, py, pz, nx, nz, sx, sy, r, ...wallLight(cw, ch - vv));
          };
          for (let bi = b0; bi <= b1; bi++) {
            const balcony = levels >= 3 && bi - b0 < BAL_BITS && hash(b.id, 1000 + bi) < 0.4;
            const rail = balcony && hash(b.id, 2000 + bi) < 0.55;
            if (balcony) balM += 2 ** (bi - b0);
            if (rail) balR += 2 ** (bi - b0);
            const uc = (bi + 0.5) * bay;
            for (let fi = 0; fi < upper; fi++) {
              const v0 = groundFloor + fi * floorH;
              const r = hash(b.id, 3000 + bi * 64 + fi);
              if (balcony) {
                if (rail) rec(P_RAIL, uc, v0 + 0.06 * floorH, 0.84 * bay, 1.0, r);
                if (r < 0.22) rec(P_BAL_AWNING, uc, v0 + 0.95 * floorH - 1.6, 0.84 * bay / 3, 1.0, r);
              } else {
                if (r < 0.14) rec(P_AC, (bi + 0.88) * bay, v0 + 0.06 * floorH, 1, 1, r);
                if (hash(b.id, 4000 + bi * 64 + fi) < (fi === 0 ? 0.5 : 0.1)) rec(P_GRILLE, uc, v0 + 0.3 * floorH, (0.52 * bay) / 1.44, (0.52 * floorH) / 1.35, r);
              }
            }
            // shop awning over the shader's shops (shutter or glazing below a sign)
            if (levels >= 3 && hash12(bi, f32(f32(seed) * 91)) < 0.7 && hash(b.id, 5000 + bi) < 0.35) rec(P_AWNING, uc, 0.74 * groundFloor - 0.2, 0.9 * bay, 1.0, hash(b.id, 5100 + bi));
          }
        }
        push(x0, bottom, z0, nx, 0, nz, u, vb);
        push(x1, bottom, z1, nx, 0, nz, u + len, vb);
        push(x1, top, z1, nx, 0, nz, u + len, vt);
        push(x0, bottom, z0, nx, 0, nz, u, vb);
        push(x1, top, z1, nx, 0, nz, u + len, vt);
        push(x0, top, z0, nx, 0, nz, u, vt);
        // inner face of the parapet, seen from the roof (reversed winding and normal)
        const vr = roofY - base;
        if (hip) { if (b.minHeight <= 0) colliders.push([x0, z0, x1, z1]); u += len; continue; }
        push(x0, roofY, z0, -nx, 0, -nz, u, vr);
        push(x1, top, z1, -nx, 0, -nz, u + len, vt);
        push(x1, roofY, z1, -nx, 0, -nz, u + len, vr);
        push(x0, roofY, z0, -nx, 0, -nz, u, vr);
        push(x0, top, z0, -nx, 0, -nz, u, vt);
        push(x1, top, z1, -nx, 0, -nz, u + len, vt);
        if (b.minHeight <= 0) colliders.push([x0, z0, x1, z1]);
        u += len;
      }
    }
    cw = OPEN; ch = 0; balM = 0; balR = 0; balBase = 0;

    // Roof
    if (hip) addHipRoof(g.roof, hip, top, b.id);
    const contour = b.outer.map(([x, z]) => new THREE.Vector2(x, z));
    const holes = (b.holes || []).map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
    const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
    const all = [...b.outer, ...(b.holes || []).flat()];
    for (const t of hip ? [] : tris) {
      const [a, c, d] = t.map((i) => all[i]);
      // ensure the triangle faces up: cross of (c-a) x (d-a) in xz must be negative for +y with this axis order
      const cross = (c[0] - a[0]) * (d[1] - a[1]) - (c[1] - a[1]) * (d[0] - a[0]);
      const tri = cross < 0 ? [a, c, d] : [a, d, c];
      for (const [x, z] of tri) push(x, roofY, z, 0, 1, 0, x, z);
    }

    // Rooftop props for residential-looking buildings: water tanks, solar heaters, stair room.
    if (levels >= 3 && b.kind !== 'mosque' && !hip) {
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (const [x, z] of b.outer) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
      const area = (x1 - x0) * (z1 - z0);
      const count = Math.min(10, 1 + Math.floor(area / 70 * (0.5 + seed)));
      let placed = 0;
      for (let tries = 0; tries < count * 6 && placed < count; tries++) {
        const px = x0 + 1.5 + hash(b.id, 100 + tries) * Math.max(0, x1 - x0 - 3);
        const pz = z0 + 1.5 + hash(b.id, 200 + tries) * Math.max(0, z1 - z0 - 3);
        if (!pointInPolygon(px, pz, b.outer)) continue;
        const r = hash(b.id, 300 + tries);
        const kind = placed === 0 && area > 120 ? 'stair' : r < 0.62 ? 'tank' : 'solar';
        g.props.push({ x: px, y: roofY, z: pz, kind, seed: r, rot: hash(b.id, 400 + tries) * Math.PI * 2 });
        placed++;
      }
    }
  }

  const F = (a) => new Float32Array(a);
  for (const g of cells.values()) {
    Object.assign(g, { pos: F(g.pos), nrm: F(g.nrm), uv: F(g.uv), info: F(g.info), kind: F(g.kind), canyon: F(g.canyon), bal: F(g.bal), kit: F(g.kit) });
    Object.assign(g.roof, { pos: F(g.roof.pos), uv: F(g.roof.uv), col: F(g.roof.col) });
  }
  return { cells, colliders, walls, bases };
}

/** Meshes from buildingData's arrays, merged per 250 m cell and registered with the LOD, one cell per step
 *  so the caller (world.js) can spread the work and the GPU uploads over frames. */
export function* buildingMeshSteps({ cells }, lod, out) {
  const { material, group } = out;
  group.name = 'buildings';
  const kit = propKit();
  // Cells grouped into blocks. Each block's cells share one set of GPU buffers: the block mesh draws all of
  // it (one draw call, far away), each cell mesh draws its own range of it (near, see SPLIT in lod.js).
  const blocks = new Map();
  for (const [key, g] of cells) {
    const b = blockKey(key);
    if (!blocks.has(b)) blocks.set(b, []);
    blocks.get(b).push([key, g]);
  }
  for (const [bKey, list] of blocks) {
    let n = 0;
    const walls = shared(list.map(([, g]) => g), { position: ['pos', 3], normal: ['nrm', 3], uv: ['uv', 2], bInfo: ['info', 4], bKind: ['kind', 1], canyon: ['canyon', 2], bal: ['bal', 3] });
    if (walls) {
      n += walls.count;
      const whole = new THREE.Mesh(walls.geometry(0, walls.count), material);
      whole.receiveShadow = true;
      group.add(whole);
      lod.add(whole, bKey, RANGES.buildings, false, 'block');
      for (const [i, [key]] of list.entries()) {
        const [start, count] = walls.ranges[i];
        if (!count) continue;
        const mesh = new THREE.Mesh(walls.geometry(start, count), material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);
        lod.add(mesh, key, RANGES.buildings, true, 'cell');
      }
    }

    const roofs = shared(list.map(([, g]) => g.roof), { position: ['pos', 3], uv: ['uv', 2], color: ['col', 3] });
    if (roofs) {
      const all = roofs.geometry(0, roofs.count);
      all.computeVertexNormals(); // non-indexed: flat normals, written into a new attribute the cells share
      roofs.attributes.normal = all.attributes.normal;
      const mat = tileRoofMaterial();
      const whole = new THREE.Mesh(all, mat);
      whole.name = 'tile-roofs';
      whole.receiveShadow = true;
      group.add(whole);
      lod.add(whole, bKey, RANGES.buildings, false, 'block');
      for (const [i, [key]] of list.entries()) {
        const [start, count] = roofs.ranges[i];
        if (!count) continue;
        const rm = new THREE.Mesh(roofs.geometry(start, count), mat);
        rm.name = 'tile-roofs';
        rm.castShadow = true; rm.receiveShadow = true;
        group.add(rm);
        lod.add(rm, key, RANGES.buildings, true, 'cell');
      }
    }

    for (const [key, g] of list) {
      const props = createRoofProps(g.props, kit);
      group.add(props.near, props.far);
      lod.add(props.near, key, RANGES.roofProps, true);
      lod.add(props.far, key, RANGES.buildings, true, 'cell');
    }
    const stairs = list.flatMap(([, g]) => g.props.filter((t) => t.kind === 'stair'));
    if (stairs.length) {
      const far = createRoofProps(stairs, kit).far;
      far.traverse((o) => { o.castShadow = false; });
      group.add(far);
      lod.add(far, bKey, RANGES.buildings, false, 'block');
    }
    yield n; // vertices handed to the GPU this step
  }
}

// Concatenate the same arrays of several parts into shared BufferAttributes. Returns null when empty, else
// { count, ranges: [[start, count] per part], attributes, geometry(start, count) }: geometry() makes a
// BufferGeometry over the shared attributes (three uploads each attribute once) drawing only that range.
function shared(parts, spec) {
  const counts = parts.map((g) => g[spec.position[0]].length / 3);
  const count = counts.reduce((a, b) => a + b, 0);
  if (!count) return null;
  const attributes = {};
  for (const [name, [field, size]] of Object.entries(spec)) {
    const arr = new Float32Array(count * size);
    let o = 0;
    for (const g of parts) { arr.set(g[field], o); o += g[field].length; }
    attributes[name] = new THREE.BufferAttribute(arr, size);
  }
  const ranges = [];
  let s = 0;
  for (const c of counts) { ranges.push([s, c]); s += c; }
  const pos = attributes.position.array;
  return {
    count, ranges, attributes,
    geometry(start, n) {
      const geo = new THREE.BufferGeometry();
      for (const [name, a] of Object.entries(attributes)) geo.setAttribute(name, a);
      geo.setDrawRange(start, n);
      // bounds of this range only (computeBoundingSphere would use the whole shared buffer)
      const box = new THREE.Box3();
      const v = new THREE.Vector3();
      for (let i = start; i < start + n; i++) box.expandByPoint(v.fromArray(pos, i * 3));
      geo.boundingBox = box;
      geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      return geo;
    },
  };
}

// ---------- pitched tile roofs (village and town houses, see pipeline/settlement.mjs) ----------

const ROOF_PITCH = Math.tan((24 * Math.PI) / 180);
const EAVE = 0.45; // overhang past the walls

// Smallest rectangle around the footprint (tried along each edge). A hip roof is built on it, so it is
// only used when the footprint nearly fills it and the house is narrow enough for a timber roof.
function hipFrame(ring) {
  let area = 0;
  for (let i = 0; i < ring.length; i++) { const [x0, z0] = ring[i], [x1, z1] = ring[(i + 1) % ring.length]; area += x0 * z1 - x1 * z0; }
  area = Math.abs(area / 2);
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i], [x1, z1] = ring[(i + 1) % ring.length];
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 0.5) continue;
    const ax = (x1 - x0) / len, az = (z1 - z0) / len;
    let a0 = Infinity, a1 = -Infinity, p0 = Infinity, p1 = -Infinity;
    for (const [x, z] of ring) {
      const a = x * ax + z * az, p = -x * az + z * ax;
      a0 = Math.min(a0, a); a1 = Math.max(a1, a); p0 = Math.min(p0, p); p1 = Math.max(p1, p);
    }
    const r = (a1 - a0) * (p1 - p0);
    if (!best || r < best.r) best = { r, ax, az, a0, a1, p0, p1 };
  }
  if (!best || area / best.r < 0.78) return null;
  let { ax, az, a0, a1, p0, p1 } = best;
  if (p1 - p0 > a1 - a0) { [ax, az] = [-az, ax]; [a0, a1, p0, p1] = [p0, p1, -a1, -a0]; } // long side along the axis
  const w = a1 - a0, d = p1 - p0;
  if (d > 16 || d < 3) return null;
  const ca = (a0 + a1) / 2, cp = (p0 + p1) / 2;
  return { cx: ca * ax - cp * az, cz: ca * az + cp * ax, ax, az, w, d };
}

function addHipRoof(out, f, eaveY, id) {
  const W = f.w / 2 + EAVE, D = f.d / 2 + EAVE, R = Math.max(0, W - D), rise = D * ROOF_PITCH;
  const slope = Math.sqrt(1 + ROOF_PITCH * ROOF_PITCH);
  const at = (a, p, y) => [f.cx + a * f.ax - p * f.az, y, f.cz + a * f.az + p * f.ax];
  // colour: fresh terracotta to sun-bleached and lichen-darkened old tiles
  const h1 = hash(String(id), 21), h2 = hash(String(id), 22);
  const c = new THREE.Color().setRGB(0.62 + 0.1 * h1, 0.27 + 0.1 * h1, 0.17 + 0.06 * h1, THREE.SRGBColorSpace)
    .lerp(new THREE.Color().setRGB(0.46, 0.36, 0.31, THREE.SRGBColorSpace), h2 * h2 * 0.7);
  const tri = (pts) => {
    // keep the face pointing up
    const [p, q, r] = pts.map((v) => v.pos);
    const ny = (q[2] - p[2]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[2] - p[2]);
    if (ny < 0) pts = [pts[0], pts[2], pts[1]];
    for (const v of pts) { out.pos.push(...v.pos); out.uv.push(v.u / 2.4, v.v / 2.4); out.col.push(c.r, c.g, c.b); }
  };
  // u runs along the eave, v up the slope (metres), so tile rows follow the eave
  const side = (s) => { // s = +1 / -1: the two long slopes
    const v = (p) => (D - Math.abs(p)) * slope;
    const A = { pos: at(-W, s * D, eaveY), u: -W, v: 0 }, B = { pos: at(W, s * D, eaveY), u: W, v: 0 };
    const C = { pos: at(R, 0, eaveY + rise), u: R, v: v(0) }, E = { pos: at(-R, 0, eaveY + rise), u: -R, v: v(0) };
    tri([A, B, C]); if (R > 0) tri([A, C, E]);
  };
  const end = (s) => { // the two hipped ends
    const v = (a) => (W - Math.abs(a)) * slope;
    tri([{ pos: at(s * W, -D, eaveY), u: -D, v: 0 }, { pos: at(s * W, D, eaveY), u: D, v: 0 }, { pos: at(s * R, 0, eaveY + rise), u: 0, v: v(R) }]);
  };
  side(1); side(-1); end(1); end(-1);
}

// Clay tiles: rows of half-round tiles, as a grey pattern tinted by each roof's vertex colour.
let tileRoofMat = null;
function tileRoofMaterial() {
  if (tileRoofMat) return tileRoofMat;
  const S = 256, cols = 8, rows = 6; // 2.4 m square: tiles 0.3 m wide, rows 0.4 m
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const g = cv.getContext('2d');
  const tw = S / cols, th = S / rows;
  g.fillStyle = '#5a5a5a'; g.fillRect(0, 0, S, S);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols + 1; c++) {
    const x = (c - (r % 2) * 0.5) * tw, y = S - (r + 1) * th; // canvas y down; row 0 at the eave (v = 0 is the bottom)
    const grad = g.createLinearGradient(x, 0, x + tw, 0);
    const k = 0.85 + 0.15 * Math.random();
    grad.addColorStop(0, `rgb(${120 * k},${120 * k},${120 * k})`);
    grad.addColorStop(0.45, `rgb(${235 * k},${235 * k},${235 * k})`);
    grad.addColorStop(1, `rgb(${105 * k},${105 * k},${105 * k})`);
    g.fillStyle = grad; g.fillRect(x + 1, y, tw - 2, th);
    g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(x, y + th - 5, tw, 5); // shadow under the next row's lip
  }
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  tileRoofMat = new THREE.MeshStandardMaterial({ map: t, vertexColors: true, roughness: 0.75, metalness: 0 });
  tileRoofMat.userData.shared = true;
  return tileRoofMat;
}

function pointInPolygon(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

// ---------- rooftop props (instanced) ----------

// Geometry and materials shared by every tile's props (built once).
function propKit() {
  const panel = new THREE.BoxGeometry(1.0, 0.08, 2.0).rotateX(-0.75).translate(0, 0.85, 0);
  const tankH = new THREE.CylinderGeometry(0.28, 0.28, 1.1, 8).rotateZ(Math.PI / 2).translate(0, 1.55, -0.65);
  const frame = new THREE.BoxGeometry(1.0, 0.9, 0.06).translate(0, 0.45, 0.75);
  return {
    tankGeo: new THREE.CylinderGeometry(0.6, 0.6, 1.3, 10).translate(0, 0.65, 0),
    tankMat: new THREE.MeshStandardMaterial({ roughness: 0.55 }),
    solarGeo: mergeSimple([panel, tankH, frame]),
    solarMat: new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.3 }),
    stairGeo: new THREE.BoxGeometry(3, 2.6, 3.2).translate(0, 1.3, 0),
    stairMat: new THREE.MeshStandardMaterial({ roughness: 0.95 }),
  };
}

// Small props (tanks, heaters) go in `near`, only drawn close up. Stair rooms are big enough to
// matter in the skyline, so they go in `far` and follow the buildings' range.
function createRoofProps(props, kit) {
  const near = new THREE.Group();
  near.name = 'roof-props';
  const far = new THREE.Group();
  far.name = 'roof-rooms';
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();

  const make = (group, geo, mat, list, place) => {
    if (!list.length) return;
    const inst = new THREE.InstancedMesh(geo, mat, list.length);
    list.forEach((it, i) => {
      place(it, i);
      inst.setMatrixAt(i, m4);
      inst.setColorAt(i, color);
    });
    inst.computeBoundingSphere();
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);
  };

  // Plastic water tanks: black, white, blue, beige.
  const tankColors = [0x1d1f21, 0x1d1f21, 0xdedbd2, 0x2a5d9f, 0xc9b99a];
  make(near, kit.tankGeo, kit.tankMat, props.filter((t) => t.kind === 'tank'), (t) => {
    const sc = 0.8 + t.seed * 0.5;
    m4.compose(p.set(t.x, t.y, t.z), q.setFromAxisAngle(up, t.rot), s.set(sc, sc, sc));
    color.set(tankColors[Math.floor(t.seed * 7919) % tankColors.length]);
  });

  // Solar water heaters: tilted glass panel on a frame, horizontal tank on top.
  make(near, kit.solarGeo, kit.solarMat, props.filter((t) => t.kind === 'solar'), (t) => {
    // face south-ish (toward +z), with some sloppiness
    m4.compose(p.set(t.x, t.y, t.z), q.setFromAxisAngle(up, Math.PI + (t.seed - 0.5) * 0.8), s.set(1, 1, 1));
    color.setRGB(0.25 + t.seed * 0.1, 0.3 + t.seed * 0.1, 0.36, THREE.SRGBColorSpace);
  });

  // Stair head rooms: small concrete boxes on most roofs.
  make(far, kit.stairGeo, kit.stairMat, props.filter((t) => t.kind === 'stair'), (t) => {
    m4.compose(p.set(t.x, t.y, t.z), q.setFromAxisAngle(up, t.rot), s.set(0.8 + t.seed * 0.5, 1, 0.8 + t.seed * 0.4));
    const g = 0.62 + t.seed * 0.18;
    color.setRGB(g, g * 0.97, g * 0.92, THREE.SRGBColorSpace);
  });
  return { near, far };
}

function mergeSimple(geos) {
  const pos = [], nrm = [];
  for (const g0 of geos) {
    const g = g0.index ? g0.toNonIndexed() : g0;
    pos.push(...g.attributes.position.array);
    nrm.push(...g.attributes.normal.array);
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return out;
}

// ---------- facade material ----------
// uv.x = metres along the wall, uv.y = metres above the building base (walls); world xz on roofs.
// bInfo = (floorHeight, seed, groundFloorHeight, totalHeight); bKind: 0 residential, 1 low/shed, 2 mosque, 3 village/town house.

// CC0 surface textures (pipeline/fetch-textures.mjs). Shared by every facade material. Until all of them
// have loaded (or if they were never fetched) uTexReady stays 0 and the shader skips them.
let surfaceTextures = null;
function getSurfaceTextures() {
  if (surfaceTextures) return surfaceTextures;
  const ready = { value: 0 };
  const manager = new THREE.LoadingManager(() => { ready.value = 1; });
  const loader = new THREE.TextureLoader(manager);
  const base = `${import.meta.env.BASE_URL}textures/`;
  const load = (name, srgb) => {
    const t = loader.load(`${base}${name}.jpg`);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8; // walls are seen at grazing angles
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  surfaceTextures = {
    uTexReady: ready,
    uWallA: { value: load('concrete_wall_003_diffuse', true) },
    uWallAN: { value: load('concrete_wall_003_nor_gl', false) },
    uWallB: { value: load('plastered_wall_diffuse', true) },
    uWallBN: { value: load('plastered_wall_nor_gl', false) },
    uRoof: { value: load('concrete_floor_worn_001_diffuse', true) },
    uRoofN: { value: load('concrete_floor_worn_001_nor_gl', false) },
  };
  return surfaceTextures;
}

const TEXTURE_GLSL = /* glsl */ `
uniform float uTexReady;
uniform sampler2D uWallA, uWallAN, uWallB, uWallBN, uRoof, uRoofN;
// linear mean colour of each texture: dividing by it keeps the building's palette colour on average
#define WALL_A_MEAN vec3(0.634, 0.499, 0.358)
#define WALL_B_MEAN vec3(0.436, 0.392, 0.335)
#define ROOF_MEAN vec3(0.093, 0.094, 0.089)
`;

// Shop signs: 32 painted panels with real Arabic shop names (and a phone number on some), drawn once into a
// canvas atlas of 4 x 8 cells, each 512 x 112 (about the 4.5:1 of a sign band). Values stay sRGB (the
// facade shader converts its colours itself).
const SIGN_NAMES = ['صيدلية', 'ملحمة', 'سوبرماركت', 'فرن', 'حلويات', 'مكتبة', 'أدوات كهربائية', 'ألبسة',
  'خضار وفواكه', 'صالون', 'ميني ماركت', 'مطعم', 'سنترال', 'موبايلات', 'بوظة', 'معجنات',
  'قهوة', 'أحذية', 'مجوهرات', 'عطورات', 'دهانات', 'مفروشات', 'ألمنيوم', 'زجاج', 'مختبر', 'عيادة',
  'تصليح سيارات', 'دواليب', 'خياطة', 'ألعاب', 'كهربائيات', 'فلافل'];
const SIGN_COLS = 4, SIGN_ROWS = 8;
let signsTex = null;
function signTexture() {
  if (signsTex) return signsTex;
  const W = 512, Hc = 112;
  const cv = document.createElement('canvas');
  cv.width = W * SIGN_COLS; cv.height = Hc * SIGN_ROWS;
  const g = cv.getContext('2d');
  const bgs = ['#b3211b', '#ece9e0', '#1f4f94', '#1f6e39', '#efb820', '#141416', '#e3701c', '#11787f', '#6b2e83', '#f3f1ea'];
  let s = 7;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  SIGN_NAMES.forEach((name, i) => {
    const x = (i % SIGN_COLS) * W, y = Math.floor(i / SIGN_COLS) * Hc;
    const bg = bgs[Math.floor(rnd() * bgs.length)];
    const light = ['#ece9e0', '#efb820', '#f3f1ea'].includes(bg);
    g.fillStyle = bg; g.fillRect(x, y, W, Hc);
    // sun-faded towards the top, a darker grime line along the bottom
    const fade = g.createLinearGradient(0, y, 0, y + Hc);
    fade.addColorStop(0, 'rgba(255,255,255,0.10)'); fade.addColorStop(0.85, 'rgba(0,0,0,0)'); fade.addColorStop(1, 'rgba(0,0,0,0.25)');
    g.fillStyle = fade; g.fillRect(x, y, W, Hc);
    g.strokeStyle = light ? '#8a8a86' : '#d8d6cf'; g.lineWidth = 6; g.strokeRect(x + 3, y + 3, W - 6, Hc - 6);
    const ink = light ? (rnd() < 0.5 ? '#b3211b' : '#16161a') : '#f6f4ee';
    g.fillStyle = ink; g.textAlign = 'center'; g.textBaseline = 'middle'; g.direction = 'rtl';
    const phone = rnd() < 0.5;
    g.font = `bold ${phone ? 58 : 68}px "Noto Kufi Arabic", "Noto Sans Arabic", "DejaVu Sans", sans-serif`;
    g.fillText(name, x + W / 2, y + Hc * (phone ? 0.4 : 0.52), W - 40);
    if (phone) {
      g.direction = 'ltr'; g.font = 'bold 24px "DejaVu Sans", sans-serif';
      g.fillText(`0${1 + Math.floor(rnd() * 8)}/${100 + Math.floor(rnd() * 900)} ${100 + Math.floor(rnd() * 900)}`, x + W / 2, y + Hc * 0.82);
    }
  });
  signsTex = new THREE.CanvasTexture(cv);
  signsTex.colorSpace = THREE.NoColorSpace;
  signsTex.anisotropy = 4;
  return signsTex;
}

export function facadeMaterial() {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0 });
  return patchMaterial(m, {
    key: 'facade-v12',
    uniforms: {
      ...atmos,
      uSigns: { value: signTexture() },
      ...getSurfaceTextures(),
      ...satUniforms,
    },
    vertex: {
      decl: 'attribute vec4 bInfo; attribute float bKind; attribute vec2 canyon; attribute vec3 bal; varying vec4 vInfo; varying float vKind; varying vec2 vFacade; varying vec2 vCanyon; varying vec3 vBal; varying vec3 vWPos; varying vec3 vWNormal;',
      replace: {
        '#include <begin_vertex>': `#include <begin_vertex>
          vInfo = bInfo; vKind = bKind; vFacade = uv; vCanyon = canyon; vBal = bal;
          vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vWNormal = normalize(mat3(modelMatrix) * normal);`,
      },
    },
    fragment: {
      decl: 'varying vec4 vInfo; varying float vKind; varying vec2 vFacade; varying vec2 vCanyon; varying vec3 vBal; varying vec3 vWPos; varying vec3 vWNormal; uniform sampler2D uSigns;\nvec3 gEmis = vec3(0.0); // light given off (lit rooms, shops, signs, street light), added after the lighting\n' + LIGHT_GLSL + NOISE_GLSL + ATMOS_GLSL + KIT_GLSL + FACADE_GLSL + TEXTURE_GLSL + SAT_GLSL + /* glsl */ `
        float box(vec2 p, vec2 a, vec2 b) { return step(a.x, p.x) * step(p.x, b.x) * step(a.y, p.y) * step(p.y, b.y); }
        float bit(float mask, float i) { return (i < 0.0 || i > 23.5) ? 0.0 : mod(floor(mask / exp2(i) + 1e-3), 2.0); }
        // Ray into a box behind a wall opening, in facade metres. p: point on the opening's plane; d: view
        // direction (x along the wall, y up, z into the wall, z > 0); r: opening (u0, v0, u1, v1), whose edges
        // continue as the box's sides; depth: box depth. Returns (face, hit u, hit v, depth of the hit);
        // face 0 back, 1 side, 2 floor, 3 ceiling.
        vec4 boxHit(vec2 p, vec3 d, vec4 r, float depth) {
          vec2 sl = d.xy / max(d.z, 0.04);
          float t = depth, f = 0.0;
          float tx = sl.x > 1e-4 ? (r.z - p.x) / sl.x : sl.x < -1e-4 ? (r.x - p.x) / sl.x : 1e9;
          if (tx < t) { t = tx; f = 1.0; }
          float ty = sl.y < -1e-4 ? (r.y - p.y) / sl.y : sl.y > 1e-4 ? (r.w - p.y) / sl.y : 1e9;
          if (ty < t) { t = ty; f = sl.y < 0.0 ? 2.0 : 3.0; }
          return vec4(f, p + sl * t, t);
        }
        // A room seen through glass: back wall, side walls, floor, ceiling; mostly dim, a few lit.
        vec3 roomColor(vec4 h, vec4 r, float rnd, float depth) {
          vec3 wc = mix(vec3(0.80, 0.76, 0.68), vec3(0.66, 0.70, 0.66), fract(rnd * 7.0));
          vec3 c = h.x < 0.5 ? wc : h.x < 1.5 ? wc * 0.78 : h.x < 2.5 ? mix(vec3(0.45, 0.38, 0.30), vec3(0.58, 0.56, 0.52), fract(rnd * 3.0)) : wc * 1.08;
          // furniture: a low dark block against the back wall, a picture or cupboard above
          if (h.x < 0.5) {
            float fx = (h.y - r.x) / (r.z - r.x), fy = h.z - r.y;
            if (fy < 0.85 && abs(fx - fract(rnd * 5.0)) < 0.28) c = mix(vec3(0.25, 0.18, 0.13), vec3(0.42, 0.36, 0.30), fract(rnd * 11.0));
            else if (fy > 1.3 && fy < 2.0 && abs(fx - 0.5) < 0.15 && fract(rnd * 17.0) < 0.5) c = vec3(0.35, 0.30, 0.25);
          }
          // lights on: a few rooms by day, many in the evening (uLights by hour, src/atmosphere.js)
          float lit = step(1.0 - mix(0.1, uLights, uNight), fract(rnd * 13.0));
          vec3 tint = nightLight(fract(rnd * 29.0)); // warm bulbs, white LEDs, fluorescent, television
          vec3 room = c * (1.0 - 0.4 * clamp(h.w / depth, 0.0, 1.0));
          // a third of the lit windows are seen through curtains: dimmer, coloured by the cloth
          float curtain = step(0.66, fract(rnd * 41.0));
          vec3 cloth = mix(vec3(0.9, 0.75, 0.55), vec3(0.75, 0.45, 0.35), fract(rnd * 61.0));
          vec3 seen = mix(room, cloth * 0.45, curtain);
          gEmis += srgb(seen * tint) * lit * uNight * 1.2;
          return room * mix(0.14, 0.55, lit * (1.0 - uNight)) * mix(vec3(1.0), tint, lit);
        }
        // Window glass: the room behind, and in front the sky or the street, or the building across the street.
        vec3 glassLook(vec3 d, vec3 inside, float v, float u) {
          float c = clamp(d.z, 0.0, 1.0);
          float fres = 0.08 + 0.92 * pow(1.0 - c, 5.0);
          vec3 refl = d.y > 0.0 ? mix(uSkyHor, uSkyZen, clamp(d.y * 1.6, 0.0, 1.0)) : vec3(0.26, 0.25, 0.23) * uDay + vec3(0.06, 0.04, 0.02) * uNight;
          float reach = v + d.y / max(c, 0.04) * vCanyon.x; // height where the mirrored ray meets the facing facade
          if (vCanyon.x < 100.0 && reach < vCanyon.y && reach > -1.0) refl = vec3(0.52, 0.48, 0.42) * (0.7 + 0.4 * vnoise(vec2(u * 0.5 + reach * 0.3, reach))) * max(uDay, 0.05);
          return mix(inside, refl, max(fres, 0.14));
        }
      `,
      replace: {
        // The shader invents bays, balconies and shops from hashes, and estimates sky occlusion
        // from the one-ray canyon value.
        '#include <color_fragment>': /* glsl */ `
          #include <color_fragment>
          float rough = 0.9;
          float metal = 0.0;
          float glass = 0.0; // 1 on window glass: its reflections get dimmed and tinted (see aomap below)
          float skyBlock = 0.0; // 0 = open sky, 1 = fully enclosed
          float floorH = vInfo.x, seed = vInfo.y, gf = vInfo.z, H = vInfo.w;
          // Pixel footprint on the wall (metres): fine lines fade out first, then windows and balconies are
          // replaced by their box-filtered average (facadeFar), so distant facades don't break into noise.
          float fp = length(fwidth(vFacade));
          float fine = 1.0 - smoothstep(0.03, 0.1, fp);  // frames, slab lines, bars, block joints
          float ribF = 1.0 - smoothstep(0.01, 0.04, fp); // shutter ribs (4.5 cm)
          float farW = smoothstep(0.15, 0.4, fp);        // windows under ~4-10 pixels
          vec3 col;
          vec3 wall = wallBase(seed);
          if (vWNormal.y > 0.5) {
            vec2 rp = vFacade;
            col = vec3(0.60, 0.59, 0.56) * (0.8 + 0.3 * fbm(rp * 0.4 + seed * 50.0));
            col *= mix(1.0, 0.9 + 0.1 * vnoise(rp * 6.0), fine);
            col = mix(col, vec3(0.22, 0.22, 0.23), smoothstep(0.62, 0.7, fbm(rp * 0.15 + seed * 9.0)) * 0.8); // tar
            rough = 0.95;
          } else {
            float u = vFacade.x, v = vFacade.y;
            float dh = vCanyon.y - v;
            skyBlock = dh > 0.0 ? 0.85 * dh / length(vec2(dh, vCanyon.x)) : 0.0;
            skyBlock = max(skyBlock, 0.35 * (1.0 - smoothstep(0.0, 2.5, v))); // ground contact
            // facade frame and the view ray in it (x along the wall = +u, y up, z into the wall)
            vec3 Nw = normalize(vec3(vWNormal.x, 0.0, vWNormal.z));
            vec3 Tw = vec3(Nw.z, 0.0, -Nw.x);
            vec3 Vw = normalize(vWPos - cameraPosition);
            vec3 dv = vec3(dot(Vw, Tw), Vw.y, -dot(Vw, Nw));
            float camDist = length(vWPos - cameraPosition);

            // weathering: broad colour drift, per-building brightness, streaks from the parapet, grime at the foot,
            // repainted patches
            float streak = fbm(vec2(u * 0.9 + seed * 31.0, v * 0.06));
            wall *= 0.93 + 0.12 * fbm(vec2(u, v) * 0.18 + seed * 13.0);
            wall *= 1.0 - 0.2 * smoothstep(0.5, 0.8, streak);
            wall *= 1.0 - 0.16 * smoothstep(H - 5.0, H - 1.2, v) * smoothstep(0.35, 0.7, vnoise(vec2(u * 2.3 + seed * 7.0, v * 0.15)));
            wall *= mix(0.8, 1.0, smoothstep(0.0, 1.4, v));
            float patchH = hash12(vec2(floor(u / 4.3) + seed * 17.0, floor(v / 3.1)));
            if (patchH < 0.08) wall = mix(wall, wallPalette(fract(seed * 3.7 + 0.37)), 0.45);
            // unfinished top storey: bare concrete block (common on roofs extended later)
            float nUp = floor((H - 1.2 - gf) / floorH);
            if (vKind < 0.5 && fract(seed * 5.71) < 0.22 && nUp >= 2.0 && v > gf + (nUp - 1.0) * floorH && v < H - 1.2) {
              vec2 bp = vec2(u / 0.4 + 0.5 * step(1.0, mod(floor(v / 0.2), 2.0)), v / 0.2);
              vec2 bf = fract(bp);
              wall = vec3(0.52, 0.51, 0.48) * mix(0.98, 0.88 + 0.2 * hash12(floor(bp) + seed), fine);
              if (bf.x < 0.04 || bf.y < 0.08) wall *= 1.0 - 0.2 * fine;
            }
            col = wall;

            bool party = vCanyon.x < 1.5; // touching the neighbour: a blank party wall, no openings
            if (vKind < 0.5 && v > 0.0 && v < H - 1.2 && !party) {
              float bay = 3.0 + fract(seed * 13.7) * 1.3;
              float bx = u / bay, fx = fract(bx), bi = floor(bx + 0.001);
              vec3 e0 = gEmis, eFar = vec3(0.0), cFar = col;
              if (farW > 0.0) cFar = facadeFar(wall, u, v, seed, floorH, gf, fp, dv.z, v < gf ? -1.0 : bit(vBal.x, bi - vBal.z), eFar);
              if (farW < 0.999) {
              if (v < gf) {
                // ground floor: shops with roller shutters or glazing, sign band above
                float shop = hash12(vec2(bi, seed * 91.0));
                float fy = v / gf;
                if (shop < 0.7 && box(vec2(fx, fy), vec2(0.05, 0.0), vec2(0.95, 0.74)) > 0.5) {
                  if (shop < 0.35) {
                    float rib = 0.5 + 0.5 * sin(v * 60.0);
                    col = vec3(0.55, 0.56, 0.57) * (0.8 + 0.2 * mix(0.5, rib, ribF)) * (0.85 + 0.3 * vnoise(vec2(u * 3.0, v)));
                    col *= 1.0 - 0.25 * smoothstep(0.6, 0.9, vnoise(vec2(u * 1.3, v * 0.8) + seed * 5.0)); // grime, rust
                    rough = 0.5; metal = 0.6;
                  } else {
                    // shop window: a lit, deep shop behind glass
                    vec4 sr = vec4(0.05 * bay, 0.0, 0.95 * bay, 0.74 * gf);
                    vec2 lp = vec2(fx * bay, v);
                    vec4 h = boxHit(lp, dv, sr, 6.0);
                    vec3 inside = roomColor(h, sr, hash12(vec2(bi, seed * 33.0)), 6.0) * 2.2;
                    if (hash12(vec2(bi, seed * 57.0)) < 0.7) gEmis += srgb(vec3(1.0, 0.9, 0.75) * (0.35 + 0.3 * float(h.x < 0.5))) * uNight * 1.5; // open in the evening
                    col = glassLook(dv, inside, v, u);
                    if (abs(lp.x - (sr.x + sr.z) * 0.5) < 0.03 || lp.y > sr.w - 0.06) col = frameColor(seed) * 0.8;
                    rough = 0.25; glass = 1.0;
                  }
                } else if (shop < 0.7 && fy > 0.78 && fy < 0.96) {
                  // shop sign from the atlas (signTexture): real names
                  float hs = hash12(vec2(bi, seed));
                  float si = floor(hs * 31.99);
                  vec2 suv = vec2((mod(si, 4.0) + clamp((fx - 0.05) / 0.9, 0.0, 1.0)) / 4.0, 1.0 - (floor(si / 4.0) + 1.0) / 8.0 + clamp((fy - 0.78) / 0.18, 0.0, 1.0) / 8.0);
                  if (fx > 0.05 && fx < 0.95) {
                    col = texture2D(uSigns, suv).rgb; rough = 0.55;
                    if (hash12(vec2(bi, seed * 3.0)) < 0.6) gEmis += srgb(col) * uNight * 1.2; // backlit sign
                  }
                }
              } else {
                float fv = (v - gf) / floorH;
                float fi = floor(fv), fy = fract(fv);
                float r = hash12(vec2(bi * 1.7 + seed * 40.0, fi));
                float bb = bi - vBal.z;
                bool balcony = bit(vBal.x, bb) > 0.5, rail = bit(vBal.y, bb) > 0.5;
                vec2 lp = vec2(fx * bay, fy * floorH); // metres in this bay and storey
                if (fy < 0.06) col *= 1.0 - 0.2 * fine; // slab edge line
                if (balcony) {
                  // recessed balcony (loggia), 1.4 m deep, its parapet solid or a steel railing (the railing is a
                  // kit piece up close, painted here beyond ~110 m)
                  vec4 lr = vec4(0.08 * bay, 0.06 * floorH, 0.92 * bay, 0.95 * floorH);
                  float parTop = lr.y + 1.05;
                  if (box(lp, lr.xy, lr.zw) > 0.5) {
                    if (!rail && lp.y < parTop) {
                      col = wall * 0.97; if (lp.y > parTop - 0.08) col *= 0.8;
                    } else {
                      vec4 h = boxHit(lp, dv, lr, 1.4);
                      float shade = 0.5 + 0.2 * skyBlock * 0.0;
                      if (h.x < 0.5) {
                        vec4 dr = vec4(lr.x + 0.14 * bay, lr.y, lr.z - 0.14 * bay, lr.w - 0.3);
                        if (box(h.yz, dr.xy, dr.zw) > 0.5) {
                          vec4 rm = boxHit(h.yz, dv, vec4(lr.x - 0.5, lr.y, lr.z + 0.5, lr.w), 4.0);
                          vec3 inside = roomColor(rm, dr, r, 4.0);
                          if (r > 0.5 && r < 0.8 && abs(rm.y - (dr.x + dr.z) * 0.5) > (dr.z - dr.x) * 0.22) inside = mix(vec3(0.62, 0.56, 0.46), vec3(0.8, 0.78, 0.72), fract(r * 9.0)) * 0.5; // curtains
                          col = glassLook(dv, inside, v, u) * 0.75;
                          if (min(min(h.y - dr.x, dr.z - h.y), dr.w - h.z) < 0.05 * fine || abs(h.y - (dr.x + dr.z) * 0.5) < 0.025 * fine) col = frameColor(seed) * 0.6;
                          rough = 0.3; glass = 1.0;
                        } else col = wall * 0.5;
                      } else if (h.x < 1.5) col = wall * 0.42;
                      else if (h.x < 2.5) col = mix(vec3(0.45, 0.43, 0.40), vec3(0.55, 0.50, 0.44), step(0.5, fract(r * 3.0))) * 0.6; // tiled floor
                      else col = wall * 0.34;
                      if (glass < 0.5) rough = 0.84;
                      // laundry or plants now and then, on the far side
                      if (h.x < 0.5 && r < 0.12 && h.z < lr.y + 1.6 && h.z > lr.y + 1.0) col = mix(col, vec3(0.7, 0.62, 0.55) * (0.6 + 0.6 * hash12(floor(h.yz * 3.0))), 0.8);
                      if (rail && lp.y < parTop) {
                        float bar = max(step(0.82, fract(lp.x * 7.0)), max(step(parTop - 0.06, lp.y), step(lp.y, lr.y + 0.1)));
                        col = mix(col, railColor(seed) * 0.8, mix(0.35, bar, fine) * 0.55 * smoothstep(95.0, 115.0, camDist));
                      }
                    }
                  }
                } else {
                  vec4 wr = vec4(0.24 * bay, 0.3 * floorH, 0.76 * bay, 0.82 * floorH);
                  if (box(lp, wr.xy, wr.zw) > 0.5) {
                    vec4 h = boxHit(lp, dv, wr, 0.16); // reveal; the glass sits 16 cm in
                    if (h.x > 0.5) {
                      col = wall * (h.x > 2.5 ? 0.55 : h.x > 1.5 ? 0.9 : 0.68); // soffit, sill, sides
                      rough = 0.84;
                    } else {
                      vec2 g = h.yz;
                      float edge = min(min(g.x - wr.x, wr.z - g.x), min(g.y - wr.y, wr.w - g.y));
                      float mull = abs(g.x - (wr.x + wr.z) * 0.5);
                      float shut = r < 0.2 ? wr.y : r < 0.34 ? wr.w - (wr.w - wr.y) * (0.3 + 0.4 * fract(r * 17.0)) : 1e3;
                      if (g.y > shut) {
                        col = shutterColor(seed) * mix(0.91, shutterRibs(g.y * 2.0), ribF) * 0.9; rough = 0.55; metal = 0.25; // roller shutter, down or half
                      } else if (edge < 0.05 * fine || mull < 0.025 * fine) {
                        col = frameColor(seed); rough = 0.4; metal = 0.3;
                      } else {
                        vec4 rm = boxHit(g, dv, vec4(0.0, 0.0, bay, floorH * 0.97), 3.5);
                        vec3 inside = roomColor(rm, vec4(0.0, 0.0, bay, floorH), r, 3.5);
                        float cw_ = (wr.z - wr.x) * (0.15 + 0.25 * fract(r * 5.0));
                        if (r > 0.45 && r < 0.78 && (g.x - wr.x < cw_ || wr.z - g.x < cw_ || r > 0.7))
                          inside = mix(vec3(0.62, 0.56, 0.46), vec3(0.82, 0.8, 0.74), fract(r * 9.0)) * 0.55; // curtains
                        col = glassLook(dv, inside, v, u);
                        rough = 0.3; glass = 1.0;
                      }
                    }
                  } else if (fy < 0.3 && fx > 0.2 && fx < 0.8) {
                    // dirt washed down from the sill
                    if (fy > 0.26) col *= 1.0 - 0.18 * fine;
                    else col *= 1.0 - 0.22 * fine * smoothstep(0.0, 0.26, fy) * smoothstep(0.35, 0.75, vnoise(vec2(u * 5.0, v * 0.6)));
                  }
                }
              }
              }
              if (farW > 0.0) {
                col = mix(col, cFar, farW);
                gEmis = e0 + mix(gEmis - e0, eFar, farW);
                rough = mix(rough, 0.88, farW); metal *= 1.0 - farW; glass *= 1.0 - farW;
              }
            }
            if (vKind > 1.5 && vKind < 2.5) {
              // mosque: arched-window rhythm, light stone
              col = vec3(0.86, 0.82, 0.72) * (0.9 + 0.1 * fbm(vec2(u, v) * 0.5));
              float fx = fract(u / 3.5);
              float arch = box(vec2(fx, v), vec2(0.3, 1.2), vec2(0.7, H * 0.6)) + step(length(vec2((fx - 0.5) * 3.5, v - H * 0.6)), 0.7);
              if (arch > 0.5 && v < H * 0.6 + 0.7) { col = vec3(0.1, 0.12, 0.12); rough = 0.2; }
            }
            if (vKind > 2.5) {
              // village / town house (pipeline/settlement.mjs): dressed sandstone or painted plaster,
              // tall windows (arched in stone) with wooden shutters, a door here and there
              bool stone = fract(seed * 3.71) < 0.62;
              if (stone) {
                float ch = 0.34 + fract(seed * 5.3) * 0.06;
                float row = floor(v / ch), fy = fract(v / ch);
                float bl = 0.55 + 0.3 * hash12(vec2(row, seed * 17.0));
                float ux = u / bl + hash12(vec2(row, seed * 3.0));
                float bi = floor(ux), fx = fract(ux);
                float tone = hash12(vec2(bi, row + seed * 31.0));
                vec3 sand = mix(vec3(0.78, 0.68, 0.52), vec3(0.88, 0.80, 0.66), tone);
                sand = mix(sand, vec3(0.66, 0.58, 0.47), step(0.86, hash12(vec2(bi * 1.3, row))));
                sand *= 0.88 + 0.16 * fbm(vec2(u, v) * 2.5 + seed * 9.0);
                float mortar = max(step(fy, 0.07), step(fx * bl, 0.025));
                col = mix(sand, vec3(0.72, 0.70, 0.64), mortar * 0.85);
                col *= mix(0.84, 1.0, smoothstep(0.0, 1.2, v));
                rough = 0.84; // below 0.85: keeps the plaster photo texture off the stone
              }
              float bay = 3.1 + fract(seed * 13.7) * 0.8;
              float bi = floor(u / bay + 0.001);
              float wx = (fract(u / bay) - 0.5) * bay;            // metres from the bay centre
              float fi = floor(max(v, 0.0) / 3.0), wy = v - fi * 3.0; // metres above this storey's floor
              float r = hash12(vec2(bi * 1.7 + seed * 40.0, fi));
              bool door = fi < 0.5 && hash12(vec2(bi, seed * 7.0)) < 0.2;
              float top = door ? 2.25 : 2.15, bot = door ? 0.0 : 0.9, hw = door ? 0.55 : 0.6;
              bool inside = v < H - 0.7 && r > 0.12 && abs(wx) < hw && wy > bot && (wy < top || (stone && length(vec2(wx, wy - top)) < hw));
              bool surround = v < H - 0.7 && r > 0.12 && abs(wx) < hw + 0.14 && wy > bot - 0.12 && (wy < top + 0.14 || (stone && length(vec2(wx, wy - top)) < hw + 0.14));
              vec3 shut = r < 0.45 ? vec3(0.20, 0.36, 0.30) : r < 0.7 ? vec3(0.22, 0.37, 0.47) : vec3(0.38, 0.25, 0.16);
              float louvre = 0.8 + 0.2 * step(0.5, fract(wy * 12.0));
              if (inside) {
                if (door) { col = vec3(0.30, 0.20, 0.13) * (0.85 + 0.15 * step(0.5, fract(wx * 4.0))); rough = 0.7; }
                else if (fract(r * 7.0) < 0.4) { col = shut * louvre; rough = 0.7; } // shutters closed
                else { col = vec3(0.07, 0.075, 0.08) + 0.04 * r; rough = 0.22; glass = 1.0; }
              } else if (surround) {
                col = stone ? vec3(0.90, 0.85, 0.74) : col * 1.08; rough = 0.8; // dressed-stone or plaster frame
              } else if (!door && r > 0.12 && fract(r * 7.0) >= 0.4 && fract(r * 3.0) < 0.6 && abs(wx) > hw + 0.15 && abs(wx) < 2.0 * hw + 0.15 && wy > bot && wy < top && v < H - 0.7) {
                col = shut * louvre; rough = 0.7; // shutters folded back against the wall
              }
            }
            if (v > H - 0.15) col *= 0.82; // parapet cap
          }
          diffuseColor.rgb = srgb(col);

          // Photo texture detail: roofs, and plaster wherever the pattern above left plain wall (rough 0.9).
          float texKind = 0.0; // 1 wall A, 2 wall B, 3 roof
          vec2 texUv = vec2(0.0);
          if (uTexReady > 0.5) {
            if (vWNormal.y > 0.5) {
              texKind = 3.0;
              texUv = vFacade / 3.0;
              diffuseColor.rgb *= mix(vec3(1.0), texture2D(uRoof, texUv).rgb / ROOF_MEAN, 0.9);
              // Real roof from the satellite photo (src/satellite.js), concrete grain kept for close views
              vec4 sat = satColor(vWPos.xz, length(vWPos.xz - cameraPosition.xz));
              diffuseColor.rgb = mix(diffuseColor.rgb, satAlbedo(sat.rgb) * mix(vec3(1.0), texture2D(uRoof, texUv).rgb / ROOF_MEAN, 0.3), sat.a * 0.9);
            } else if (rough > 0.85) {
              bool a = fract(seed * 7.31) < 0.55;
              texKind = a ? 1.0 : 2.0;
              texUv = vFacade / (a ? 3.0 : 2.0) + vec2(seed * 17.0, seed * 5.0);
              vec3 t = a ? texture2D(uWallA, texUv).rgb / WALL_A_MEAN : texture2D(uWallB, texUv).rgb / WALL_B_MEAN;
              // Wall A's big stains repeat every 3 m: keep them subtle, and fade both out with distance
              // where the repeat would read as a pattern.
              float camDist = length(vWPos - cameraPosition);
              float amt = (a ? 0.3 : 0.6) * (1.0 - 0.6 * smoothstep(40.0, 200.0, camDist));
              diffuseColor.rgb *= mix(vec3(1.0), t, amt);
            }
          }
          // weather (src/atmosphere.js): cloud shadow, wet walls and roofs, snow on roofs; street light on the
          // lower walls at night
          diffuseColor.rgb *= 1.0 - cloudShadow(vWPos);
          if (glass < 0.5) diffuseColor.rgb *= mix(1.0, vWNormal.y > 0.5 ? 0.62 : 0.8, uWet);
          float snowA = snowAt(vWPos, vWNormal.y);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.88, 0.92), snowA);
          // street lamps light the lower walls in pools, one every ~31 m, not as an even band
          if (vWNormal.y < 0.5) {
            float lp = mod(vFacade.x + 7.0 * fract(vInfo.y * 13.0), 31.0) - 15.5;
            float pool = exp(-lp * lp / 40.0) * step(0.3, fract(floor((vFacade.x + 15.5) / 31.0) * 0.618 + vInfo.y));
            gEmis += diffuseColor.rgb * vec3(1.0, 0.6, 0.28) * 0.28 * pool * uNight * (1.0 - smoothstep(1.0, 8.0, vFacade.y));
          }
        `,
        '#include <normal_fragment_maps>': /* glsl */ `#include <normal_fragment_maps>
          if (texKind > 0.5) {
            vec3 tn = (texKind < 1.5 ? texture2D(uWallAN, texUv) : texKind < 2.5 ? texture2D(uWallBN, texUv) : texture2D(uRoofN, texUv)).xyz * 2.0 - 1.0;
            tn.xy *= 0.8;
            vec3 N = normalize(vWNormal);
            bool flatN = abs(N.y) > 0.5;
            vec3 T = flatN ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), N));
            vec3 B = flatN ? vec3(0.0, 0.0, -1.0) : vec3(0.0, 1.0, 0.0);
            normal = normalize((viewMatrix * vec4(normalize(T * tn.x + B * tn.y + N * tn.z), 0.0)).xyz);
          }`,
        '#include <roughnessmap_fragment>': '#include <roughnessmap_fragment>\nroughnessFactor = mix(rough, min(rough, vWNormal.y > 0.5 ? 0.38 : 0.5), uWet * (1.0 - snowA));',
        '#include <metalnessmap_fragment>': '#include <metalnessmap_fragment>\nmetalnessFactor = metal;',
        '#include <emissivemap_fragment>': '#include <emissivemap_fragment>\ntotalEmissiveRadiance += gEmis;',
        '#include <aomap_fragment>': /* glsl */ `#include <aomap_fragment>
          applyCanyonLight(reflectedLight, diffuseColor.rgb, skyBlock);
          // beyond the shadow map: the building across the street still hides the sun from the lower floors
          if (vWNormal.y < 0.5) {
            float sunOcc = canyonSunOcc(vWNormal, vFacade.y, vCanyon.x, vCanyon.y) * beyondShadows(vWPos);
            reflectedLight.directDiffuse *= 1.0 - sunOcc; reflectedLight.directSpecular *= 1.0 - sunOcc;
          }
          // The environment map is sky only. Glass in a street would mirror plaster walls instead: warmer, darker.
          reflectedLight.indirectSpecular *= mix(vec3(1.0), vec3(0.62, 0.55, 0.46), glass);`,
      },
    },
  });
}

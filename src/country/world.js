import * as THREE from 'three';
import { buildingMeshSteps, facadeMaterial } from '../buildings.js';
import { roadMeshes } from '../roads.js';
import { RANGES } from '../lod.js';
import { createAreas } from '../ground.js';
import { makeProjection } from '../geo.js';
import { patchMaterial, NOISE_GLSL } from '../shaders.js';
import { ATMOS_GLSL, atmos } from '../atmosphere.js';
import { farMesh, setPhoto } from './far.js';
import { SAT_GLSL, satUniforms } from '../satellite.js';
import { SEA_GLSL, seaUniforms, seaMaterial, makeGlowMap } from '../sea.js';
import { carveSea } from './coastFix.js';

// The whole of Lebanon, streamed around the camera from public/data/lb/ (pipeline/country.mjs, docs/ARCHITECTURE.md).
//
//  terrain  every 2 km tile within TERRAIN_R, as a height mesh draped with Bing aerial imagery; vertex
//           spacing and photo zoom fall with distance (LEVELS). Skirts hide cracks between levels.
//  city     tiles within CITY_R get procedural buildings, roads, street props and ground cover (no trees):
//           geometry computed in cityWorker.js, meshes assembled here within BUDGET_MS per frame.
// Everything is in the shared local frame (origin at Dahye, east +x, north -z, metres above sea level).

const BASE = `${import.meta.env.BASE_URL}data/lb/`;
const TERRAIN_R = 18000;
const CITY_R = 2600;
// Dense tiles (Beirut, Dahye, Tripoli...): full detail only this close (the far blocks cover the rest)
const DENSE = 1000; // buildings per 2 km tile
const DENSE_CITY_R = 1800;
// plain blocks with photo roofs (far.js) out to here; ?far=<metres> to change it (0 = off), e.g. on a slow GPU
const FAR_R = Number(new URLSearchParams(location.search).get('far') ?? 8000);
const LOOK_AHEAD = 25; // seconds of flight: tiles along that path load as if the plane were already there
const WORKERS = 2;
const LEVELS = [ // by distance from the camera to the tile
  { upTo: 3500, stride: 1, zoom: 16 },
  { upTo: 8000, stride: 4, zoom: 14 },
  { upTo: Infinity, stride: 10, zoom: 12 },
];
const SKIRT = 60;
const BUDGET_MS = 6; // main-thread milliseconds per frame for assembling city tiles
const SEA_R = 0; // photographed open sea has cloud/glare patches and seams: water is shaded instead

function tileXY(lat, lon, z) {
  const n = 2 ** z, s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
}

export class CountryWorld {
  constructor(scene, sat, lod) {
    this.scene = scene; this.sat = sat; this.lod = lod;
    this.terrain = new Map(); // key -> { level, mesh, tex }
    this.heights = new Map(); // key -> Int16Array (decimetres)
    this.loadingH = new Map();
    this.city = new Map(); // key -> { group, lodItems } | 'loading'
    this.solids = new Map(); // key -> building solids and lamp posts, for the plane to hit (hitAt)
    this.group = new THREE.Group(); this.group.name = 'lebanon';
    scene.add(this.group);
    this.next = 0;
    this.far = new Map(); // key -> { mesh } plain far-ring blocks (far.js)
    this.vel = new THREE.Vector3(); // set by the caller (plane velocity): look-ahead loading
    this.stats = { terrain: 0, city: 0, buildings: 0 };
    // open sea under everything (land tiles cover the coast with the real photo)
    const sea = new THREE.Mesh(new THREE.PlaneGeometry(400000, 400000).rotateX(-Math.PI / 2),
      seaMaterial(patchMaterial, NOISE_GLSL, ATMOS_GLSL, atmos)); // waves, glitter, city lights (src/sea.js)
    sea.position.y = -0.6; sea.receiveShadow = true;
    this.sea = sea; scene.add(sea);
  }

  async init() {
    this.meta = await fetch(`${BASE}index.json`).then((r) => r.json());
    makeGlowMap(this.meta); // where the towns' lights are: the sea and the clouds reflect them at night
    const { tile, terrainStep } = this.meta;
    this.T = tile; this.N = tile / terrainStep + 1; this.step = terrainStep;
    this.proj = makeProjection(this.meta.origin);
    const ov = this.meta.overview;
    this.ov = { ...ov, h: new Int16Array(await fetch(`${BASE}overview.bin`).then((r) => r.arrayBuffer())) };
    // city geometry is computed off the main thread (cityWorker.js)
    this.workers = [];
    for (let i = 0; i < WORKERS; i++) {
      const w = new Worker(new URL('./cityWorker.js', import.meta.url), { type: 'module' });
      w.postMessage({ type: 'init', base: new URL(BASE, location.href).href, T: this.T, N: this.N, step: this.step, ov: this.ov });
      w.busy = 0;
      w.onmessage = ({ data: m }) => { w.busy--; this.workerBusy--; if (m.type === 'far') this.farArrived(m); else this.cityArrived(m); };
      this.workers.push(w);
    }
    this.workerBusy = 0;
    return this;
  }

  /**
   * What is at world point (x, y, z): 'building', 'lamp post' or null. Buildings: inside the footprint and
   * between bottom and top; lamp posts: within 0.4 m of the 6.8 m pole. Only loaded city tiles (the plane is
   * always inside the loaded ring).
   */
  hitAt(x, y, z) {
    const s = this.solids.get(`${Math.floor(x / this.T)}_${Math.floor(z / this.T)}`);
    if (!s) return null;
    const m = s.meta, p = s.pts;
    for (let i = 0; i < m.length; i += 8) {
      if (x < m[i] || z < m[i + 1] || x > m[i + 2] || z > m[i + 3] || y < m[i + 4] || y > m[i + 5]) continue;
      // point in polygon (even-odd)
      let inside = false;
      for (let a = m[i + 6], n = m[i + 7], j = n - 1, k = 0; k < n; j = k++) {
        const xi = p[(a + k) * 2], zi = p[(a + k) * 2 + 1], xj = p[(a + j) * 2], zj = p[(a + j) * 2 + 1];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
      }
      if (inside) return 'building';
    }
    const q = s.posts;
    for (let i = 0; i < q.length; i += 3) {
      const dx = x - q[i], dz = z - q[i + 1];
      if (dx * dx + dz * dz < 0.16 && y > q[i + 2] && y < q[i + 2] + 6.8) return 'lamp post';
    }
    return null;
  }

  /** Metres above sea level at (x, z): the loaded 20 m tile if there is one, else the 200 m overview. */
  heightAt(x, z) {
    const T = this.T, tx = Math.floor(x / T), tz = Math.floor(z / T);
    const h = this.heights.get(`${tx}_${tz}`);
    if (h) return bilerp(h, this.N, (x - tx * T) / this.step, (z - tz * T) / this.step);
    const o = this.ov;
    if (!o) return 0;
    return bilerp(o.h, o.cols, (x - o.minX) / o.step, (z - o.minZ) / o.step, o.rows);
  }

  loadHeights(key) {
    if (this.heights.has(key)) return Promise.resolve(this.heights.get(key));
    if (!this.meta.tiles[key]?.t) { const h = new Int16Array(this.N * this.N); this.heights.set(key, h); return Promise.resolve(h); }
    if (!this.loadingH.has(key)) {
      this.loadingH.set(key, fetch(`${BASE}terrain/${key}.bin`).then((r) => r.arrayBuffer()).then((b) => {
        const h = carveSea(new Int16Array(b), key, this); this.heights.set(key, h); this.loadingH.delete(key); return h;
      }));
    }
    return this.loadingH.get(key);
  }

  /** Call every frame with the camera position. */
  update(cam) {
    if (!this.meta) return;
    const now = performance.now();
    if (now > this.next) { this.next = now + 300; this.plan(cam); }
    this.uploadSlots?.shift()?.();
    // main-thread work per frame stays within a small time budget: city cells
    const until = performance.now() + (this.budget || BUDGET_MS);
    let verts = 0; // and no more than ~45k new vertices per frame (their upload happens in the next render)
    while (performance.now() < until && verts < 45000) {
      if (!this.job && !this.cityQueue?.length) break;
      if (!this.job) {
        const key = this.cityQueue?.shift();
        if (!key) break;
        const d = this.city.get(key);
        if (d && d.data && !d.group) { this.job = this.buildCity(key, d); this.jobKey = key; }
        continue;
      }
      const r = this.job.next();
      if (r.done) this.job = null; else verts += r.value || 0;
    }
  }

  // Distance from a tile to the camera's near future: the path from the camera to where the plane will be
  // LOOK_AHEAD seconds from now (at most 6 km), so tiles ahead load early and the ones behind go first.
  pathDist(cam, x0, z0) {
    const T = this.T, v = this.vel;
    const reach = Math.min(6000, v.length() * LOOK_AHEAD);
    let d = rectDist(cam, x0, z0, T);
    if (reach > 200) {
      const k = reach / Math.max(1e-3, Math.hypot(v.x, v.z)), p = { x: 0, z: 0 };
      for (let i = 1; i <= 6; i++) {
        p.x = cam.x + v.x * k * (i / 6); p.z = cam.z + v.z * k * (i / 6);
        d = Math.min(d, rectDist(p, x0, z0, T) + 0.15 * reach * (i / 6)); // a little further for "later"
      }
    }
    return d;
  }

  plan(cam) {
    const T = this.T, tiles = this.meta.tiles;
    const r = Math.ceil(TERRAIN_R / T);
    const ctx = Math.floor(cam.x / T), ctz = Math.floor(cam.z / T);
    const want = new Map();
    for (let tz = ctz - r; tz <= ctz + r; tz++) for (let tx = ctx - r; tx <= ctx + r; tx++) {
      const key = `${tx}_${tz}`;
      const d = this.pathDist(cam, tx * T, tz * T);
      // sea tiles (no land, so no height file) still get the photographed sea out to SEA_R
      if (d > (tiles[key]?.t ? TERRAIN_R : SEA_R)) continue;
      want.set(key, { tx, tz, d, level: LEVELS.findIndex((l) => d < l.upTo) });
    }
    this.want = want;
    // terrain: (re)build tiles whose level changed, nearest first; drop far ones
    for (const [key, t] of this.terrain) if (!want.has(key)) { this.dropTerrain(key, t); }
    const todo = [...want.entries()].filter(([k, w]) => this.terrain.get(k)?.level !== w.level).sort((a, b) => a[1].d - b[1].d);
    for (const [key, w] of todo.slice(0, 6)) this.buildTerrain(key, w);

    const hasCity = (k) => tiles[k]?.b || tiles[k]?.r;
    // city tiles (full detail)
    for (const [key, c] of this.city) if ((want.get(key)?.d ?? Infinity) > this.cityR(key) + 600) this.dropCity(key, c);
    const cityWant = [...want.entries()].filter(([k, w]) => w.d < this.cityR(k) && hasCity(k) && !this.city.has(k)).sort((a, b) => a[1].d - b[1].d);
    // keep the workers fed but not flooded: city first, then far blocks
    for (const [key] of cityWant) { if (this.workerBusy >= WORKERS * 2) break; this.loadCity(key); }
    // far ring
    for (const [key, f] of this.far) if ((want.get(key)?.d ?? Infinity) > FAR_R + 1000) this.dropFar(key, f);
    const farWant = [...want.entries()].filter(([k, w]) => w.d < FAR_R && tiles[k]?.b && !this.far.has(k)).sort((a, b) => a[1].d - b[1].d);
    for (const [key] of farWant) { if (this.workerBusy >= WORKERS * 2) break; this.loadFar(key); }

  }

  async buildTerrain(key, w) {
    const prev = this.terrain.get(key);
    if (prev?.pending === w.level) return;
    const entry = { level: prev?.level ?? -1, pending: w.level, mesh: prev?.mesh, tex: prev?.tex, uvBox: prev?.uvBox, zoom: prev?.zoom };
    this.terrain.set(key, entry);
    const h = await this.loadHeights(key);
    if (this.terrain.get(key) !== entry) return;
    const L = LEVELS[w.level];
    const { geo, uvBox } = this.terrainGeometry(w.tx, w.tz, h, L.stride, L.zoom);
    const tex = await this.imagery(uvBox, L.zoom, () => this.terrain.get(key) === entry);
    if (this.terrain.get(key) !== entry) { geo.dispose(); tex?.dispose(); return; }
    // one terrain photo to the GPU per frame: several 1280 px uploads in one frame cost 50-90 ms
    await new Promise((res) => (this.uploadSlots ||= []).push(res));
    if (this.terrain.get(key) !== entry) { geo.dispose(); tex?.dispose(); return; }
    if (tex) this.renderer?.initTexture(tex);
    const mat = terrainMaterial(tex);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = `terrain ${key}`;
    this.group.add(mesh);
    if (entry.mesh) { this.group.remove(entry.mesh); entry.mesh.geometry.dispose(); entry.mesh.material.dispose(); entry.tex?.dispose(); }
    Object.assign(entry, { level: w.level, pending: null, mesh, tex, uvBox, zoom: L.zoom });
    const far = this.far.get(key);
    if (far?.mesh) setPhoto(far.mesh, this.tilePhoto(key));
    this.stats.terrain = this.terrain.size;
  }

  dropTerrain(key, t) {
    this.terrain.delete(key);
    if (t.mesh) { this.group.remove(t.mesh); t.mesh.geometry.dispose(); t.mesh.material.dispose(); }
    t.tex?.dispose();
  }

  terrainGeometry(tx, tz, h, stride, zoom) {
    const N = this.N, n = Math.floor((N - 1) / stride) + 1, T = this.T, step = this.step * stride;
    const x0 = tx * T, z0 = tz * T;
    // tile range of the imagery covering this terrain tile
    const [la0, lo0] = this.proj.toLatLon(x0, z0), [la1, lo1] = this.proj.toLatLon(x0 + T, z0 + T);
    const [fx0, fy0] = tileXY(la0, lo0, zoom), [fx1, fy1] = tileXY(la1, lo1, zoom);
    const uvBox = { x0: Math.floor(fx0), y0: Math.floor(fy0), nx: Math.floor(fx1) - Math.floor(fx0) + 1, ny: Math.floor(fy1) - Math.floor(fy0) + 1 };
    const count = n * n + 4 * n; // grid + skirt
    const pos = new Float32Array(count * 3), uv = new Float32Array(count * 2);
    const put = (i, c, r, y) => {
      const x = x0 + c * step, z = z0 + r * step;
      pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
      const [lat, lon] = this.proj.toLatLon(x, z);
      const [px, py] = tileXY(lat, lon, zoom);
      uv[i * 2] = (px - uvBox.x0) / uvBox.nx; uv[i * 2 + 1] = 1 - (py - uvBox.y0) / uvBox.ny;
    };
    const hy = (c, r) => h[r * stride * N + c * stride] / 10;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) put(r * n + c, c, r, hy(c, r));
    const idx = [];
    for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
      const a = r * n + c, b = a + 1, d = a + n, e = d + 1;
      idx.push(a, d, b, b, d, e);
    }
    // skirts: each edge gets a copy of its vertices lowered by SKIRT metres
    const edges = [
      Array.from({ length: n }, (_, c) => [c, 0]), Array.from({ length: n }, (_, r) => [n - 1, r]),
      Array.from({ length: n }, (_, c) => [n - 1 - c, n - 1]), Array.from({ length: n }, (_, r) => [0, n - 1 - r]),
    ];
    let k = n * n;
    for (const e of edges) {
      const start = k;
      for (const [c, r] of e) put(k++, c, r, hy(c, r) - SKIRT);
      for (let i = 0; i < n - 1; i++) {
        const [c0, r0] = e[i], [c1, r1] = e[i + 1];
        const a = r0 * n + c0, b = r1 * n + c1, a2 = start + i, b2 = start + i + 1;
        idx.push(a, b, a2, b, b2, a2, a, a2, b, b, a2, b2); // both windings: skirts are seen from either side
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return { geo, uvBox };
  }

  /** Aerial photo for a tile range, stitched into one texture. */
  async imagery({ x0, y0, nx, ny }, z, still) {
    if (!this.sat?.urlFor) return null;
    const canvas = new OffscreenCanvas(nx * 256, ny * 256);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#7d7564'; g.fillRect(0, 0, canvas.width, canvas.height);
    const jobs = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      jobs.push(this.sat.fetchTile(x0 + i, y0 + j, z, still).then((img) => { if (img) { g.drawImage(img, i * 256, j * 256); img.close(); } }));
    }
    await Promise.all(jobs);
    if (!still()) return null;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    return tex;
  }

  async loadCity(key) {
    const entry = { data: null, group: null, lodItems: new Set() };
    this.city.set(key, entry);
    this.workerBusy++; // counted from here: jobs still waiting for heights count too
    // the worker needs the 20 m heights of this tile and its neighbours (buildings and roads cross edges)
    const [tx, tz] = key.split('_').map(Number), near = [];
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const k = `${tx + i}_${tz + j}`; if (this.meta.tiles[k]?.t) near.push(k); }
    await Promise.all(near.map((k) => this.loadHeights(k)));
    if (this.city.get(key) !== entry) { this.workerBusy--; return; }
    this.post({ type: 'build', key, heights: near.map((k) => [k, this.heights.get(k)]) });
  }

  /**
   * How much of the area around the camera is in: sharp ground within 3.5 km, full city within CITY_R,
   * far blocks within FAR_R. { done, total, radius }: radius is the distance to the
   * nearest tile still missing something (Infinity when complete), for the mini map.
   */
  readiness(cam) {
    if (!this.want) return { done: 0, total: 1, radius: 0 };
    const tiles = this.meta.tiles;
    let done = 0, total = 0, radius = Infinity;
    for (const [key, w] of this.want) {
      const d = rectDist(cam, w.tx * this.T, w.tz * this.T, this.T);
      const need = [];
      if (d < LEVELS[0].upTo && tiles[key]?.t) need.push(this.terrain.get(key)?.level === 0 && !this.terrain.get(key)?.pending);
      const cr = this.cityR(key);
      if (d < cr && (tiles[key]?.b || tiles[key]?.r)) need.push(!!this.city.get(key)?.done);
      if (d < FAR_R && d >= cr && tiles[key]?.b) { const f = this.far.get(key); need.push(!!(f?.mesh || f?.empty)); }
      for (const ok of need) { total++; if (ok) done++; else radius = Math.min(radius, d); }
    }
    return { done, total, radius };
  }

  dense(key) { return (this.meta.tiles[key]?.b || 0) > DENSE; }
  cityR(key) { return this.dense(key) ? DENSE_CITY_R : CITY_R; }

  // to the least busy worker
  post(msg) {
    const w = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    w.busy++;
    w.postMessage(msg);
  }

  // Far ring: plain blocks for a tile, until (and whenever) its full city isn't on screen
  async loadFar(key) {
    const entry = { mesh: null };
    this.far.set(key, entry);
    this.workerBusy++;
    const [tx, tz] = key.split('_').map(Number), near = [];
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const k = `${tx + i}_${tz + j}`; if (this.meta.tiles[k]?.t) near.push(k); }
    await Promise.all(near.map((k) => this.loadHeights(k)));
    if (this.far.get(key) !== entry) { this.workerBusy--; return; }
    this.post({ type: 'far', key, heights: near.map((k) => [k, this.heights.get(k)]) });
  }

  farArrived({ key, data, error }) {
    if (error) console.warn(`far tile ${key}:`, error);
    const entry = this.far.get(key);
    if (!entry || !data) { if (entry) entry.empty = true; return; }
    if (!data.pos.length) { entry.empty = true; return; }
    entry.mesh = farMesh(data, this.tilePhoto(key));
    entry.mesh.visible = !this.city.get(key)?.done;
    this.group.add(entry.mesh);
  }

  dropFar(key, f) {
    this.far.delete(key);
    if (!f.mesh) return;
    this.group.remove(f.mesh);
    f.mesh.geometry.dispose(); f.mesh.material.dispose();
  }

  // the ground photo of a tile, for far roofs: texture and the uv at the tile's corners
  tilePhoto(key) {
    const t = this.terrain.get(key);
    if (!t?.tex || !t.uvBox) return null;
    const [tx, tz] = key.split('_').map(Number), T = this.T, x0 = tx * T, z0 = tz * T;
    const uvAt = (x, z) => {
      const [lat, lon] = this.proj.toLatLon(x, z);
      const [px, py] = tileXY(lat, lon, t.zoom);
      return [(px - t.uvBox.x0) / t.uvBox.nx, 1 - (py - t.uvBox.y0) / t.uvBox.ny];
    };
    return { tex: t.tex, x0, z0, T, uv: [...uvAt(x0, z0), ...uvAt(x0 + T, z0 + T)] };
  }

  cityArrived({ key, data, error }) {
    if (error) console.warn(`city tile ${key}:`, error);
    const entry = this.city.get(key);
    if (!entry || !data) return;
    entry.data = data;
    (this.cityQueue ||= []).push(key);
  }

  // A generator: one step per 250 m cell of buildings, then roads, street props and ground cover,
  // so update() can spread a tile over several frames (and the GPU uploads with it).
  *buildCity(key, entry) {
    const d = entry.data;
    entry.data = null;
    const lod = { add: (...a) => { const it = this.lod.add(...a); entry.lodItems.add(it); return it; } };
    const group = new THREE.Group();
    group.name = `city ${key}`;
    entry.group = group;
    this.group.add(group);
    const out = { group: new THREE.Group(), material: null, tiles: new Map() };
    out.material = facadeMaterial();
    group.add(out.group);
    yield* buildingMeshSteps({ cells: d.cells }, lod, out);
    const [tx, tz] = key.split('_').map(Number), T = this.T;
    const bounds = { minX: tx * T, minZ: tz * T, maxX: (tx + 1) * T, maxZ: (tz + 1) * T };
    if (d.roads) {
      for (const m of roadMeshes(d.roads).children.slice()) { group.add(m); lod.add(m, bounds, RANGES.roads); yield 20000; }
    }
    if (d.lamps || d.facade?.size) this.streets?.addPlaced(key, d.lamps, d.wires, d.facade);
    // what the plane can hit: building solids and lamp posts (x, z, foot height)
    const posts = [];
    if (d.lamps) for (const rec of d.lamps.tiles.values()) for (let i = 0; i < rec.length; i += 12) if (rec[i] === 0) posts.push(rec[i + 1], rec[i + 3], rec[i + 2]);
    this.solids.set(key, { ...d.solids, posts: new Float32Array(posts) });
    // big polygons (forests, farmland) would be draped by their corners only: leave those to the photo
    const small = d.areas.filter((a) => { let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity; for (const [x, z] of a.outer) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); } return x1 - x0 < 400 && z1 - z0 < 400; });
    if (small.length) { const a = createAreas(small, this); group.add(a); lod.add(a, bounds, RANGES.roads); yield; }
    entry.buildings = d.nBuildings;
    entry.done = true;
    const far = this.far.get(key);
    if (far?.mesh) far.mesh.visible = false;
    this.stats.city = [...this.city.values()].filter((c) => c.group).length;
    this.stats.buildings += d.nBuildings;
  }

  dropCity(key, c) {
    this.city.delete(key);
    this.solids.delete(key);
    this.streets?.remove(key);
    const far = this.far.get(key);
    if (far?.mesh) far.mesh.visible = true;
    if (this.job && this.jobKey === key) this.job = null;
    if (!c.group) return;
    this.lod.items = this.lod.items.filter((it) => !c.lodItems.has(it));
    this.group.remove(c.group);
    c.group.traverse((o) => { o.geometry?.dispose(); if (o.material && !o.material.userData?.shared) o.material.dispose?.(); });
    this.stats.buildings -= c.buildings || 0;
  }
}

const SEA_COLOR = new THREE.Color(0x1d3e55);

// Ground detail textures (CC0, Poly Haven, pipeline/fetch-textures.mjs), shared by every terrain tile.
let groundTex = null;
function groundTextures() {
  if (groundTex) return groundTex;
  const loader = new THREE.TextureLoader();
  const ready = { value: 0 };
  let left = 6;
  const load = (name, srgb) => {
    const t = loader.load(`${import.meta.env.BASE_URL}textures/${name}.jpg`, () => { if (--left === 0) ready.value = 1; });
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  groundTex = {
    uGReady: ready,
    uGrass: { value: load('aerial_grass_rock_diffuse', true) }, uGrassN: { value: load('aerial_grass_rock_nor_gl', false) },
    uSoil: { value: load('dry_ground_01_diffuse', true) }, uSoilN: { value: load('dry_ground_01_nor_gl', false) },
    uRock: { value: load('aerial_rocks_02_diffuse', true) }, uRockN: { value: load('aerial_rocks_02_nor_gl', false) },
  };
  return groundTex;
}

// Terrain surface, from far to near:
//  - the tile's own aerial photo (z16/z14/z12, by distance);
//  - within ~440 m the sharp z18 photo windows, within ~215 m z19 (src/satellite.js), where loaded;
//  - within ~350 m, real ground texture (scrub, soil or rock, chosen from the photo's colour, height and
//    slope) modulates the photo, and its normal map gives the light something to catch, so the ground
//    reads as a surface and not a print.
//  - sea (height ~0): the same deep blue and glossy surface as the open-sea plane, so the coast has no seam.
function terrainMaterial(tex) {
  const m = new THREE.MeshStandardMaterial({ map: tex, color: tex ? 0xffffff : 0x9a8f78, roughness: 1, metalness: 0 });
  return patchMaterial(m, {
    key: 'lb-terrain-v5',
    uniforms: { uSea: { value: SEA_COLOR }, ...satUniforms, ...groundTextures(), ...atmos, ...seaUniforms },
    vertex: {
      decl: 'varying vec3 vGPos; varying vec3 vGNrm;',
      replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvGPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vGNrm = normalize(mat3(modelMatrix) * objectNormal);' },
    },
    fragment: {
      decl: 'varying vec3 vGPos; varying vec3 vGNrm; uniform vec3 uSea; uniform float uGReady;\n'
        + 'uniform sampler2D uGrass, uGrassN, uSoil, uSoilN, uRock, uRockN;\n'
        + '#define GRASS_MEAN vec3(0.169, 0.121, 0.024)\n#define SOIL_MEAN vec3(0.231, 0.193, 0.143)\n#define ROCK_MEAN vec3(0.165, 0.116, 0.046)\n'
        + NOISE_GLSL + ATMOS_GLSL + SAT_GLSL + SEA_GLSL + `
        float gSnow = 0.0; vec3 tSeaN = vec3(0.0, 1.0, 0.0);
        // two samples at unrelated scales and angles, blended by noise: hides the texture's repeat
        vec4 gTex(sampler2D t, vec2 p, float s) {
          vec2 q = mat2(0.8, -0.6, 0.6, 0.8) * p;
          return mix(texture(t, p / s), texture(t, q / (s * 2.37) + 0.37), smoothstep(0.35, 0.65, vnoise(p * 0.03)));
        }`,
      replace: {
        '#include <map_fragment>': `#include <map_fragment>
          vec2 gp = vGPos.xz;
          float gDist = length(vGPos - cameraPosition);
          float sea = 1.0 - smoothstep(0.15, 1.2, vGPos.y);
          vec4 sat = satColor(gp, length(gp - cameraPosition.xz));
          diffuseColor.rgb = mix(diffuseColor.rgb, sat.rgb, sat.a);
          // Bing's aerials of Lebanon carry blue haze: take it off, warm up, give the saturation back
          {
            vec3 c = max(diffuseColor.rgb - vec3(0.004, 0.006, 0.014), 0.0) * vec3(1.1, 1.03, 0.86);
            float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
            diffuseColor.rgb = max(mix(vec3(y), c, 1.25), 0.0);
          }
          // ground type from the photo: green-dark = scrub, bright or high and steep = rock, else soil
          vec3 ph = diffuseColor.rgb;
          float lum = dot(ph, vec3(0.2126, 0.7152, 0.0722));
          float greenness = ph.g / max(ph.r + ph.g + ph.b, 1e-4);
          float wGrass = smoothstep(0.335, 0.37, greenness) * (1.0 - smoothstep(0.12, 0.25, lum));
          float wRock = (1.0 - wGrass) * max(smoothstep(0.2, 0.32, lum) * 0.7, smoothstep(0.82, 0.6, vGNrm.y) * smoothstep(900.0, 1600.0, vGPos.y));
          float wSoil = max(0.0, 1.0 - wGrass - wRock);
          float gNear = (1.0 - smoothstep(120.0, 380.0, gDist)) * uGReady * (1.0 - sea);
          vec3 gD = vec3(1.0);
          if (gNear > 0.001) {
            vec3 dg = gTex(uGrass, gp, 7.0).rgb / GRASS_MEAN;
            vec3 ds = gTex(uSoil, gp, 3.5).rgb / SOIL_MEAN;
            vec3 dr = gTex(uRock, gp, 8.0).rgb / ROCK_MEAN;
            vec3 d = dg * wGrass + ds * wSoil + dr * wRock;
            d = mix(vec3(dot(d, vec3(0.333))), d, 0.5); // keep the photo's hue, take the texture's light and dark
            gD = mix(vec3(1.0), d, gNear * 0.85);
          }
          diffuseColor.rgb *= gD;
          // weather: cloud shadows, wet ground darker, snow on the flatter ground (more on the mountains)
          diffuseColor.rgb *= 1.0 - cloudShadow(vGPos);
          diffuseColor.rgb *= 1.0 - 0.32 * uWet;
          gSnow = snowAt(vGPos, vGNrm.y) * (1.0 - sea) * (1.0 - 0.6 * wGrass * (1.0 - smoothstep(600.0, 1200.0, vGPos.y)));
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.82, 0.85, 0.9), gSnow);
          // sea along the coast: the same water as the open-sea plane (src/sea.js), foam where it meets land
          if (sea > 0.001) {
            vec3 sl = seaSlope(gp, gDist);
            tSeaN = normalize(vec3(-sl.x, 1.0, -sl.y));
            vec3 water = mix(vec3(0.010, 0.045, 0.075), vec3(0.02, 0.09, 0.10), clamp(sl.z * 6.0, 0.0, 1.0)) * mix(1.0, 0.7, uWet);
            float caps = smoothstep(0.05, 0.11, sl.z) * smoothstep(0.45, 0.9, uSeaState) * (0.6 + 0.4 * vnoise(gp * 0.15 + uTime * 0.3));
            water = mix(water, vec3(0.75, 0.78, 0.8), caps * 0.7);
            // surf: bands of foam running up the beach with the swell, broken up by noise
            // a thin broken line right at the water's edge, pulsing with the swell
            float edge = smoothstep(0.25, 0.5, sea) * (1.0 - smoothstep(0.55, 0.8, sea));
            float swell = smoothstep(0.55, 0.95, sin(gp.x * 0.09 - uTime * 0.9 + vnoise(gp * 0.05) * 7.0) * 0.5 + 0.5);
            float broken = smoothstep(0.45, 0.75, vnoise(gp * 0.35 + vec2(uTime * 0.25, 0.0)));
            water = mix(water, vec3(0.85, 0.88, 0.9), clamp(edge * broken * (0.35 + 0.65 * swell) * (0.6 + 0.6 * uSeaState), 0.0, 0.8));
            diffuseColor.rgb = mix(diffuseColor.rgb, water, sea);
          }`,
        '#include <normal_fragment_maps>': `#include <normal_fragment_maps>
          if (gNear > 0.001) {
            vec3 tn = (gTex(uGrassN, gp, 7.0).xyz * wGrass + gTex(uSoilN, gp, 3.5).xyz * wSoil + gTex(uRockN, gp, 8.0).xyz * wRock) * 2.0 - 1.0;
            tn.xy *= 1.2 * gNear;
            vec3 N = normalize(vGNrm);
            vec3 T = normalize(vec3(1.0, 0.0, 0.0) - N * N.x);
            vec3 B = normalize(cross(T, N)); // texture v runs along -z... close enough for rough ground
            normal = normalize((viewMatrix * vec4(normalize(T * tn.x + B * tn.y + N * tn.z), 0.0)).xyz);
          }
          if (sea > 0.001) normal = normalize(mix(normal, (viewMatrix * vec4(tSeaN, 0.0)).xyz, smoothstep(0.6, 1.0, sea)));`,
        '#include <roughnessmap_fragment>': `#include <roughnessmap_fragment>
          roughnessFactor = mix(mix(roughnessFactor, 0.55, uWet * (1.0 - gSnow)), mix(0.07, 0.22, smoothstep(400.0, 9000.0, gDist)) + 0.1 * uSeaState, smoothstep(0.6, 1.0, sea)); // the shiny water only where it is water`,
        '#include <emissivemap_fragment>': `#include <emissivemap_fragment>
          if (sea > 0.001 && uNight > 0.01) totalEmissiveRadiance += seaCityLights(vGPos, tSeaN) * uNight * sea;`,
      },
    },
  });
}

function rectDist(cam, x0, z0, size) {
  const dx = Math.max(x0 - cam.x, 0, cam.x - (x0 + size));
  const dz = Math.max(z0 - cam.z, 0, cam.z - (z0 + size));
  return Math.hypot(dx, dz);
}

// Bilinear sample of an Int16 decimetre grid at fractional column/row.
function bilerp(h, cols, fc, fr, rows = cols) {
  fc = Math.min(cols - 1.001, Math.max(0, fc)); fr = Math.min(rows - 1.001, Math.max(0, fr));
  const c = Math.floor(fc), r = Math.floor(fr), u = fc - c, v = fr - r, i = r * cols + c;
  return ((h[i] * (1 - u) + h[i + 1] * u) * (1 - v) + (h[i + cols] * (1 - u) + h[i + cols + 1] * u) * v) / 10;
}

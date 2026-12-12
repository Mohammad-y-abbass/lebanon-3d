// GTA-style mini map, bottom left: turns with the camera, the plane is the arrow, roads and place names from
// OpenStreetMap (pipeline/map.py -> public/data/lb/map.bin + map.json), land, sea and hills from the
// country overview heights, runways from airports.json. Zooms out with speed and height.
// A dashed ring shows how far around the plane everything is loaded (world.js readiness).
// M: big map, north up (wheel to zoom, drag to pan, M or Esc to close). - and = zoom the mini map.

const BASE = `${import.meta.env.BASE_URL}data/lb/`;
const CELL = 4000; // metres: roads are grouped in cells this size, so only the cells in view are drawn
// motorway/trunk, primary, secondary, tertiary, residential
const ROAD = [
  { color: '#f0b441', px: 4.2 },
  { color: '#e9d08f', px: 3.4 },
  { color: '#d9d6cc', px: 2.8 },
  { color: '#bdbcb4', px: 2.2 },
  { color: '#8f918a', px: 1.5 },
];
const SEA = '#2a5b80';
// place kinds: city, town, suburb, village, neighbourhood, hamlet -> largest map radius they show at, font
const PLACE = [
  { r: 1e9, font: '600 13px system-ui' },
  { r: 25000, font: '600 12px system-ui' },
  { r: 3500, font: '500 11px system-ui' },
  { r: 6000, font: '500 11px system-ui' },
  { r: 1800, font: '500 10px system-ui' },
  { r: 1200, font: '500 10px system-ui' },
];

export class Minimap {
  constructor(world, airports) {
    this.world = world;
    this.runways = airports?.runways || [];
    this.el = document.createElement('canvas');
    this.el.id = 'minimap';
    document.body.appendChild(this.el);
    this.ctx = this.el.getContext('2d');
    this.R = 1500; // metres from the centre to the edge, smoothed
    this.zoom = 1; // user factor (- and =)
    this.big = null; // { R, cx, cz } while the big map is open
    this.last = 0;
    this.loaded = Infinity; // metres: set by lebanon.js from world.readiness()
    this.cells = new Map(); // "i_j" -> { roads: [[class, Int16Array offset, n]], paths: Path2D[5] | null, box }
    this.places = [];
    this.land = this.landImage();
    this.ready = this.load();
    this.keys();
  }

  async load() {
    const [bin, meta] = await Promise.all([
      fetch(`${BASE}map.bin`).then((r) => (r.ok ? r.arrayBuffer() : null)),
      fetch(`${BASE}map.json`).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (!bin || !meta) { console.warn('minimap: no map data (run pnpm lb:map)'); return; }
    this.places = meta.places.sort((a, b) => a.k - b.k);
    const d = new Int16Array(bin), q = meta.q;
    for (let o = 0; o < d.length;) {
      const c = d[o], n = d[o + 1], p = o + 2;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let i = 0; i < n; i++) {
        const x = d[p + 2 * i] * q, z = d[p + 2 * i + 1] * q;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      const key = `${Math.floor((x0 + x1) / 2 / CELL)}_${Math.floor((z0 + z1) / 2 / CELL)}`;
      let cell = this.cells.get(key);
      if (!cell) this.cells.set(key, (cell = { roads: [], paths: null, box: [Infinity, Infinity, -Infinity, -Infinity] }));
      cell.roads.push([c, p, n]);
      const b = cell.box; b[0] = Math.min(b[0], x0); b[1] = Math.min(b[1], z0); b[2] = Math.max(b[2], x1); b[3] = Math.max(b[3], z1);
      o = p + 2 * n;
    }
    this.data = d; this.q = q;
  }

  // Path2D per road class, built the first time a cell comes into view
  paths(cell) {
    if (cell.paths) return cell.paths;
    const d = this.data, q = this.q, paths = ROAD.map(() => new Path2D());
    for (const [c, p, n] of cell.roads) {
      const path = paths[c];
      path.moveTo(d[p] * q, d[p + 1] * q);
      for (let i = 1; i < n; i++) path.lineTo(d[p + 2 * i] * q, d[p + 2 * i + 1] * q);
    }
    cell.roads = null;
    return (cell.paths = paths);
  }

  // Land, sea and hill shading from the overview heights (200 m per pixel), drawn once
  landImage() {
    const ov = this.world.ov, { cols, rows } = ov, h = ov.h;
    const c = document.createElement('canvas');
    c.width = cols; c.height = rows;
    const g = c.getContext('2d'), img = g.createImageData(cols, rows), px = img.data;
    const sea = [42, 91, 128];
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < cols; k++) {
        const i = r * cols + k, e = h[i] / 10, o = i * 4;
        if (e <= 0.5) { px[o] = sea[0]; px[o + 1] = sea[1]; px[o + 2] = sea[2]; px[o + 3] = 255; continue; }
        // light from the north-west, slope from the neighbours
        const ex = (h[r * cols + Math.min(cols - 1, k + 1)] - h[r * cols + Math.max(0, k - 1)]) / 10;
        const ez = (h[Math.min(rows - 1, r + 1) * cols + k] - h[Math.max(0, r - 1) * cols + k]) / 10;
        const shade = Math.max(0.55, Math.min(1.35, 1 - (ex + ez) * 0.004));
        // low coast green-grey, mountains paler and browner, high Mount Lebanon light grey
        const t = Math.min(1, e / 2200);
        const base = [70 + 60 * t, 82 + 45 * t, 66 + 50 * t];
        px[o] = base[0] * shade; px[o + 1] = base[1] * shade; px[o + 2] = base[2] * shade; px[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c;
  }

  keys() {
    addEventListener('keydown', (e) => {
      if (e.code === 'KeyM') this.toggleBig();
      else if (e.code === 'Escape' && this.big) this.toggleBig();
      else if (e.key === '-') this.zoom = Math.min(4, this.zoom * 1.4);
      else if (e.key === '=' || e.key === '+') this.zoom = Math.max(0.25, this.zoom / 1.4);
    });
    this.el.addEventListener('wheel', (e) => {
      if (!this.big) return;
      e.preventDefault();
      this.big.R = Math.min(120000, Math.max(800, this.big.R * Math.exp(e.deltaY * 0.0015)));
    }, { passive: false });
    let drag = null;
    this.el.addEventListener('pointerdown', (e) => { if (this.big) { drag = { x: e.clientX, y: e.clientY }; this.el.setPointerCapture(e.pointerId); } });
    this.el.addEventListener('pointermove', (e) => {
      if (!drag || !this.big) return;
      const k = this.el.clientWidth / 2 / this.big.R;
      this.big.cx -= (e.clientX - drag.x) / k; this.big.cz -= (e.clientY - drag.y) / k;
      drag = { x: e.clientX, y: e.clientY };
    });
    this.el.addEventListener('pointerup', () => { drag = null; });
  }

  toggleBig() {
    this.big = this.big ? null : { R: 25000, cx: this.px, cz: this.pz };
    this.el.classList.toggle('big', !!this.big);
    this.el.style.pointerEvents = this.big ? 'auto' : 'none';
    this.last = 0;
  }

  /**
   * @param plane    { x, z, heading (deg), speed (m/s), agl (m) }
   * @param camYaw   camera heading in degrees (0 = north, clockwise): the mini map turns with it
   */
  update(now, plane, camYaw) {
    this.px = plane.x; this.pz = plane.z;
    if (now - this.last < 33) return; // ~30 Hz is plenty for a map
    const dt = Math.min(0.2, (now - this.last) / 1000);
    this.last = now;
    const el = this.el, S = el.clientWidth, dpr = Math.min(devicePixelRatio, 2);
    if (el.width !== Math.round(S * dpr)) { el.width = el.height = Math.round(S * dpr); }
    const g = this.ctx;

    let R, cx, cz, rot, ahead;
    if (this.big) {
      ({ R, cx, cz } = this.big); rot = 0; ahead = 0;
    } else {
      // GTA-like: tight in town at low speed, wide when fast or high
      const want = Math.min(9000, Math.max(600, 500 + plane.speed * 16 + Math.max(0, plane.agl) * 0.9)) * this.zoom;
      this.R += (want - this.R) * Math.min(1, dt * 1.5);
      R = this.R; cx = plane.x; cz = plane.z; rot = camYaw; ahead = S * 0.12; // the arrow sits below centre: more map ahead
    }
    const k = S / 2 / R; // pixels per metre
    const th = (rot * Math.PI) / 180;

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = SEA;
    g.fillRect(0, 0, S, S);
    g.save();
    g.translate(S / 2, S / 2 + ahead);
    g.rotate(-th);
    g.scale(k, k);
    g.translate(-cx, -cz);

    const ov = this.world.ov;
    g.imageSmoothingEnabled = true;
    g.drawImage(this.land, ov.minX - ov.step / 2, ov.minZ - ov.step / 2, ov.cols * ov.step, ov.rows * ov.step);

    // roads in the cells that reach into view (radius of the visible square, rotated: R * 1.5)
    if (this.data) {
      const reach = R * 1.5, minor = R < 4000;
      g.lineCap = 'round'; g.lineJoin = 'round';
      const vis = [];
      const i0 = Math.floor((cx - reach) / CELL) - 1, i1 = Math.floor((cx + reach) / CELL) + 1;
      const j0 = Math.floor((cz - reach) / CELL) - 1, j1 = Math.floor((cz + reach) / CELL) + 1;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const cell = this.cells.get(`${i}_${j}`);
        if (!cell) continue;
        const b = cell.box;
        if (b[0] > cx + reach || b[2] < cx - reach || b[1] > cz + reach || b[3] < cz - reach) continue;
        vis.push(this.paths(cell));
      }
      for (let c = ROAD.length - 1; c >= 0; c--) {
        if (c === 4 && !minor) continue;
        if (c === 3 && R > 15000) continue;
        g.strokeStyle = ROAD[c].color;
        g.lineWidth = ROAD[c].px * (this.big ? 0.8 : 1) / k;
        for (const p of vis) g.stroke(p[c]);
      }
    }
    // runways
    g.strokeStyle = '#e8ecef';
    for (const r of this.runways) {
      g.lineWidth = Math.max(r.width, 3.5 / k);
      g.beginPath(); g.moveTo(r.a[0], r.a[1]); g.lineTo(r.b[0], r.b[1]); g.stroke();
    }
    // how far everything is loaded (world.readiness): dashed ring around the plane, gone when all is in
    if (Number.isFinite(this.loaded) && this.loaded < R * 1.6) {
      g.setLineDash([8 / k, 6 / k]);
      g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1.5 / k;
      g.beginPath(); g.arc(plane.x, plane.z, Math.max(this.loaded, 1), 0, Math.PI * 2); g.stroke();
      g.setLineDash([]);
    }
    g.restore();

    // place names, upright, nearest kinds first, no overlaps
    const cos = Math.cos(-th), sin = Math.sin(-th), boxes = [];
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineJoin = 'round';
    let shown = 0;
    for (const p of this.places) {
      if (R > PLACE[p.k].r) continue;
      const dx = (p.x - cx) * k, dz = (p.z - cz) * k;
      const sx = S / 2 + dx * cos - dz * sin, sy = S / 2 + ahead + dx * sin + dz * cos;
      if (sx < 10 || sx > S - 10 || sy < 10 || sy > S - 10) continue;
      g.font = PLACE[p.k].font;
      const w = g.measureText(p.n).width / 2 + 3, hgt = 8;
      if (boxes.some((b) => Math.abs(b[0] - sx) < b[2] + w && Math.abs(b[1] - sy) < 2 * hgt)) continue;
      boxes.push([sx, sy, w]);
      g.strokeStyle = 'rgba(10,12,14,.85)'; g.lineWidth = 3;
      g.strokeText(p.n, sx, sy);
      g.fillStyle = p.k <= 1 ? '#ffffff' : '#e6e6e0';
      g.fillText(p.n, sx, sy);
      if (++shown > (this.big ? 120 : 22)) break;
    }

    // the plane: arrow at its own heading on the turned map
    const ax = this.big ? S / 2 + (plane.x - cx) * k : S / 2, ay = this.big ? S / 2 + (plane.z - cz) * k : S / 2 + ahead;
    g.save();
    g.translate(ax, ay);
    g.rotate(((plane.heading - rot) * Math.PI) / 180);
    g.beginPath(); g.moveTo(0, -11); g.lineTo(8, 9); g.lineTo(0, 4); g.lineTo(-8, 9); g.closePath();
    g.fillStyle = '#ffffff'; g.strokeStyle = '#111'; g.lineWidth = 2;
    g.stroke(); g.fill();
    g.restore();

    // north marker on the rim (mini map), scale bar (big map)
    if (!this.big) {
      const r = S / 2 - 13, nx = S / 2 - Math.sin(th) * r, ny = S / 2 - Math.cos(th) * r;
      g.beginPath(); g.arc(nx, ny, 9, 0, Math.PI * 2); g.fillStyle = 'rgba(15,18,22,.9)'; g.fill();
      g.fillStyle = '#fff'; g.font = '700 11px system-ui'; g.fillText('N', nx, ny + 0.5);
    } else {
      const m = [500, 1000, 2000, 5000, 10000, 20000, 50000].find((v) => v * k > 80) || 50000;
      g.fillStyle = 'rgba(15,18,22,.8)'; g.fillRect(14, S - 34, m * k + 16, 22);
      g.fillStyle = '#fff'; g.fillRect(22, S - 20, m * k, 3);
      g.font = '600 11px system-ui'; g.textAlign = 'left';
      g.fillText(m >= 1000 ? `${m / 1000} km` : `${m} m`, 22, S - 27);
      g.textAlign = 'right';
      g.fillText('M: close · wheel: zoom · drag: move', S - 14, S - 20);
    }
  }
}

// Airports for the country view: runways you can take off from and land on.
// Input: data/raw/lb/airports_osm.json (pipeline/airports.py). Run by `node pipeline/country.mjs build`
// (after the terrain) and on its own by `node pipeline/country.mjs airports`.
//
//  - Each runway gets a straight centreline (from its OSM line, or the long axis of its outline), a width,
//    designators for both ends ("17" / "35", from the ref or the heading) and an elevation profile: a straight
//    line between the ground heights at its two ends.
//  - The terrain tiles (public/data/lb/terrain/*.bin) are levelled to that profile under the runway and its
//    strip, and under the taxiways and aprons (to the nearest runway's profile), fading out over ~60 m, so the
//    ground the plane rolls on is the runway the viewer draws. Idempotent: the profile comes from the raw DEM.
//  - public/data/lb/airports.json lists what the viewer draws (src/country/airports.js).
import { readFile, writeFile } from 'node:fs/promises';

const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : d; };

function longAxis(ring) {
  let best = null;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x0, z0] = ring[i], [x1, z1] = ring[i + 1], len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 1) continue;
    const ax = (x1 - x0) / len, az = (z1 - z0) / len;
    let a0 = Infinity, a1 = -Infinity, p0 = Infinity, p1 = -Infinity;
    for (const [x, z] of ring) { const a = x * ax + z * az, p = -x * az + z * ax; a0 = Math.min(a0, a); a1 = Math.max(a1, a); p0 = Math.min(p0, p); p1 = Math.max(p1, p); }
    const area = (a1 - a0) * (p1 - p0);
    if (!best || area < best.area) best = { area, ax, az, a0, a1, p0, p1 };
  }
  let { ax, az, a0, a1, p0, p1 } = best;
  if (p1 - p0 > a1 - a0) { [ax, az] = [-az, ax]; [a0, a1, p0, p1] = [p0, p1, -a1, -a0]; }
  const pc = (p0 + p1) / 2, at = (a) => [a * ax - pc * az, a * az + pc * ax];
  return { a: at(a0), b: at(a1), width: p1 - p0 };
}

const heading = ([x0, z0], [x1, z1]) => ((Math.atan2(x1 - x0, -(z1 - z0)) * 180) / Math.PI + 360) % 360;
const des = (h) => String(Math.round(h / 10) % 36 || 36).padStart(2, '0');

export async function buildAirports(height, { OUT, TILE, TERRAIN_STEP }) {
  const src = JSON.parse(await readFile('data/raw/lb/airports_osm.json', 'utf8'));
  const runways = [];
  // lines first: when a strip is mapped twice (line and outline), the line wins
  for (const r of [...src.runways].sort((p, q) => p.area - q.area)) {
    let a, b, width = num(r.width, 30);
    if (r.area) ({ a, b, width } = longAxis(r.pts));
    else { a = r.pts[0]; b = r.pts[r.pts.length - 1]; }
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 300 || width < 8 || width > 80) continue;
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const dup = runways.some((o) => Math.hypot((o.a[0] + o.b[0]) / 2 - mid[0], (o.a[1] + o.b[1]) / 2 - mid[1]) < 250
      && ((d) => Math.min(d, 180 - d))(Math.abs(((heading(o.a, o.b) - heading(a, b) + 540) % 360) - 180)) < 10);
    if (dup) continue;
    // designators: the end you land on heading 170 (magnetic ~ true + 5 here) is "17"
    const h = heading(a, b);
    let ends = [des(h - 5), des(h + 175)];
    if (r.ref && /^\d\d?[LRC]?\/\d\d?[LRC]?$/.test(r.ref)) {
      const [p, q] = r.ref.split('/');
      const angle = (s) => parseInt(s, 10) * 10;
      const diff = (x, y) => Math.abs(((x - y + 540) % 360) - 180);
      ends = diff(angle(p), h) < diff(angle(q), h) ? [p, q] : [q, p];
    }
    // elevation: ground at each end (median of the first and last 150 m), straight between
    const endH = (from, to) => {
      const s = [];
      for (let d = 0; d <= 150; d += 15) { const t = d / L; s.push(height(from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t)); }
      return s.sort((x, y) => x - y)[s.length >> 1];
    };
    let h0 = endH(a, b), h1 = endH(b, a);
    // an end on reclaimed land the DEM still shows as sea (Beirut 16/34): level with the other end
    if (h0 < 3) h0 = h1; if (h1 < 3) h1 = h0;
    h0 = Math.max(3, h0); h1 = Math.max(3, h1);
    runways.push({ a, b, width: Math.round(width), length: Math.round(L), heading: Math.round(h), ends, h0: +h0.toFixed(2), h1: +h1.toFixed(2), surface: r.surface || 'asphalt' });
  }
  // crossing runways must meet at one height: an airport whose ends differ by < 12 m becomes one flat level
  for (const r of runways) {
    const group = runways.filter((o) => Math.hypot((o.a[0] + o.b[0] - r.a[0] - r.b[0]) / 2, (o.a[1] + o.b[1] - r.a[1] - r.b[1]) / 2) < 4000);
    const hs = group.flatMap((o) => [o.h0, o.h1]).sort((x, y) => x - y);
    if (group.length > 1 && hs[hs.length - 1] - hs[0] < 12) r.level = hs[hs.length >> 1];
  }
  for (const r of runways) if (r.level != null) { r.h0 = r.h1 = +r.level.toFixed(2); delete r.level; }
  // runway profile at a point: projection onto the centreline, clamped to its ends
  const prof = (r, x, z) => {
    const dx = r.b[0] - r.a[0], dz = r.b[1] - r.a[1], L2 = dx * dx + dz * dz;
    const t = ((x - r.a[0]) * dx + (z - r.a[1]) * dz) / L2;
    const s = Math.min(1, Math.max(0, t));
    const px = r.a[0] + dx * s, pz = r.a[1] + dz * s;
    return { t, along: t * Math.sqrt(L2), across: Math.hypot(x - px, z - pz), y: r.h0 + (r.h1 - r.h0) * s };
  };
  const nearestRunway = (x, z) => {
    let best = null;
    for (const r of runways) { const p = prof(r, x, z); const d = Math.hypot(p.across, Math.max(0, -p.along, p.along - r.length)); if (!best || d < best.d) best = { r, p, d }; }
    return best;
  };
  const taxiways = [], aprons = [];
  for (const t of src.taxiways) {
    const n = nearestRunway(t.pts[0][0], t.pts[0][1]);
    if (!n || n.d > 2500) continue;
    taxiways.push({ pts: t.pts, width: Math.min(30, num(t.width, 18)), y: +n.p.y.toFixed(2) });
  }
  for (const a of src.aprons) {
    const n = nearestRunway(a.outer[0][0], a.outer[0][1]);
    if (!n || n.d > 2500) continue;
    aprons.push({ outer: a.outer, y: +n.p.y.toFixed(2), surface: a.surface || 'concrete' });
  }

  // level the terrain: target height and weight (1 under the paving, fading to 0 FADE metres out)
  const FADE = 60;
  const smooth = (d, full) => (d <= full ? 1 : d >= full + FADE ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * (d - full)) / FADE));
  const shapes = [];
  for (const r of runways) {
    const pad = r.width / 2 + 40 + FADE;
    const xs = [r.a[0], r.b[0]], zs = [r.a[1], r.b[1]];
    shapes.push({ box: [Math.min(...xs) - pad, Math.min(...zs) - pad, Math.max(...xs) + pad, Math.max(...zs) + pad],
      at: (x, z) => { const p = prof(r, x, z); const over = Math.max(0, -p.along - 60, p.along - r.length - 60); return { y: p.y, w: smooth(Math.hypot(Math.max(0, p.across - r.width / 2 - 40), over), 0) }; } });
  }
  const segDist = (x, z, [ax, az], [bx, bz]) => { const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1; const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2)); return Math.hypot(x - ax - dx * t, z - az - dz * t); };
  for (const t of taxiways) {
    const xs = t.pts.map((p) => p[0]), zs = t.pts.map((p) => p[1]), pad = t.width / 2 + 10 + FADE;
    shapes.push({ box: [Math.min(...xs) - pad, Math.min(...zs) - pad, Math.max(...xs) + pad, Math.max(...zs) + pad],
      at: (x, z) => { let d = Infinity; for (let i = 0; i < t.pts.length - 1; i++) d = Math.min(d, segDist(x, z, t.pts[i], t.pts[i + 1])); return { y: t.y, w: smooth(d, t.width / 2 + 10) }; } });
  }
  for (const a of aprons) {
    const xs = a.outer.map((p) => p[0]), zs = a.outer.map((p) => p[1]);
    shapes.push({ box: [Math.min(...xs) - FADE, Math.min(...zs) - FADE, Math.max(...xs) + FADE, Math.max(...zs) + FADE],
      at: (x, z) => {
        let inside = false, d = Infinity;
        for (let i = 0, j = a.outer.length - 1; i < a.outer.length; j = i++) {
          const [xi, zi] = a.outer[i], [xj, zj] = a.outer[j];
          if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
          d = Math.min(d, segDist(x, z, a.outer[i], a.outer[j]));
        }
        return { y: a.y, w: inside ? 1 : smooth(d, 0) };
      } });
  }
  const N = TILE / TERRAIN_STEP + 1, touched = new Map();
  for (const s of shapes) {
    for (let tz = Math.floor(s.box[1] / TILE); tz <= Math.floor(s.box[3] / TILE); tz++) for (let tx = Math.floor(s.box[0] / TILE); tx <= Math.floor(s.box[2] / TILE); tx++) {
      const key = `${tx}_${tz}`;
      if (!touched.has(key)) {
        // start from the raw DEM so running this twice gives the same result
        const raw = new Float32Array(N * N), acc = new Float32Array(N * N), wsum = new Float32Array(N * N);
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) raw[r * N + c] = height(tx * TILE + c * TERRAIN_STEP, tz * TILE + r * TERRAIN_STEP);
        touched.set(key, { raw, acc, wsum, tx, tz });
      }
      const t = touched.get(key);
      for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
        const x = tx * TILE + c * TERRAIN_STEP, z = tz * TILE + r * TERRAIN_STEP;
        if (x < s.box[0] || x > s.box[2] || z < s.box[1] || z > s.box[3]) continue;
        const { y, w } = s.at(x, z);
        if (w <= 0) continue;
        const i = r * N + c;
        // strongest shape wins (a runway beats the taxiway fade next to it)
        if (w > t.wsum[i]) { t.wsum[i] = w; t.acc[i] = y; }
      }
    }
  }
  for (const [key, t] of touched) {
    const h = new Int16Array(N * N);
    for (let i = 0; i < N * N; i++) h[i] = Math.round(Math.min(3270, t.raw[i] * (1 - t.wsum[i]) + t.acc[i] * t.wsum[i]) * 10);
    await writeFile(`${OUT}/terrain/${key}.bin`, Buffer.from(h.buffer));
  }

  // name each runway's airport: the nearest aerodrome
  // prefer real aerodromes (with an ICAO code) over stray mislabelled points
  const KNOWN = { OLBA: 'Beirut Rafic Hariri International Airport' }; // OSM's OLBA points are mislabelled
  for (const a of src.aerodromes) if (KNOWN[a.icao]) a.name = KNOWN[a.icao];
  const named = src.aerodromes.filter((a) => a.name && !/runway|stopway/i.test(a.name)).sort((p, q) => !!q.icao - !!p.icao);
  for (const r of runways) {
    const mx = (r.a[0] + r.b[0]) / 2, mz = (r.a[1] + r.b[1]) / 2;
    let best = null;
    for (const a of named) { const d = Math.hypot(a.c[0] - mx, a.c[1] - mz) - (a.icao ? 1500 : 0); if (!best || d < best.d) best = { a, d }; }
    if (best && best.d < 4000) { r.airport = best.a.name; r.icao = best.a.icao; }
  }
  await writeFile(`${OUT}/airports.json`, JSON.stringify({ runways, taxiways, aprons }));
  console.log(`airports: ${runways.length} runways, ${taxiways.length} taxiways, ${aprons.length} aprons; levelled ${touched.size} terrain tiles`);
  for (const r of runways) console.log(`  ${r.icao || '----'} ${(r.airport || '?').slice(0, 34).padEnd(34)} ${r.ends.join('/').padEnd(6)} ${r.length} x ${r.width} m, ${r.h0}-${r.h1} m`);
}

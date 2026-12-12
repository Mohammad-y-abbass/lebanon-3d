// OpenStreetMap elements -> buildings, roads, land-use areas and trees in local metres.
// Used by pipeline/country.mjs (build step) for every 2 km tile of Lebanon.
import { ORIGIN } from './config.mjs';
import { makeProjection } from './geo.mjs';
import { buildingHeight, seeded } from './heights.mjs';

const proj = makeProjection(ORIGIN);
const r2 = (v) => Math.round(v * 100) / 100;

// ---------- geometry helpers ----------

// Signed area in the east-north plane (north = -z). Positive = counter-clockwise seen from above.
function signedArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    a += x0 * -z1 - x1 * -z0;
  }
  return a / 2;
}
function centroid(ring) {
  let x = 0, z = 0;
  for (const p of ring) { x += p[0]; z += p[1]; }
  return [x / ring.length, z / ring.length];
}
function pointInRing([x, z], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
// Drop the closing duplicate and consecutive duplicates; enforce orientation.
function cleanRing(ring, ccw) {
  const out = [];
  for (const p of ring) {
    const q = out[out.length - 1];
    if (!q || Math.abs(q[0] - p[0]) > 0.01 || Math.abs(q[1] - p[1]) > 0.01) out.push([r2(p[0]), r2(p[1])]);
  }
  if (out.length > 1) {
    const a = out[0], b = out[out.length - 1];
    if (Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01) out.pop();
  }
  if (out.length < 3) return null;
  if (signedArea(out) > 0 !== ccw) out.reverse();
  return out;
}

// Join relation member ways (lists of node ids) into closed rings.
function assembleRings(wayNodeLists) {
  const pending = wayNodeLists.filter((w) => w && w.length > 1).map((w) => [...w]);
  const rings = [];
  while (pending.length) {
    let ring = pending.shift();
    let guard = 0;
    while (ring[0] !== ring[ring.length - 1] && guard++ < 1000) {
      const end = ring[ring.length - 1];
      const i = pending.findIndex((w) => w[0] === end || w[w.length - 1] === end);
      if (i < 0) break; // unclosed: incomplete data at the bbox edge
      const w = pending.splice(i, 1)[0];
      ring = ring.concat((w[0] === end ? w : w.reverse()).slice(1));
    }
    if (ring[0] === ring[ring.length - 1]) rings.push(ring);
  }
  return rings;
}

// ---------- classification ----------

const ROAD_WIDTH = {
  motorway: 16, trunk: 14, primary: 12, secondary: 10, tertiary: 8,
  motorway_link: 7, trunk_link: 7, primary_link: 7, secondary_link: 6.5, tertiary_link: 6,
  residential: 6, unclassified: 6, living_street: 5, service: 4, pedestrian: 6,
  track: 3, footway: 2.2, path: 1.8, cycleway: 2, steps: 2.2,
};
const SKIP_HIGHWAY = new Set(['proposed', 'construction', 'platform', 'bus_stop', 'elevator', 'corridor', 'abandoned']);

function areaKind(t) {
  if (t.natural === 'water' || t.waterway === 'riverbank' || t.landuse === 'reservoir' || t.leisure === 'swimming_pool') return 'water';
  if (['park', 'garden', 'playground'].includes(t.leisure)) return 'park';
  if (t.leisure === 'pitch' || t.leisure === 'stadium' || t.leisure === 'track') return 'pitch';
  if (['grass', 'meadow', 'village_green', 'recreation_ground'].includes(t.landuse) || t.natural === 'grassland') return 'grass';
  if (['forest', 'orchard'].includes(t.landuse) || ['wood', 'scrub'].includes(t.natural)) return 'trees';
  if (t.landuse === 'cemetery' || t.amenity === 'grave_yard') return 'cemetery';
  if (t.natural === 'sand' || t.natural === 'beach') return 'sand';
  if (t.amenity === 'parking') return 'parking';
  if (['construction', 'brownfield'].includes(t.landuse)) return 'dirt';
  if (['school', 'university', 'college', 'hospital'].includes(t.amenity)) return 'campus';
  return null; // residential / commercial landuse etc. just leave the default ground
}
const GREEN = new Set(['park', 'grass', 'trees', 'cemetery']);
const TREE_SPACING = { park: 9, trees: 6, cemetery: 12, grass: 18 };

// ---------- features ----------

/**
 * OSM elements -> { buildings, roads, areas, trees, stats } in local metres.
 * inArea([x,z]) decides which buildings belong here (by centroid); inTerrain([x,z]) clips roads, areas, trees.
 */
export function extractFeatures(osm, { inArea, inTerrain, treeSpacing = TREE_SPACING, maxTrees = Infinity, maxTreeArea = Infinity }) {
  const nodes = new Map(), ways = new Map(), rels = [];
  for (const e of osm.elements) {
    if (e.type === 'node') nodes.set(e.id, e);
    else if (e.type === 'way') ways.set(e.id, e);
    else if (e.type === 'relation') rels.push(e);
  }
  const xz = (id) => { const n = nodes.get(id); return n ? proj.toXZ(n.lat, n.lon) : null; };
  const ringXZ = (ids) => { const pts = ids.map(xz); return pts.includes(null) ? null : pts; };

  // Polygons: closed ways + multipolygon relations, as { id, tags, outer, holes } (possibly several outers).
  const polygons = [];
  for (const w of ways.values()) {
    if (!w.tags || w.nodes[0] !== w.nodes[w.nodes.length - 1]) continue;
    const ring = ringXZ(w.nodes);
    if (ring) polygons.push({ id: `w${w.id}`, tags: w.tags, outer: ring, holes: [] });
  }
  for (const r of rels) {
    if (r.tags?.type !== 'multipolygon') continue;
    const outerIds = r.members.filter((m) => m.type === 'way' && m.role !== 'inner').map((m) => ways.get(m.ref)?.nodes);
    const innerIds = r.members.filter((m) => m.type === 'way' && m.role === 'inner').map((m) => ways.get(m.ref)?.nodes);
    const outers = assembleRings(outerIds).map(ringXZ).filter(Boolean);
    const inners = assembleRings(innerIds).map(ringXZ).filter(Boolean);
    outers.forEach((outer, i) => {
      const holes = inners.filter((h) => pointInRing(h[0], outer));
      polygons.push({ id: `r${r.id}${outers.length > 1 ? '_' + i : ''}`, tags: r.tags, outer, holes });
    });
  }

  // Buildings
  const buildings = [];
  const stats = { tagged: 0, estimated: 0 };
  for (const p of polygons) {
    const t = p.tags;
    if (!(t.building || t['building:part'])) continue;
    if (t.building && ['no', 'construction', 'proposed', 'demolished', 'destroyed'].includes(t.building)) continue;
    const outer = cleanRing(p.outer, true);
    if (!outer || !inArea(centroid(outer))) continue;
    const holes = p.holes.map((h) => cleanRing(h, false)).filter(Boolean);
    const area = Math.abs(signedArea(outer)) - holes.reduce((s, h) => s + Math.abs(signedArea(h)), 0);
    if (area < 4) continue;
    const h = buildingHeight(t, p.id, area);
    stats[h.estimated ? 'estimated' : 'tagged']++;
    const b = {
      id: p.id,
      kind: t.building || 'part',
      levels: h.levels,
      height: r2(h.height),
      minHeight: r2(h.minHeight),
      estimated: h.estimated,
      outer,
    };
    if (holes.length) b.holes = holes;
    if (t.name) b.name = t['name:en'] || t.name;
    if (t.amenity) b.amenity = t.amenity;
    buildings.push(b);
  }

  const roads = [];
  for (const w of ways.values()) {
    const t = w.tags;
    if (!t?.highway || SKIP_HIGHWAY.has(t.highway) || t.area === 'yes' || t.tunnel === 'yes') continue;
    let width = parseFloat(t.width) || (parseFloat(t.lanes) ? parseFloat(t.lanes) * 3.3 : 0) || ROAD_WIDTH[t.highway] || 5;
    if (t.oneway === 'yes' && !t.width && !t.lanes) width *= 0.8;
    let seg = [];
    const flush = () => {
      if (seg.length > 1) roads.push({ id: `w${w.id}${roads.length}`, kind: t.highway, width: r2(width), name: t['name:en'] || t.name, bridge: t.bridge === 'yes' || undefined, pts: seg });
      seg = [];
    };
    for (const id of w.nodes) {
      const p = xz(id);
      if (p && inTerrain(p)) seg.push([r2(p[0]), r2(p[1])]);
      else flush();
    }
    flush();
  }

  // Ground areas + trees
  const areas = [];
  const trees = [];
  for (const p of polygons) {
    const kind = areaKind(p.tags);
    if (!kind || p.tags.building) continue;
    const outer = cleanRing(p.outer, true);
    if (!outer || !outer.some(inTerrain)) continue;
    const holes = p.holes.map((h) => cleanRing(h, false)).filter(Boolean);
    areas.push({ kind, outer, ...(holes.length ? { holes } : {}) });

    if (GREEN.has(kind)) {
      const sp = treeSpacing[kind];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (const [x, z] of outer) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
      if ((x1 - x0) * (z1 - z0) > maxTreeArea) continue; // big forests: the aerial photo shows them
      for (let x = x0; x < x1; x += sp) for (let z = z0; z < z1; z += sp) {
        const k = `${p.id}${Math.round(x)}_${Math.round(z)}`;
        const q = [x + (seeded(k, 1) - 0.5) * sp, z + (seeded(k, 2) - 0.5) * sp];
        if (seeded(k, 3) < 0.75 && pointInRing(q, outer) && !holes.some((h) => pointInRing(q, h)) && inTerrain(q)) trees.push([r2(q[0]), r2(q[1])]);
      }
    }
  }
  for (const n of nodes.values()) {
    if (n.tags?.natural === 'tree') {
      const p = proj.toXZ(n.lat, n.lon);
      if (inTerrain(p)) trees.push([r2(p[0]), r2(p[1])]);
    }
  }

  if (trees.length > maxTrees) trees.length = maxTrees;
  return { buildings, roads, areas, trees, stats };
}

"""Split the Geofabrik extract of Lebanon into the 8 km blocks `pipeline/country.mjs build` reads.

The public Overpass servers can't serve a whole country (they time out or are down), so instead:
    curl -L -o data/raw/lb/lebanon.osm.pbf https://download.geofabrik.de/asia/lebanon-latest.osm.pbf
    python3 pipeline/pbf_to_blocks.py data/raw/lb/lebanon.osm.pbf

Writes data/raw/lb/osm/<bx>_<bz>.json in Overpass JSON format (nodes with lat/lon, ways with node ids,
multipolygon relations with members), with the same tag filter as the Overpass query in country.mjs.
Needs pyosmium (pip install osmium). Grid constants must match country.mjs (ORIGIN, TILE, BLOCK).
"""
import json, math, os, sys
from collections import defaultdict
import osmium

ORIGIN_LAT, ORIGIN_LON = 33.8453, 35.5071
TILE, BLOCK, PAD = 2000, 4, 150
OUT = 'data/raw/lb/osm'

def m_per_deg_lat(lat):
    p = math.radians(lat)
    return 111132.92 - 559.82 * math.cos(2 * p) + 1.175 * math.cos(4 * p) - 0.0023 * math.cos(6 * p)
def m_per_deg_lon(lat):
    p = math.radians(lat)
    return 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p) + 0.118 * math.cos(5 * p)
MLAT, MLON = m_per_deg_lat(ORIGIN_LAT), m_per_deg_lon(ORIGIN_LAT)
def xz(lat, lon): return ((lon - ORIGIN_LON) * MLON, -(lat - ORIGIN_LAT) * MLAT)

AMENITY = {'parking', 'school', 'university', 'college', 'hospital', 'place_of_worship', 'marketplace', 'grave_yard'}
def way_wanted(t):
    return ('building' in t or 'highway' in t or 'landuse' in t or 'leisure' in t or 'natural' in t
            or t.get('amenity') in AMENITY or 'waterway' in t or t.get('man_made') in ('pier', 'breakwater'))
def rel_wanted(t):
    return t.get('type') == 'multipolygon' and ('building' in t or 'landuse' in t or 'leisure' in t or 'natural' in t)

def blocks_for(x0, z0, x1, z1):
    s = BLOCK * TILE
    for bz in range(math.floor((z0 - PAD) / s), math.floor((z1 + PAD) / s) + 1):
        for bx in range(math.floor((x0 - PAD) / s), math.floor((x1 + PAD) / s) + 1):
            yield f'{bx}_{bz}'

def main(path):
    # pass 1: which ways do wanted multipolygons need?
    rel_members = set()
    rels = []
    for o in osmium.FileProcessor(path, osmium.osm.RELATION):
        t = dict(o.tags)
        if rel_wanted(t):
            mem = [{'type': {'w': 'way', 'n': 'node', 'r': 'relation'}[m.type], 'ref': m.ref, 'role': m.role} for m in o.members]
            rels.append({'type': 'relation', 'id': o.id, 'tags': t, 'members': mem})
            rel_members.update(m['ref'] for m in mem if m['type'] == 'way')
    print(f'pass 1: {len(rels)} multipolygons, {len(rel_members)} member ways')

    # pass 2: ways (with node locations) and tree nodes
    blocks = defaultdict(lambda: {'nodes': {}, 'ways': [], 'rels': []})
    way_bbox = {}
    nw = nt = 0
    for o in osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY).with_locations():
        if o.is_node():
            if o.tags.get('natural') == 'tree' and o.location.valid():
                x, z = xz(o.location.lat, o.location.lon)
                for k in blocks_for(x, z, x, z):
                    blocks[k]['nodes'][o.id] = {'type': 'node', 'id': o.id, 'lat': o.location.lat, 'lon': o.location.lon, 'tags': {'natural': 'tree'}}
                nt += 1
            continue
        t = dict(o.tags)
        member = o.id in rel_members
        if not (way_wanted(t) or member):
            continue
        pts = [(n.ref, n.location.lat, n.location.lon) for n in o.nodes if n.location.valid()]
        if len(pts) < 2:
            continue
        xs, zs = zip(*(xz(la, lo) for _, la, lo in pts))
        bb = (min(xs), min(zs), max(xs), max(zs))
        if member:
            way_bbox[o.id] = (bb, [n.ref for n in o.nodes], pts, t)
        if not way_wanted(t):
            continue
        w = {'type': 'way', 'id': o.id, 'nodes': [n.ref for n in o.nodes], 'tags': t}
        for k in blocks_for(*bb):
            b = blocks[k]
            b['ways'].append(w)
            for ref, la, lo in pts:
                b['nodes'].setdefault(ref, {'type': 'node', 'id': ref, 'lat': la, 'lon': lo})
        nw += 1
    print(f'pass 2: {nw} ways, {nt} tree nodes')

    # relations go to every block their members touch, with their member ways
    for r in rels:
        mem = [way_bbox[m['ref']] for m in r['members'] if m['type'] == 'way' and m['ref'] in way_bbox]
        if not mem:
            continue
        x0 = min(m[0][0] for m in mem); z0 = min(m[0][1] for m in mem)
        x1 = max(m[0][2] for m in mem); z1 = max(m[0][3] for m in mem)
        for k in blocks_for(x0, z0, x1, z1):
            b = blocks[k]
            b['rels'].append(r)
            for m in r['members']:
                if m['type'] != 'way' or m['ref'] not in way_bbox:
                    continue
                _, refs, pts, t = way_bbox[m['ref']]
                b['ways'].append({'type': 'way', 'id': m['ref'], 'nodes': refs, 'tags': t})
                for ref, la, lo in pts:
                    b['nodes'].setdefault(ref, {'type': 'node', 'id': ref, 'lat': la, 'lon': lo})

    os.makedirs(OUT, exist_ok=True)
    for k, b in blocks.items():
        seen, ways = set(), []
        for w in b['ways']:
            if w['id'] not in seen:
                seen.add(w['id']); ways.append(w)
        seen_r, rels_b = set(), []
        for r in b['rels']:
            if r['id'] not in seen_r:
                seen_r.add(r['id']); rels_b.append(r)
        with open(f'{OUT}/{k}.json', 'w') as f:
            json.dump({'elements': list(b['nodes'].values()) + ways + rels_b}, f, separators=(',', ':'))
    print(f'wrote {len(blocks)} blocks to {OUT}/')

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'data/raw/lb/lebanon.osm.pbf')

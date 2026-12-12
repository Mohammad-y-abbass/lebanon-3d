"""Minimap data for the whole country (src/minimap.js), from the Geofabrik extract.

    python3 pipeline/map.py data/raw/lb/lebanon.osm.pbf

Writes public/data/lb/map.bin + map.json in the local frame (x east, z south, metres from the Dahye origin;
same projection as pbf_to_blocks.py):
  map.bin   roads as Int16 pairs in units of 4 m (+-131 km covers Lebanon), simplified to ~4 m,
            each road: [class, point count, x0, z0, x1, z1, ...] (all Int16)
  map.json  { roads: { count, classes }, places: [{ n, ar, k, x, z }], water: [[x, z, ...]] }
Road classes: 0 motorway/trunk, 1 primary, 2 secondary, 3 tertiary, 4 residential/unclassified/living street.
"""
import json, math, struct, sys
import osmium
from pbf_to_blocks import xz

CLASS = {
    'motorway': 0, 'motorway_link': 0, 'trunk': 0, 'trunk_link': 0,
    'primary': 1, 'primary_link': 1, 'secondary': 2, 'secondary_link': 2,
    'tertiary': 3, 'tertiary_link': 3, 'residential': 4, 'unclassified': 4, 'living_street': 4,
}
PLACES = {'city': 0, 'town': 1, 'suburb': 2, 'village': 3, 'neighbourhood': 4, 'quarter': 4, 'hamlet': 5}
Q = 4.0  # metres per Int16 unit


def simplify(pts, tol):
    """Douglas-Peucker."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts); keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, az = pts[a]; bx, bz = pts[b]
        dx, dz = bx - ax, bz - az; L = math.hypot(dx, dz) or 1e-9
        best, bi = 0, -1
        for i in range(a + 1, b):
            d = abs((pts[i][0] - ax) * dz - (pts[i][1] - az) * dx) / L
            if d > best: best, bi = d, i
        if best > tol:
            keep[bi] = True; stack += [(a, bi), (bi, b)]
    return [p for p, k in zip(pts, keep) if k]


def main(path):
    roads, places, water = [], [], []
    for o in osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY).with_locations():
        t = o.tags
        if o.is_node():
            k = t.get('place')
            if k in PLACES and o.location.valid():
                name = t.get('name:en') or t.get('name')
                if name:
                    x, z = xz(o.location.lat, o.location.lon)
                    places.append({'n': name, 'ar': t.get('name:ar'), 'k': PLACES[k], 'x': round(x), 'z': round(z)})
            continue
        c = CLASS.get(t.get('highway'))
        lake = t.get('natural') == 'water' or t.get('landuse') == 'reservoir'
        if c is None and not lake:
            continue
        try:
            pts = [xz(n.lat, n.lon) for n in o.nodes]
        except osmium.InvalidLocationError:
            continue
        if len(pts) < 2:
            continue
        if lake:
            if len(pts) > 3 and pts[0] == pts[-1]:
                s = simplify(pts, 10)
                if len(s) > 3:
                    water.append([round(v) for p in s for v in p])
            continue
        s = simplify(pts, 4 if c < 4 else 6)
        roads.append((c, [(round(x / Q), round(z / Q)) for x, z in s]))

    roads.sort(key=lambda r: -r[0])  # minor roads first, so the minimap draws major roads on top
    buf = bytearray()
    for c, pts in roads:
        buf += struct.pack('<2h', c, len(pts))
        for x, z in pts:
            buf += struct.pack('<2h', x, z)
    with open('public/data/lb/map.bin', 'wb') as f:
        f.write(buf)
    counts = [sum(1 for r in roads if r[0] == k) for k in range(5)]
    with open('public/data/lb/map.json', 'w') as f:
        json.dump({'q': Q, 'roads': {'count': len(roads), 'classes': counts}, 'places': places, 'water': water}, f, ensure_ascii=False)
    print(f'{len(roads)} roads {counts}, {len(places)} places, {len(water)} lakes, map.bin {len(buf) / 1e6:.1f} MB')


if __name__ == '__main__':
    main(sys.argv[1])

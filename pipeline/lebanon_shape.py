"""Lebanon's land outline for the loading screen (src/lebanonShape.js), from the Geofabrik extract.

    python3 pipeline/lebanon_shape.py data/raw/lb/lebanon.osm.pbf > src/lebanonShape.js

The national border (OSM relation 184843) runs out to sea around the territorial waters, so its sea side is
replaced by the coastline (natural=coastline ways, stitched). The result is simplified (Douglas-Peucker) to a
small SVG path, x east and y south, 100 units tall. Needs pyosmium. Data (c) OpenStreetMap contributors, ODbL.
"""
import bisect, json, math, sys
import osmium
from osmium import geom

LAT0 = math.radians(33.9)  # x scale: one degree of longitude is shorter than one of latitude here


class Reader(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.border, self.coast, self.f = None, [], geom.GeoJSONFactory()

    def area(self, a):
        if not a.from_way() and a.tags.get('admin_level') == '2' and a.tags.get('ISO3166-1') == 'LB':
            rings = json.loads(self.f.create_multipolygon(a))['coordinates']
            self.border = max((p[0] for p in rings), key=len)[:-1]

    def way(self, w):
        if w.tags.get('natural') == 'coastline':
            try: self.coast.append([(n.lon, n.lat) for n in w.nodes])
            except osmium.InvalidLocationError: pass


def stitch(ways):
    chains = [list(w) for w in ways if len(w) > 1]
    while True:
        starts = {c[0]: i for i, c in enumerate(chains)}
        for i, c in enumerate(chains):
            j = starts.get(c[-1])
            if j is not None and j != i:
                chains[i] = c + chains[j][1:]
                del chains[j]
                break
        else:
            return max(chains, key=len)


def simplify(pts, eps):
    keep, stack = {0, len(pts) - 1}, [(0, len(pts) - 1)]
    while stack:
        i0, i1 = stack.pop()
        (ax, ay), (bx, by) = pts[i0], pts[i1]
        L = math.hypot(bx - ax, by - ay) or 1e-12
        im, dm = -1, -1.0
        for k in range(i0 + 1, i1):
            d = abs((by - ay) * (pts[k][0] - ax) - (bx - ax) * (pts[k][1] - ay)) / L
            if d > dm: im, dm = k, d
        if dm > eps:
            keep.add(im); stack += [(i0, im), (im, i1)]
    return [pts[k] for k in sorted(keep)]


r = Reader()
r.apply_file(sys.argv[1], locations=True)
coast = stitch(r.coast)  # north to south
by_lat = sorted(coast, key=lambda p: p[1]); lats = [p[1] for p in by_lat]
def coast_lon(lat):
    i = bisect.bisect_left(lats, lat)
    return min(by_lat[max(0, i - 30):i + 30], key=lambda p: abs(p[1] - lat))[0]
# the border's land part: one arc from the southern coast round to the northern one
land = [p[0] > coast_lon(p[1]) + 0.002 for p in r.border]
s = land.index(False)
ring, land = r.border[s:] + r.border[:s], land[s:] + land[:s]
a, b = land.index(True), len(land) - 1 - land[::-1].index(True)
arc = ring[a:b + 1]
near = lambda p: min(range(len(coast)), key=lambda k: (coast[k][0] - p[0]) ** 2 + (coast[k][1] - p[1]) ** 2)
i0, i1 = near(arc[-1]), near(arc[0])
poly = arc + (coast[i0:i1 + 1] if i0 <= i1 else coast[i1:i0 + 1][::-1])

pts = simplify([(lon * math.cos(LAT0), -lat) for lon, lat in poly], 0.004)
x0, y0 = min(p[0] for p in pts), min(p[1] for p in pts)
sc = 100 / (max(p[1] for p in pts) - y0)
w = (max(p[0] for p in pts) - x0) * sc
path = 'M' + 'L'.join(f'{(x - x0) * sc:.1f} {(y - y0) * sc:.1f}' for x, y in pts) + 'Z'
print('// Lebanon\'s land outline for the loading screen: pipeline/lebanon_shape.py, from OpenStreetMap (ODbL):')
print('// the national border with its sea side replaced by the coastline. x east, y south, 100 units tall.')
print(f"export const LB_SHAPE = {{ w: {w:.1f}, h: 100, path: '{path}' }};")

"""Airports of Lebanon from the Geofabrik extract, for `node pipeline/country.mjs airports`.

    python3 pipeline/airports.py data/raw/lb/lebanon.osm.pbf

Writes data/raw/lb/airports_osm.json in the local frame (x east, z south, metres from the Dahye origin;
same projection as pbf_to_blocks.py): aerodromes (name, ICAO, centre), runways (designator, width,
surface, centreline or outline), taxiways (centreline, width) and aprons (outline).
"""
import json, sys
import osmium
from pbf_to_blocks import xz

def main(path):
    out = {'aerodromes': [], 'runways': [], 'taxiways': [], 'aprons': []}
    for o in osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY).with_locations():
        t = dict(o.tags)
        a = t.get('aeroway')
        if not a:
            continue
        if o.is_node():
            if a == 'aerodrome' and o.location.valid():
                out['aerodromes'].append({'name': t.get('name:en') or t.get('name'), 'icao': t.get('icao'), 'c': xz(o.location.lat, o.location.lon)})
            continue
        try:
            pts = [[round(v, 2) for v in xz(n.lat, n.lon)] for n in o.nodes]
        except osmium.InvalidLocationError:
            continue
        if len(pts) < 2:
            continue
        closed = pts[0] == pts[-1] and len(pts) > 3
        if a == 'aerodrome' and closed:
            cx = sum(p[0] for p in pts) / len(pts); cz = sum(p[1] for p in pts) / len(pts)
            out['aerodromes'].append({'name': t.get('name:en') or t.get('name'), 'icao': t.get('icao'), 'c': [cx, cz], 'outline': pts})
        elif a == 'runway':
            out['runways'].append({'id': o.id, 'ref': t.get('ref'), 'width': t.get('width'), 'surface': t.get('surface'), 'pts': pts, 'area': closed})
        elif a == 'taxiway':
            out['taxiways'].append({'id': o.id, 'width': t.get('width'), 'pts': pts})
        elif a == 'apron' and closed:
            out['aprons'].append({'id': o.id, 'surface': t.get('surface'), 'outer': pts})
    with open('data/raw/lb/airports_osm.json', 'w') as f:
        json.dump(out, f)
    print({k: len(v) for k, v in out.items()})
    for r in out['runways']:
        print('  runway', r['ref'], r['width'], r['surface'], 'area' if r['area'] else 'line', len(r['pts']), 'pts')

if __name__ == '__main__':
    main(sys.argv[1])

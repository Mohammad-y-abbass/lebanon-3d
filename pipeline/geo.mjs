// Lat/lon <-> local metres around a fixed origin. Mirrored in src/geo.js: keep them identical.
// East = +x, north = -z, up = +y. See docs/ARCHITECTURE.md.

const DEG = Math.PI / 180;

// WGS84 metres per degree (standard series expansion).
export function metersPerDegLat(lat) {
  const p = lat * DEG;
  return 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p) - 0.0023 * Math.cos(6 * p);
}
export function metersPerDegLon(lat) {
  const p = lat * DEG;
  return 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p);
}

export function makeProjection(origin) {
  const mLat = metersPerDegLat(origin.lat);
  const mLon = metersPerDegLon(origin.lat);
  return {
    toXZ(lat, lon) {
      return [(lon - origin.lon) * mLon, -(lat - origin.lat) * mLat];
    },
    toLatLon(x, z) {
      return [origin.lat - z / mLat, origin.lon + x / mLon];
    },
  };
}

// Web-mercator global pixel coordinates at a zoom level (256 px tiles).
export function lonToPx(lon, z) {
  return ((lon + 180) / 360) * 256 * 2 ** z;
}
export function latToPx(lat, z) {
  const s = Math.sin(lat * DEG);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 * 2 ** z;
}

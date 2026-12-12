// Shared configuration for the data pipeline.

export const ORIGIN = { lat: 33.8453, lon: 35.5071 }; // world origin: Dahye, south Beirut (OSM place=suburb "Dahieh")

// AWS Terrain Tiles (Terrarium encoding), no key needed. Zoom is set in country.mjs (TERRAIN_Z).
export const TERRAIN = {
  url: (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
};

// Tried in order. The main server is often over capacity.
export const OVERPASS_MIRRORS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

export const USER_AGENT = 'lebanon-3d-pipeline/0.1 (open-source 3D map of Lebanon)';

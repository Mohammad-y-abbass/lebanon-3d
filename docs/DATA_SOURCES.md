# Data sources

Everything is free and open. When you add a source, record its licence and attribution here and in the
on-screen credit line (`attrib` in `src/lebanon.js`).

## OpenStreetMap (buildings, roads, land use, coastline, airports, place names)

- **Source:** the [Geofabrik extract of Lebanon](https://download.geofabrik.de/asia/lebanon.html)
  (`pnpm lb:pbf`), split into 8 km blocks by `pipeline/pbf_to_blocks.py`. `pnpm lb:osm` can fetch the same
  blocks from Overpass instead (mirrors in `pipeline/config.mjs`), but the public servers often time out.
- **Licence:** ODbL. Attribution "© OpenStreetMap contributors", shown in the app.
- **Quirks:** most buildings in Lebanon have no `height` or `building:levels` tag and are just
  `building=yes`, so heights are estimated (`pipeline/heights.mjs`). OSM may still show buildings that no
  longer stand, or miss new ones. The app renders OSM as it is; fixes belong in OSM itself.

## Elevation

- **Source:** [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen), Terrarium
  encoding, zoom 13, no key. Mostly NASA SRTM (~30 m) around Lebanon.
- **Decode:** `height_m = R * 256 + G + B / 256 - 32768`.
- **Attribution:** [Mapzen terrain attribution](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).
- **Quirk:** 30 m data blurs sheer cliffs; `src/country/coastFix.js` restores the sea along Beirut's
  western cliffs using the OSM coastline.

## Satellite imagery (`src/satellite.js`)

- **Source:** Bing Maps aerial through [Cesium ion](https://cesium.com/ion/) (ion asset 2), with a free
  token in `VITE_CESIUM_ION_TOKEN`. The viewer asks ion for the Bing endpoint at startup.
- **Terms:** the Cesium ion community plan is non-commercial. Tiles are streamed at runtime only, never
  saved or baked. On-screen credit: "Imagery © Microsoft Bing, via Cesium ion".
- **Why Bing:** it is near-nadir over Beirut, so roofs sit on their OSM footprints; Google's 2D imagery
  leans and has long winter shadows.
- Optional: without a token the app runs with plain ground colours.

## Cessna 172P model (`public/models/c172p.glb`)

- **Source:** the [FlightGear c172p](https://github.com/c172p-team/c172p), converted to glTF.
- **Licence:** GPL-2.0. The repainted livery (`src/planeFx.js`) is applied at runtime.

## Surface textures (`public/textures/`)

- **Source:** [Poly Haven](https://polyhaven.com), downloaded by `pnpm data:textures` at 1k
  (`pipeline/fetch-textures.mjs` lists them).
- **Licence:** CC0, no attribution required.

## Facade and street kit (`public/models/kit/`)

- Modelled for this project in Blender (`blender/kit.py`); same licence as the code (MIT).

# Architecture

```
                 download (data/raw/)                    build (public/data/lb/)            view (src/)
AWS Terrain Tiles ──► terrain/13/x/y.png ─────────┐
Geofabrik extract ──► lb/lebanon.osm.pbf ─┬─► lb/osm/<bx>_<bz>.json ─┼─► country.mjs build ─► index.json, tiles/, terrain/,
                                          │                          │                        overview.bin, airports.json
                                          ├─► airports_osm.json ─────┘
                                          └─► map.py ────────────────────────────────────► map.bin, map.json
Poly Haven (CC0) ──────────────────────────────────────────────────────────────────────► public/textures/
Blender (blender/kit.py) ──────────────────────────────────────────────────────────────► public/models/kit/
Bing aerial (Cesium ion) ─────────────────────────── streamed at runtime, never stored ─► src/satellite.js
```

## Coordinate system

- One fixed **origin** for everything: 33.8453°N, 35.5071°E (Dahye, south Beirut; `ORIGIN` in
  `pipeline/config.mjs`).
- Local tangent plane, metres: **x east**, **y up** (metres above sea level), **z south** (north is −z).
  A Three.js camera with no rotation looks north.
- `pipeline/geo.mjs` and `src/geo.js` hold the projection and must stay identical. The Python scripts
  use the same formula (`xz()` in `pipeline/pbf_to_blocks.py`).
- The grid: **tiles** are 2 km squares, tile `(tx, tz)` covers `x ∈ [tx·2000, (tx+1)·2000)`, z likewise.
  A **block** is 4 × 4 tiles (8 km), the unit of the OSM download.

## Pipeline (`pipeline/`)

| File | What |
|------|------|
| `country.mjs` | Main build. `fetch-terrain`, `fetch-osm` (Overpass), `build`, `airports`. `--only=bx_bz,...` limits it to some blocks. |
| `fetch-pbf.mjs` | Downloads the Geofabrik extract of Lebanon. |
| `pbf_to_blocks.py` | Splits the extract into Overpass-format JSON per 8 km block (needs pyosmium). |
| `osm-features.mjs` | OSM elements → buildings, roads, land-use areas, trees in local metres. |
| `heights.mjs` | Building heights: tags first, then estimates (see below). |
| `settlement.mjs` | Town or village style per building, from building density and altitude. Villages get 2–3 storey stone houses with hip roofs. |
| `airports.py` + `airports.mjs` | Runways, taxiways and aprons; the build levels the terrain under them. |
| `map.py` | Roads, water and place names for the mini map. |
| `lebanon_shape.py` | The country outline for the loading screen (writes `src/lebanonShape.js`). |
| `fetch-textures.mjs` | CC0 textures from Poly Haven. |
| `config.mjs`, `geo.mjs`, `png.mjs` | Origin and endpoints, projection, a tiny PNG decoder for terrain tiles. |

### Building heights (`pipeline/heights.mjs`)

Most buildings in Lebanon have no height in OSM, so the estimate matters. Priority:

1. `height` / `building:height`
2. `building:levels` × 3.2 m plus a roof allowance
3. An estimate from the `building=*` kind and footprint area, with a seeded random from the OSM id so it is
   stable between runs: small footprints 1–5 floors, typical city residential 5–10 floors, large halls 1–3.

`settlement.mjs` then lowers estimated heights in villages.

### Output (`public/data/lb/`)

| File | Format |
|------|--------|
| `index.json` | Origin, tile size, grid extent, overview size, attribution, and per tile `{ t, max }` (has terrain, max height). |
| `tiles/<tx>_<tz>.json` | `{ buildings, roads, areas, trees }` for one tile. Buildings have `outer`/`holes` rings as `[x, z]` (cm precision), `height`, `levels`, `style`, `roof`. Roads have `kind`, `width`, `name`, `pts`. |
| `terrain/<tx>_<tz>.bin` | Heights for one tile on a 20 m grid. |
| `overview.bin` | Int16 heights for the whole country on a 200 m grid (far terrain, mini map). |
| `airports.json` | Runways (designators, thresholds, width, surface), taxiways, aprons. |
| `map.bin`, `map.json` | Mini map roads as Int16 pairs (4 m units) by class; places and water as JSON. |

## Viewer (`src/`)

`entry.js` shows a notice on phones and tablets; on desktop it loads `lebanon.js`, which sets up the
renderer, world, plane, UI and the frame loop.

| Module | What |
|--------|------|
| `country/world.js` | Streams the country around the camera: terrain tiles within 18 km (finer near the camera), full city tiles within ~2.6 km, far city blocks to 8 km. Looks ahead along the flight path. Builds meshes within `BUDGET_MS` per frame. |
| `country/cityWorker.js` | Web worker: building, road and street prop geometry for a tile as typed arrays. |
| `country/far.js` | Far city: every building as a plain block with a photo roof, one mesh per tile. |
| `country/streets.js` | Street lamps, cables and facade kit pieces per tile. |
| `country/airports.js` | Runway, taxiway and apron surfaces with ICAO markings. |
| `country/coastFix.js` | Cuts the sea back in where 20 m terrain smears Beirut's cliffs over the water. |
| `buildings.js` | Building geometry, procedural facade shader (floors, windows, shops), village houses. |
| `roads.js`, `ground.js`, `walls.js` | Road ribbons and sidewalks, land-use patches, street-canyon ambient occlusion from wall raycasts. |
| `street.js`, `kit.js` | Street prop placement; instanced rendering of kit pieces from `public/models/kit`. |
| `satellite.js` | Bing aerial through Cesium ion: a whole-country texture plus toroidal windows at z17–z19 around the camera, written straight into GPU textures. Off without a token. |
| `plane.js`, `planeFx.js`, `planeAudio.js` | Cessna 172P flight model, looks (livery, moving surfaces, crash), Web Audio sound (no files). |
| `sky.js`, `atmosphere.js`, `clouds.js`, `post.js` | Sun and sky, time of day and weather, raymarched clouds, post-processing (tone mapping, grade, SMAA). |
| `sea.js`, `boats.js`, `birds.js`, `fireworks.js`, `landmarks.js` | Water, boats, birds, holiday fireworks, Raouché rocks and the lighthouse. |
| `minimap.js`, `controls.js`, `loader.js` | Mini map and full map, on-screen controls, loading screen. |
| `lod.js`, `shaders.js`, `geo.js` | Distance culling per cell, shared GLSL, projection. |

### Performance rules

The target is an Intel integrated GPU. Merge static geometry per tile and cull by distance (draw calls in
the hundreds, not thousands); never keep a whole-country layer in one always-visible mesh; share
materials; keep the shadow map to a small box around the plane; do heavy JavaScript in the worker.
`?debug` shows draw calls and loaded tiles next to the fps counter.

## Facade and street kit (`blender/kit.py`, `pnpm kit`)

Hand-quality pieces instanced across the cities: `window_grille`, `railing`, `ac_unit`, `awning`,
`balcony_awning`, cars (`car_sedan`, `car_hatch`, `car_van`) and `street_lamp`, plus window, door and
shutter pieces. The source of truth is `public/models/kit/kit.blend`; `kit.py` creates it when missing
(`--rebuild` regenerates it, `--render` renders a contact sheet). `pnpm kit` exports `kit.json` +
`kit.bin`: per piece a nominal size and two LODs. Vertex record: position f32×3, normal i8×4, uv f32×2,
attrs u8×4 (baked AO, material id).

Modelling rules: X along the wall, Y into the wall, Z up, origin at the bottom centre of the opening on
the wall face (cars: X is the length, origin on the ground). Material ids: 0 frame, 1 glass, 2 sill,
3 shutter, 4 metal, 5 railing, 6 plastic, 7 dark, 8 fabric, 9 car paint, 10 lamp, 11 tail light. Colours
come from the viewer per instance (`KIT_GLSL` in `src/shaders.js`).

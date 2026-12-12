# Lebanon 3D: notes for Claude

All of Lebanon in the browser (Three.js), flown in a Cessna: terrain with streamed satellite imagery, and
procedural cities (buildings, roads, parked cars, lamps, cables), forests and airports built from free
open data. Open source (MIT).

Read before working on the project, and keep them current when decisions change:

- [README.md](README.md): features, controls, setup, data build, deploying
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): pipeline, coordinate system, data formats, viewer modules
- [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md): every dataset and asset, licences, quirks

## Commands

```bash
pnpm install
pnpm dev                 # http://localhost:5173  (?start=beirut|olba|..., ?quality=low, ?post=0, ?far=5000, ?debug)
pnpm data                # full data build (terrain, OSM, airports, map, textures) -> public/data/lb
pnpm build               # static site -> dist/
pnpm kit                 # Blender: export kit pieces (cars, lamps...) -> public/models/kit
```

## Ground rules

- Every world coordinate goes through `pipeline/geo.mjs` / `src/geo.js`. Never project lat/lon ad hoc.
- Raw downloads live in `data/raw/`, generated viewer data in `public/data/` and `public/textures/`:
  all gitignored and reproducible.
- Overpass is flaky: the default route is the Geofabrik extract (`pnpm lb:pbf && pnpm lb:blocks`).
- Target hardware: a laptop with an Intel integrated GPU. Anything per frame must stay cheap: merged
  geometry, few draw calls, heavy work in the city worker or spread over frames (BUDGET_MS in
  src/country/world.js).
- Realism is the goal. Don't settle for plain boxes where detail can be generated.
- Only add data or assets whose licence allows redistribution; record them in docs/DATA_SOURCES.md.

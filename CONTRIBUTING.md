# Contributing to Lebanon 3D

Thanks for helping. Bug reports, ideas, data fixes and pull requests are all welcome.

## Setting up

Follow "Getting started" in [README.md](README.md). The data build takes a while the first time;
`pnpm lb:build --only=<bx>_<bz>` rebuilds a single 8 km block while you work on the pipeline.

## Ground rules

- **One projection.** Every world coordinate goes through `pipeline/geo.mjs` (pipeline) or `src/geo.js`
  (viewer). Never convert lat/lon to metres ad hoc. The frame: origin in Dahye, x east, y up, z south.
- **Cheap per frame.** The target is a laptop with an integrated GPU. Merge geometry, keep draw calls in
  the hundreds, do heavy work in the city worker (`src/country/cityWorker.js`) or spread it over frames
  (`BUDGET_MS` in `src/country/world.js`).
- **Open data only.** New datasets and assets need a licence that allows redistribution (or, like the
  satellite imagery, are streamed and never stored). Record each one in `docs/DATA_SOURCES.md`.
- **Generated data is not committed.** `data/raw/`, `public/data/` and `public/textures/` are rebuilt by
  the pipeline.
- **Fix the map upstream.** If a building or road is wrong, fix it in [OpenStreetMap](https://www.openstreetmap.org)
  rather than patching it here; everyone benefits and the next build picks it up.

## Pull requests

- Keep each pull request to one change, and describe what you saw before and after (a screenshot helps
  for anything visual).
- Run `pnpm build` and fly around the area you touched before opening it. Check the browser console for
  errors and the fps counter in the top left.
- Code style: plain ES modules, two-space indent, single quotes, short comments that say why.

## Reporting a bug

Include the URL (with any `?` options), what you did, what you expected, your browser and GPU, and the
console output if there is an error.

# Lebanon 3D

All of Lebanon in your browser. Fly a Cessna 172 over the whole country, from Tyre to Tripoli and from
the Beirut coast to Baalbek. Terrain, cities, roads, airports and coastline are generated from free open
data, and satellite imagery streams in as you fly.

**[▶ Fly it now: lebanon-3d.pages.dev](https://lebanon-3d.pages.dev)** (desktop browser, keyboard and mouse)

![The Cessna over Dahye, with the Camille Chamoun Sports City stadium and the Beirut coast](docs/images/screenshot.jpg)

Built with [Three.js](https://threejs.org) and [Vite](https://vite.dev). Plain JavaScript, no framework.

## Features

- **The whole country** streamed in 2 km tiles around the plane, with terrain out to 18 km and city
  blocks out to 8 km.
- **Procedural cities** from OpenStreetMap: buildings with real or estimated heights, facades with
  windows, balconies, railings, AC units and awnings, roads and sidewalks, parked cars, street lamps
  and overhead cables. Villages get stone houses with tiled roofs.
- **Satellite imagery** (Bing aerial through Cesium ion) on the ground and on roofs, streamed at three
  zoom levels.
- **Flight model** for the Cessna 172P: lift, stall, drag, power-limited thrust, flaps, brakes, engine
  sound, chase and cockpit views.
- **Every runway in Lebanon**: start on any runway end and take off.
- **Living world**: time of day in Beirut, weather and 3D clouds, sea with waves, ships and fishing boats,
  birds, Raouché rocks and the Beirut lighthouse, and fireworks on holidays.
- **Mini map** and a full-screen map (`M`) with Arabic and English place names.

The app is for desktop computers (keyboard and mouse). Phones and tablets get a short notice.

## Controls

| Key | Action |
|-----|--------|
| `↑` / `↓` | Nose down / nose up |
| `←` / `→` | Roll left / right |
| `Q` / `E` | Rudder left / right |
| `Shift` / `Ctrl` | More / less power |
| `F` / `V` | Flaps down / up a step |
| `B` | Wheel brakes |
| `C` | Chase or cockpit view (hold the right mouse button and drag to look around) |
| `R` | Restart this flight |
| `1`–`9` | Fly to a place (Dahye, Beirut, Jounieh, Byblos, Qadisha, Baalbek, Saida, Tyre, Tripoli) |
| `0` | Start on the next runway, engine idling |
| `M` | Full-screen map |
| `N` | Sound on or off |
| `H` | Show or hide the on-screen controls |
| `,` / `.` | Clock back / forward an hour |
| `T` | Pause or resume the clock |
| `L` | Back to live Beirut time |
| `K` | Next weather (sunny, cloudy, rain, snow) |

URL options: `?start=beirut` (a place, or an airport ICAO code such as `?start=olba`), `?quality=low`,
`?post=0` (no post-processing), `?far=5000` (far city range in metres, `0` to turn off), `?dpr=1.5`,
`?debug` (draw calls and loaded tiles), `?time=18.5` (local hour), `?fast` (fast day),
`?weather=rain` (`sunny`, `cloudy`, `rain`, `snow`), `?fireworks`.

## Getting started

You need [Node.js](https://nodejs.org) 20 or newer, [pnpm](https://pnpm.io), and Python 3 with
[pyosmium](https://osmcode.org/pyosmium/) for the data build.

```bash
git clone https://github.com/Mohammad-y-abbass/lebanon-3d.git
cd lebanon-3d
pnpm install
python3 -m venv .venv && . .venv/bin/activate && pip install -r pipeline/requirements.txt
pnpm data        # download and build the country data (see below)
pnpm dev         # http://localhost:5173
```

### Satellite imagery (optional)

Copy `.env.example` to `.env.local` and add a free [Cesium ion](https://ion.cesium.com/tokens) token.
Without a token the app still runs, with plain ground colours. The Cesium ion community plan is for
non-commercial use only, and the token is visible in the browser, so restrict it to your domain.

### Building the data

`pnpm data` runs every step below in order. Each one can be re-run on its own, and the downloads are
cached in `data/raw/` (about 1 GB). The output goes to `public/data/lb/` (about 370 MB, 7,800 files).

| Step | What it does |
|------|--------------|
| `pnpm lb:terrain` | Elevation tiles for Lebanon (AWS Terrain Tiles) → `data/raw/terrain/` |
| `pnpm lb:pbf` | OpenStreetMap extract of Lebanon (Geofabrik, ~50 MB) → `data/raw/lb/lebanon.osm.pbf` |
| `pnpm lb:blocks` | Splits the extract into 8 km blocks → `data/raw/lb/osm/` |
| `pnpm lb:airports-raw` | Runways, taxiways and aprons from the extract → `data/raw/lb/airports_osm.json` |
| `pnpm lb:build` | Terrain, city tiles, overview and airports → `public/data/lb/` |
| `pnpm lb:map` | Roads and place names for the mini map → `public/data/lb/map.*` |
| `pnpm data:textures` | CC0 surface textures from Poly Haven → `public/textures/` |

`pnpm lb:osm` is an alternative to `lb:pbf` + `lb:blocks` that fetches the same blocks from Overpass.
The public Overpass servers are often overloaded, so the Geofabrik route is the default.

## Deploying

```bash
pnpm build              # static site in dist/ (includes public/data, ~400 MB)
pnpm preview            # check it locally
```

The live site runs on [Cloudflare Pages](https://pages.cloudflare.com) (free, no bandwidth limit, fits
the ~7,900 files):

```bash
npx wrangler login
npx wrangler pages deploy dist --project-name lebanon-3d
```

`dist/` is a plain static site, so any static host works (Netlify, Cloudflare R2 or Pages, an S3 bucket,
nginx). For a sub-path such as GitHub Pages, build with `BASE_PATH=/lebanon-3d/ pnpm build`. Set
`VITE_CESIUM_ION_TOKEN` in the build environment to get satellite imagery. Check your host's limits on
total size and file count before you upload.

## Project layout

```
src/            the viewer (entry.js → lebanon.js)
src/country/    streaming world, city worker, far city blocks, airports, street props
pipeline/       data download and build scripts (Node, plus Python for the OSM extract)
blender/        kit.py: builds the facade and street kit (windows, cars, lamps...) in Blender
public/models/  the Cessna model and the exported kit
docs/           architecture, data sources, roadmap
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it fits together.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Credits and licences

The code is under the [MIT licence](LICENSE). The data and assets keep their own licences:

- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL.
- Elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen), including NASA SRTM.
- Satellite imagery © Microsoft Bing, through [Cesium ion](https://cesium.com/ion/) (streamed, never stored).
- Cessna 172P model: [FlightGear c172p](https://github.com/c172p-team/c172p), GPL-2.0, converted to glTF
  (`public/models/c172p.glb`).
- Surface textures: [Poly Haven](https://polyhaven.com), CC0.

More detail in [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md).

// Download the Geofabrik OpenStreetMap extract of Lebanon -> data/raw/lb/lebanon.osm.pbf (~50 MB).
// The Python steps (pbf_to_blocks.py, airports.py, map.py) read it. Data (c) OpenStreetMap contributors, ODbL.
import { mkdir, writeFile } from 'node:fs/promises';
import { USER_AGENT } from './config.mjs';

const URL = 'https://download.geofabrik.de/asia/lebanon-latest.osm.pbf';
const OUT = 'data/raw/lb/lebanon.osm.pbf';

await mkdir('data/raw/lb', { recursive: true });
console.log(`Downloading ${URL}`);
const res = await fetch(URL, { headers: { 'User-Agent': USER_AGENT } });
if (!res.ok) throw new Error(`HTTP ${res.status} for ${URL}`);
const buf = Buffer.from(await res.arrayBuffer());
await writeFile(OUT, buf);
console.log(`Wrote ${OUT} (${(buf.length / 1e6).toFixed(1)} MB)`);

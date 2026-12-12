// Download the CC0 surface textures the viewer uses (Poly Haven, https://polyhaven.com, all CC0).
// Usage: node pipeline/fetch-textures.mjs   (pnpm data:textures)
// Output: public/textures/<id>_<map>.jpg (gitignored, reproducible). Skips files that already exist.
import { mkdir, writeFile, access } from 'node:fs/promises';
import { USER_AGENT } from './config.mjs';

// What each texture is for is documented in docs/ARCHITECTURE.md ("Textures").
export const TEXTURES = [
  { id: 'concrete_wall_003', maps: ['Diffuse', 'nor_gl'] }, // worn, painted, dirty plaster: main wall
  { id: 'plastered_wall', maps: ['Diffuse', 'nor_gl'] },    // rough discoloured render: second wall
  { id: 'concrete_floor_worn_001', maps: ['Diffuse', 'nor_gl'] }, // roofs
  { id: 'asphalt_02', maps: ['Diffuse'] }, // roads
  { id: 'square_concrete_pavers', maps: ['Diffuse'] }, // sidewalks (1.8 m)
  // country terrain detail up close (src/country/world.js), picked by the aerial photo's colour
  { id: 'aerial_grass_rock', maps: ['Diffuse', 'nor_gl'] }, // scrub and grass on rocky slopes
  { id: 'dry_ground_01', maps: ['Diffuse', 'nor_gl'] },     // bare dusty soil, fields, tracks
  { id: 'aerial_rocks_02', maps: ['Diffuse', 'nor_gl'] },   // limestone outcrops, high mountains
];
const RES = '1k';
const OUT = 'public/textures';

async function get(url, as) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return as === 'json' ? res.json() : Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= 3) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

export async function fetchTextures() {
  await mkdir(OUT, { recursive: true });
  for (const { id, maps } of TEXTURES) {
    const files = await get(`https://api.polyhaven.com/files/${id}`, 'json');
    for (const map of maps) {
      const path = `${OUT}/${id}_${map.toLowerCase()}.jpg`;
      try { await access(path); continue; } catch {}
      const entry = files[map]?.[RES]?.jpg;
      if (!entry) throw new Error(`${id}: no ${map} ${RES} jpg`);
      await writeFile(path, await get(entry.url));
      console.log(`  ${path} (${(entry.size / 1e3).toFixed(0)} kB)`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fetchTextures().catch((err) => { console.error(err.message); process.exit(1); });
}

// Distance culling per tile. Everything heavy is split into CELL-sized tiles; each tile is shown
// only while the camera is within its layer's range. Cheap enough to run every frame.

export const CELL = 250; // metres
// Distant buildings are drawn per BLOCK (BLOCK x BLOCK cells, one draw call) instead of per cell: on an
// integrated GPU each draw call costs about as much as thousands of triangles. Within SPLIT metres a block
// is drawn as its separate cells again, which is where per-cell shadows and roof props matter.
export const BLOCK = 2;
export const SPLIT = 300;

// How far each layer is drawn (metres from the camera to the nearest point of the tile).
export const RANGES = {
  buildings: 3000,
  roofProps: 450,
  roads: 700, // 3D road surfaces (whole 2 km tiles); beyond, the ground photo shows the roads
  shadows: 150, // cells this close cast real-time shadows (the sun's shadow map covers ~220 m around the plane)
};

export const cellKey = (x, z) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
export const blockKey = (key) => key.split(',').map((v) => Math.floor(Number(v) / BLOCK)).join(',');
const cellBounds = (key, size = CELL) => {
  const [i, j] = key.split(',').map(Number);
  return { minX: i * size, minZ: j * size, maxX: (i + 1) * size, maxZ: (j + 1) * size };
};
const dist2 = (b, cam) => {
  const dx = Math.max(b.minX - cam.x, 0, cam.x - b.maxX);
  const dz = Math.max(b.minZ - cam.z, 0, cam.z - b.maxZ);
  return dx * dx + dz * dz;
};

export class Lod {
  constructor() { this.items = []; }

  // shadow: cast shadows only while the camera is within RANGES.shadows of the cell
  // split: 'cell' (shown only while its block is within SPLIT) or 'block' (key is a block key; shown only
  // beyond SPLIT). Leave it out for items that ignore blocks.
  // key: a cell key, or bounds { minX, minZ, maxX, maxZ } directly
  add(object, key, range, shadow = false, split = null) {
    const bounds = typeof key === 'string' ? cellBounds(key, split === 'block' ? CELL * BLOCK : CELL) : key;
    const item = { object, range, shadow, cast: null, split, ...bounds };
    if (split === 'cell') item.block = cellBounds(blockKey(key), CELL * BLOCK);
    this.items.push(item);
    return item;
  }

  // Distance from the camera to the nearest point of a tile.
  static distance(item, cam) {
    const dx = Math.max(item.minX - cam.x, 0, cam.x - item.maxX);
    const dz = Math.max(item.minZ - cam.z, 0, cam.z - item.maxZ);
    return Math.hypot(dx, dz);
  }

  update(cam) {
    for (const it of this.items) {
      const d2 = dist2(it, cam);
      let show = d2 < it.range * it.range;
      if (it.split === 'block') show &&= d2 >= SPLIT * SPLIT;
      else if (it.split === 'cell') show &&= dist2(it.block, cam) < SPLIT * SPLIT;
      it.object.visible = show;
      if (it.shadow) {
        const cast = d2 < RANGES.shadows * RANGES.shadows;
        if (cast !== it.cast) { it.cast = cast; it.object.traverse((o) => { if (o.isMesh) o.castShadow = cast; }); }
      }
    }
  }
}

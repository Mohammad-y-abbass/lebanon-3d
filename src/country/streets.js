import * as THREE from 'three';
import { KitRenderer } from '../kit.js';
import { STREET_PIECES, placeLamps, placeWires } from '../street.js';
import { FACADE_PIECES } from '../buildings.js';

// Street props for the country view: street lamps, overhead cables, and the facade pieces
// (balcony railings, AC units, window grilles, awnings) placed by buildings.js
// (src/street.js, kit pieces from blender/kit.py), placed per city tile as world.js builds it and removed
// when the tile is dropped. One KitRenderer draws them all; each tile's props are split into 250 m cells
// that are handed to it only while the camera is near.

const CELL = 250;
const SHOW = 260; // metres from a cell's edge

export class CountryStreets {
  constructor(kitData) {
    this.renderer = new KitRenderer(kitData, STREET_PIECES, { hi: 45, lo: 180, shadows: true, name: 'street-props', step: 4 });
    // small pieces on the walls: invisible past ~110 m, and too many to cast shadows
    this.facade = new KitRenderer(kitData, FACADE_PIECES, { hi: 30, lo: 110, shadows: false, name: 'facade-props', step: 6 });
    this.group = new THREE.Group();
    this.group.name = 'streets';
    this.group.add(this.renderer.group, this.facade.group);
    this.wireMat = new THREE.LineBasicMaterial({ color: 0x141414, transparent: true, opacity: 0.85 });
    this.cells = new Map(); // "tileKey|i,j" -> { lamps, wires, shown, line }
    this.byTile = new Map(); // tileKey -> [cell keys]
    this.stats = { lamps: 0, wires: 0 };
  }

  add(tileKey, roads, terrain, walls) {
    if (!roads.length) return;
    this.addPlaced(tileKey, placeLamps(roads, terrain, walls), placeWires(roads, terrain, walls));
  }

  /** Props already placed (placeLamps / placeWires output, e.g. from cityWorker.js). */
  addPlaced(tileKey, lamps, wires, facade = new Map()) {
    const keys = new Set([...(lamps?.tiles.keys() || []), ...(wires?.tiles.keys() || []), ...facade.keys()]);
    const list = [];
    for (const k of keys) {
      const ck = `${tileKey}|${k}`;
      this.cells.set(ck, { k, lamps: lamps?.tiles.get(k), wires: wires?.tiles.get(k), facade: facade.get(k), shown: false });
      list.push(ck);
    }
    const t = { list, lamps: lamps?.lamps || 0, wires: wires?.spans || 0 };
    this.byTile.set(tileKey, t);
    this.stats.lamps += t.lamps; this.stats.wires += t.wires;
    this.last = null;
  }

  remove(tileKey) {
    const t = this.byTile.get(tileKey);
    if (!t) return;
    for (const ck of t.list) { this.hide(ck, this.cells.get(ck)); this.cells.delete(ck); }
    this.byTile.delete(tileKey);
    this.stats.lamps -= t.lamps; this.stats.wires -= t.wires;
  }

  show(ck, c) {
    c.shown = true;
    if (c.lamps) this.renderer.setTile(ck, c.lamps);
    if (c.facade) this.facade.setTile(ck, c.facade);
    if (c.wires) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(c.wires, 3));
      c.line = new THREE.LineSegments(g, this.wireMat);
      this.group.add(c.line);
    }
  }

  hide(ck, c) {
    if (!c?.shown) return;
    c.shown = false;
    if (c.lamps) this.renderer.setTile(ck, null);
    if (c.facade) this.facade.setTile(ck, null);
    if (c.line) { this.group.remove(c.line); c.line.geometry.dispose(); c.line = null; }
  }

  update(cam) {
    if (!this.last || this.last.distanceToSquared(cam) > 100) {
      this.last = cam.clone();
      for (const [ck, c] of this.cells) {
        const [i, j] = c.k.split(',').map(Number);
        const dx = Math.max(i * CELL - cam.x, 0, cam.x - (i + 1) * CELL);
        const dz = Math.max(j * CELL - cam.z, 0, cam.z - (j + 1) * CELL);
        const want = Math.hypot(dx, dz) < SHOW;
        if (want && !c.shown) this.show(ck, c);
        else if (!want && c.shown) this.hide(ck, c);
      }
    }
    this.renderer.update(cam);
    this.facade.update(cam);
  }
}

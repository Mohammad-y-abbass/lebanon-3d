import * as THREE from 'three';
import { NOISE_GLSL, KIT_GLSL, LIGHT_GLSL, patchMaterial } from './shaders.js';
import { ATMOS_GLSL, atmos } from './atmosphere.js';

// Kit pieces modelled in Blender (blender/kit.py -> public/models/kit/kit.bin), drawn instanced.
// The country view uses the street lamps (street.js, country/streets.js).
//
// Per instance: a matrix, a seed (colours) and an ambient light level.
// Two LODs: "hi" (bevelled, < HI_RANGE) and "lo" (no bevels, < LO_RANGE); callers can pass their own ranges.

export const HI_RANGE = 30;
export const LO_RANGE = 80;
const RECORD = 12; // floats per instance: piece, position xyz, then rotation, scale, seed and light (see update())

export async function loadKit() {
  const base = `${import.meta.env.BASE_URL}models/kit/`;
  try {
    const [meta, bin] = await Promise.all([
      fetch(base + 'kit.json').then((r) => (r.ok ? r.json() : null)),
      fetch(base + 'kit.bin').then((r) => (r.ok ? r.arrayBuffer() : null)),
    ]);
    if (!meta || !bin || meta.version !== 2) return null;
    return { meta, bin };
  } catch {
    return null;
  }
}

function pieceGeometry(bin, { offset, vertices: n }) {
  let off = offset;
  const take = (Type, count) => {
    const a = new Type(bin, off, count);
    off += count * Type.BYTES_PER_ELEMENT;
    return a;
  };
  const pos = take(Float32Array, n * 3);
  const nrm = take(Int8Array, n * 4);
  const uv = take(Float32Array, n * 2);
  const attrs = take(Uint8Array, n * 4);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(nrm, 4), 3, 0, true));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  const ib = new THREE.InterleavedBuffer(attrs, 4);
  g.setAttribute('aAO', new THREE.InterleavedBufferAttribute(ib, 1, 0, true));
  g.setAttribute('aMat', new THREE.InterleavedBufferAttribute(ib, 1, 1, false));
  g.computeBoundingSphere();
  return g;
}

function kitMaterial() {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0 });
  return patchMaterial(m, {
    key: 'kit-v4',
    uniforms: { ...atmos },
    vertex: {
      decl: 'attribute float aAO; attribute float aMat; attribute vec3 iLight; attribute float iSeed; varying float vAO; varying float vMat; varying vec3 vLight; varying float vSeed; varying vec2 vUv2; varying float vRnd; varying float vObjY;',
      replace: {
        '#include <begin_vertex>': `#include <begin_vertex>
          vAO = aAO; vMat = aMat; vLight = iLight; vSeed = iSeed; vUv2 = uv; vObjY = position.y;
          vec3 o = instanceMatrix[3].xyz;
          vRnd = fract(sin(dot(o, vec3(12.9898, 78.233, 37.719))) * 43758.5453); // per opening`,
      },
    },
    fragment: {
      decl: 'varying float vAO; varying float vMat; varying vec3 vLight; varying float vSeed; varying vec2 vUv2; varying float vRnd; varying float vObjY;\nvec3 kEmis = vec3(0.0);\n' + LIGHT_GLSL + NOISE_GLSL + ATMOS_GLSL + KIT_GLSL,
      replace: {
        '#include <color_fragment>': /* glsl */ `
          #include <color_fragment>
          float mat = floor(vMat + 0.5);
          float rough = 0.5, metal = 0.0, glass = 0.0;
          vec3 col;
          if (mat < 0.5) { col = frameColor(vSeed); rough = 0.35; metal = 0.5; }          // aluminium frame
          else if (mat < 1.5) {                                                           // glass, room behind
            col = vec3(0.045, 0.05, 0.055); rough = 0.06; glass = 1.0;
            if (vRnd > 0.55 && vRnd < 0.8) col = mix(vec3(0.62, 0.56, 0.46), vec3(0.8, 0.78, 0.72), fract(vRnd * 9.0)) * 0.45;
          }
          else if (mat < 2.5) { col = vec3(0.80, 0.77, 0.70) * (0.9 + 0.1 * vnoise(vUv2 * 9.0)); rough = 0.45; } // stone sill
          else if (mat < 3.5) { col = shutterColor(vSeed) * shutterRibs(vUv2.y); rough = 0.55; metal = 0.25; } // shutter
          else if (mat < 4.5) { col = vec3(0.10, 0.10, 0.10); rough = 0.6; metal = 0.3; } // painted steel
          else if (mat < 5.5) { col = railColor(vSeed); rough = 0.45; metal = 0.3; }      // balcony railing
          else if (mat < 6.5) { col = mix(vec3(0.86, 0.85, 0.81), vec3(0.80, 0.76, 0.64), vRnd * 0.6); rough = 0.5; } // AC casing, yellowed
          else if (mat < 7.5) { col = vec3(0.05, 0.05, 0.05); rough = 0.8; }               // fan opening, vents
          else if (mat < 8.5) { col = awningColor(vRnd, vUv2.x) * (0.85 + 0.15 * vnoise(vUv2 * 4.0)); rough = 0.95; } // fabric
          else if (mat < 9.5) { col = carColor(vSeed); rough = 0.3; metal = 0.15; }        // car paint
          else if (mat < 10.5) {                                                           // street lamp / headlight
            col = vec3(0.80, 0.80, 0.76); rough = 0.1;
            // the street lamp's diffuser (6.8 m up) glows sodium orange at night; parked cars' headlights stay off
            if (vObjY > 4.0) kEmis = vec3(1.0, 0.55, 0.18) * 8.0 * uNight;
          }
          else { col = vec3(0.50, 0.05, 0.04); rough = 0.15; }                              // tail light
          diffuseColor.rgb = srgb(col);
          diffuseColor.rgb *= 1.0 - 0.25 * uWet * (1.0 - glass);
        `,
        '#include <roughnessmap_fragment>': '#include <roughnessmap_fragment>\nroughnessFactor = rough;',
        '#include <metalnessmap_fragment>': '#include <metalnessmap_fragment>\nmetalnessFactor = metal;',
        '#include <emissivemap_fragment>': '#include <emissivemap_fragment>\ntotalEmissiveRadiance += kEmis;',
        // Ambient = the wall's baked light at this opening x the piece's own baked AO (replaces sky/hemi).
        '#include <aomap_fragment>': /* glsl */ `#include <aomap_fragment>
          reflectedLight.indirectDiffuse = diffuseColor.rgb * shadeLight(vLight) * vAO;
          float open_ = clamp(dot(vLight, vec3(0.333)) / 0.33, 0.0, 1.0);
          reflectedLight.indirectSpecular *= vAO * open_ * mix(vec3(1.0), vec3(0.62, 0.55, 0.46), glass);`,
      },
    },
  });
}

export class KitRenderer {
  // opts: hi / lo draw ranges in metres, shadows: cast real-time shadows from the hi LOD (cars do;
  // facade pieces don't), name.
  constructor({ meta, bin }, pieceNames, { hi = HI_RANGE, lo = LO_RANGE, shadows = false, name = 'facade-kit', step = 2 } = {}) {
    this.step2 = step * step; // re-pick instances after the camera moved this far
    this.hiRange = hi;
    this.loRange = lo;
    this.shadows = shadows;
    this.group = new THREE.Group();
    this.group.name = name;
    this.material = kitMaterial();
    this.pieceNames = pieceNames; // index in the instance records -> piece name (manifest kitPieces)
    this.meshes = { hi: [], lo: [] };
    for (const lod of ['hi', 'lo']) {
      for (const name of pieceNames) {
        const p = meta.pieces[name];
        const mesh = p ? this.makeMesh(pieceGeometry(bin, p[lod]), 256, lod) : null;
        if (mesh) {
          mesh.name = `kit ${name} ${lod}`;
          this.group.add(mesh);
        }
        this.meshes[lod].push(mesh);
      }
    }
    this.tiles = new Map(); // key -> Float32Array of records
    this.last = new THREE.Vector3(1e9, 0, 0);
    this.dirty = false;
    this.stats = { hi: 0, lo: 0 };
  }

  makeMesh(geometry, capacity, lod) {
    const mesh = new THREE.InstancedMesh(geometry, this.material, capacity);
    mesh.geometry.setAttribute('iLight', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3));
    mesh.geometry.setAttribute('iSeed', new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1));
    mesh.count = 0;
    // No shadow casting: the wall reveals already cast the opening's shadow, and the
    // pieces sit in it (measured: casting cost 3 ms/frame for ~1700 instances).
    mesh.castShadow = this.shadows && lod === 'hi';
    mesh.userData.lod = lod;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false; // instances are spread out; we cull by distance ourselves
    return mesh;
  }

  grow(lod, i, need) {
    const old = this.meshes[lod][i];
    let cap = old.instanceMatrix.count;
    if (need <= cap) return old;
    while (cap < need) cap *= 2;
    const mesh = this.makeMesh(old.geometry.clone(), cap, lod);
    mesh.name = old.name;
    this.group.remove(old);
    old.dispose();
    this.group.add(mesh);
    this.meshes[lod][i] = mesh;
    return mesh;
  }

  setTile(key, records) {
    if (records) this.tiles.set(key, records);
    else this.tiles.delete(key);
    this.dirty = true;
  }

  // Re-pick which instances are drawn, and at which LOD, when the camera has moved a bit.
  update(cam) {
    if (!this.dirty && this.last.distanceToSquared(cam) < this.step2) return;
    this.dirty = false;
    this.last.copy(cam);
    const counts = { hi: new Array(this.pieceNames.length).fill(0), lo: new Array(this.pieceNames.length).fill(0) };
    const picks = { hi: [], lo: [] };
    for (let i = 0; i < this.pieceNames.length; i++) { picks.hi.push([]); picks.lo.push([]); }
    const hi2 = this.hiRange * this.hiRange, lo2 = this.loRange * this.loRange;
    for (const rec of this.tiles.values()) {
      for (let o = 0; o < rec.length; o += RECORD) {
        const dx = rec[o + 1] - cam.x, dy = rec[o + 2] - cam.y, dz = rec[o + 3] - cam.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > lo2) continue;
        const lod = d2 < hi2 ? 'hi' : 'lo';
        picks[lod][rec[o]].push(rec, o);
      }
    }
    const m = new THREE.Matrix4();
    for (const lod of ['hi', 'lo']) {
      for (let i = 0; i < this.pieceNames.length; i++) {
        if (!this.meshes[lod][i]) continue;
        const list = picks[lod][i];
        const n = list.length / 2;
        const mesh = this.grow(lod, i, n);
        const light = mesh.geometry.getAttribute('iLight');
        const seed = mesh.geometry.getAttribute('iSeed');
        for (let k = 0; k < n; k++) {
          const rec = list[2 * k], o = list[2 * k + 1];
          const nx = rec[o + 4], nz = rec[o + 5], sx = rec[o + 6], sy = rec[o + 7];
          // columns: along the wall (t = (nz, 0, -nx)), up, out of the wall (n), position
          m.set(nz * sx, 0, nx, rec[o + 1],
                0, sy, 0, rec[o + 2],
                -nx * sx, 0, nz, rec[o + 3],
                0, 0, 0, 1);
          mesh.setMatrixAt(k, m);
          light.array[k * 3] = rec[o + 9];
          light.array[k * 3 + 1] = rec[o + 10];
          light.array[k * 3 + 2] = rec[o + 11];
          seed.array[k] = rec[o + 8];
        }
        mesh.count = n;
        counts[lod][i] = n;
        mesh.instanceMatrix.needsUpdate = true;
        light.needsUpdate = true;
        seed.needsUpdate = true;
      }
    }
    this.stats.hi = counts.hi.reduce((a, b) => a + b, 0);
    this.stats.lo = counts.lo.reduce((a, b) => a + b, 0);
  }
}

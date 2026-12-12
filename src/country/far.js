// Far ring of a city tile (world.js, FAR_R): every building as a plain block, roofs coloured from the same
// satellite photo as the ground under them, walls in the building's plaster colour with a faint floor and
// window pattern. One merged mesh per tile, no shadows: cheap enough to keep 3-8 km of city on screen.
// farData() runs in the city worker; farMesh() wraps its arrays on the main thread.
import * as THREE from 'three';
import { patchMaterial, NOISE_GLSL, KIT_GLSL, FACADE_GLSL } from '../shaders.js';
import { facadeInfo } from '../buildings.js';
import { ATMOS_GLSL, atmos } from '../atmosphere.js';

const MIN_AREA = 35; // m²: sheds and kiosks don't show from kilometres away

function area(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) { const [x0, z0] = ring[i], [x1, z1] = ring[(i + 1) % n]; a += x0 * z1 - x1 * z0; }
  return a / 2;
}

/** Plain blocks for a tile's buildings: { pos, nrm, info, wall } typed arrays (info: facadeInfo + kind per vertex;
 *  wall: along-wall metres, height). The shader draws the same facades as the near buildings see from afar. */
export function farData(buildings, terrain) {
  const pos = [], nrm = [], info = [], wall = [];
  const v = (x, y, z, nx, ny, nz, c, u, h) => { pos.push(x, y, z); nrm.push(nx, ny, nz); info.push(...c); wall.push(u, h); };
  for (const b of buildings) {
    const outer = b.outer;
    const a = area(outer);
    if (Math.abs(a) < MIN_AREA || outer.length < 3) continue;
    let base = Infinity;
    for (const [x, z] of outer) base = Math.min(base, terrain.heightAt(x, z));
    const top = base + b.height, bottom = b.minHeight > 0 ? base + b.minHeight : base - 1;
    const f = facadeInfo(b);
    const c = [f.info[0], f.info[1], f.info[2], b.height, f.kind];
    // walls: outward normals whatever the ring's winding
    const s = a > 0 ? 1 : -1;
    let u = 0;
    for (let i = 0, n = outer.length; i < n; i++) {
      const [x0, z0] = outer[i], [x1, z1] = outer[(i + 1) % n];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.01) continue;
      const nx = (-(z1 - z0) / len) * s, nz = ((x1 - x0) / len) * s;
      const h0 = bottom - base, h1 = top - base;
      // two triangles, wound so the outside faces out
      const A = [x0, bottom, z0, u, h0], B = [x1, bottom, z1, u + len, h0], C = [x1, top, z1, u + len, h1], D = [x0, top, z0, u, h1];
      const quad = s > 0 ? [A, B, C, A, C, D] : [A, C, B, A, D, C];
      for (const p of quad) v(p[0], p[1], p[2], nx, 0, nz, c, p[3], p[4]);
      u += len;
    }
    // roof: triangulated footprint (holes ignored: courtyards are small from far away)
    const contour = outer.map(([x, z]) => new THREE.Vector2(x, z));
    let tris;
    try { tris = THREE.ShapeUtils.triangulateShape(contour, []); } catch { continue; }
    for (const t of tris) {
      const o = THREE.ShapeUtils.isClockWise(contour) ? [t[0], t[2], t[1]] : [t[0], t[1], t[2]];
      for (const k of o) v(outer[k][0], top, outer[k][1], 0, 1, 0, c, 0, -1);
    }
  }
  return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), info: new Float32Array(info), wall: new Float32Array(wall) };
}

/**
 * @param d     farData() output
 * @param photo { tex, x0, z0, T, uv: [ua, va, ub, vb] } the ground photo of the tile (world.js terrain entry):
 *              roofs read it, with the same haze correction as the terrain shader
 */
export function farMesh(d, photo) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(d.nrm, 3));
  // info: floor height, seed, ground floor height, total height, kind
  const ib = new THREE.InterleavedBuffer(d.info, 5);
  g.setAttribute('aInfo', new THREE.InterleavedBufferAttribute(ib, 4, 0));
  g.setAttribute('aKind', new THREE.InterleavedBufferAttribute(ib, 1, 4));
  g.setAttribute('aWall', new THREE.BufferAttribute(d.wall, 2));
  g.computeBoundingSphere();
  const mesh = new THREE.Mesh(g, farMaterial());
  mesh.name = 'far buildings';
  mesh.receiveShadow = true;
  setPhoto(mesh, photo);
  return mesh;
}

/** Point the roofs at a (new) ground photo, e.g. when the terrain tile changes its level of detail. */
export function setPhoto(mesh, photo) {
  const u = mesh.material.userData.u;
  u.uPhoto.value = photo?.tex || null;
  u.uHasPhoto.value = photo?.tex ? 1 : 0;
  if (photo) { u.uO.value.set(photo.x0, photo.z0); u.uSize.value = photo.T; u.uUv.value.set(...photo.uv); }
}

function farMaterial() {
  const u = {
    uPhoto: { value: null }, uHasPhoto: { value: 0 }, uO: { value: new THREE.Vector2() }, uSize: { value: 2000 },
    uUv: { value: new THREE.Vector4(0, 0, 1, 1) }, ...atmos,
  };
  const m = new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0 });
  m.userData.u = u;
  return patchMaterial(m, {
    key: 'far-buildings-v4',
    uniforms: u,
    vertex: {
      decl: 'attribute vec2 aWall; attribute vec4 aInfo; attribute float aKind; varying vec2 vWall; varying vec3 vFPos; varying float vUp; varying vec3 vFN; varying vec4 vInfo; varying float vKind;',
      replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvWall = aWall; vFPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vUp = normal.y; vFN = normal; vInfo = aInfo; vKind = aKind;' },
    },
    fragment: {
      decl: 'varying vec2 vWall; varying vec3 vFPos; varying float vUp; varying vec3 vFN; varying vec4 vInfo; varying float vKind; uniform sampler2D uPhoto; uniform float uHasPhoto; uniform vec2 uO; uniform float uSize; uniform vec4 uUv;\nvec3 fEmis = vec3(0.0);\n' + NOISE_GLSL + ATMOS_GLSL + KIT_GLSL + FACADE_GLSL,
      replace: {
        '#include <color_fragment>': `#include <color_fragment>
          float fp = length(fwidth(vWall)); // metres per pixel on the wall (outside any branch: derivatives)
          if (vUp > 0.5) {
            // roof: the photo pixel under it (uv is linear over a 2 km tile to a few cm)
            vec3 roof = vec3(0.36, 0.35, 0.33);
            if (uHasPhoto > 0.5) {
              vec2 f = (vFPos.xz - uO) / uSize;
              roof = texture2D(uPhoto, vec2(mix(uUv.x, uUv.z, f.x), mix(uUv.y, uUv.w, f.y))).rgb;
              vec3 c = max(roof - vec3(0.004, 0.006, 0.014), 0.0) * vec3(1.1, 1.03, 0.86);
              float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
              roof = max(mix(vec3(y), c, 1.25), 0.0);
              // the far photo is blurry (z14, 10 m/px) and mixes in the street and trees next to the roof:
              // pull it a little towards roof concrete
              roof = mix(roof, vec3(0.30, 0.29, 0.27), 0.3);
            }
            diffuseColor.rgb = roof;
          } else {
            // walls: the near facades' colours and openings, box-filtered (shaders.js facadeFar)
            float floorH = vInfo.x, seed = vInfo.y, gf = vInfo.z, H = vInfo.w, v = vWall.y;
            vec3 wall = wallBase(seed) * mix(0.8, 1.0, smoothstep(0.0, 1.4, v));
            vec3 c = wall;
            vec3 Nw = normalize(vec3(vFN.x, 0.0, vFN.z));
            float cosV = abs(dot(normalize(cameraPosition - vFPos), Nw));
            if (vKind < 0.5 && v > 0.0 && v < H - 1.2) c = facadeFar(wall, vWall.x, v, seed, floorH, gf, fp, cosV, -1.0, fEmis);
            if (v > H - 0.15) c *= 0.82; // parapet cap
            diffuseColor.rgb = srgb(c);
          }
          diffuseColor.rgb *= 1.0 - cloudShadow(vFPos);
          diffuseColor.rgb *= 1.0 - 0.3 * uWet;
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.88, 0.92), snowAt(vFPos, vUp));`,
        '#include <emissivemap_fragment>': '#include <emissivemap_fragment>\ntotalEmissiveRadiance += fEmis;',
      },
    },
  });
}

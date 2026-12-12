import * as THREE from 'three';
import { MarchingCubes } from 'three/addons/objects/MarchingCubes.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

// Hand-built landmarks at their real positions.
//
// Raouché (Pigeon) Rocks: two limestone sea stacks off Beirut's westernmost tip, 60 m and 40 m tall
// (Wikipedia), the larger with a natural arch boats sail through, plus a small rock beside it. Footprints are
// the islets in OpenStreetMap's coastline. Each rock is sculpted as a distance field (the footprint pushed up
// into sheer cliffs, a wave-cut notch at the waterline, horizontal bedding ridges, weathering noise, a domed
// scrubby top, the arch carved through) and turned into a mesh with marching cubes once at load. Colour is
// baked per vertex: pale buff limestone with grey weathered crust, a dark wet band at the waterline, green
// scrub on the flatter parts of the top.
//
// Beirut Lighthouse (Manara, 2003): OSM node at Ras Beirut on the Corniche; ~50 m round concrete tower on a
// square two-storey base, painted in red and white bands (from 2018), light-blue collar under a white
// observation room and lantern, radar mast on top (lighthouse directory photo, 2021). Light 52 m above sea,
// two white flashes every 10 s (Fl(2) 10s: 0.1 + 2.4 + 0.1 + 7.4): two beams 90 degrees apart turning once
// every 10 s, so each sweep past you is one flash; the beams show in the night haze.

const D = Math.PI / 180;
const LIGHTHOUSE = [33.900039, 35.469838];

// OSM coastline islets (lat, lon)
const ROCKS = [
  { name: 'main', H: 60, arch: true, pts: [[33.889595, 35.470102], [33.889585, 35.470178], [33.889622, 35.470259], [33.889612, 35.470312], [33.889551, 35.470379], [33.889552, 35.470496], [33.88966, 35.470613], [33.889726, 35.470682], [33.889784, 35.470719], [33.889834, 35.470549], [33.889855, 35.470428], [33.889933, 35.470265], [33.889963, 35.470158], [33.889897, 35.469994], [33.889816, 35.470049], [33.889813, 35.47011], [33.889787, 35.470128], [33.889775, 35.470152], [33.889754, 35.470167], [33.889703, 35.470174], [33.889731, 35.47009], [33.889689, 35.470071]] },
  { name: 'north', H: 40, pts: [[33.890316, 35.469803], [33.890261, 35.469731], [33.890184, 35.469711], [33.890124, 35.469778], [33.890123, 35.469861], [33.89015, 35.470014], [33.890122, 35.470148], [33.890136, 35.470215], [33.890116, 35.470369], [33.890164, 35.470429], [33.890185, 35.470449], [33.890205, 35.470442], [33.890252, 35.470287], [33.89028, 35.470116], [33.890324, 35.469904]] },
  { name: 'small', H: 9, pts: [[33.889825, 35.46987], [33.889827, 35.469976], [33.889852, 35.469978], [33.889892, 35.469945], [33.889912, 35.469854], [33.889881, 35.469809], [33.889847, 35.469793]] },
];

// --- small noise library (JS) ---
const fract = (x) => x - Math.floor(x);
const hash3 = (x, y, z) => fract(Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453);
function vnoise3(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const l = (a, b, t) => a + (b - a) * t;
  return l(l(l(hash3(ix, iy, iz), hash3(ix + 1, iy, iz), fx), l(hash3(ix, iy + 1, iz), hash3(ix + 1, iy + 1, iz), fx), fy),
    l(l(hash3(ix, iy, iz + 1), hash3(ix + 1, iy, iz + 1), fx), l(hash3(ix, iy + 1, iz + 1), hash3(ix + 1, iy + 1, iz + 1), fx), fy), fz);
}
function fbm3(x, y, z, o = 4) {
  let v = 0, a = 0.5;
  for (let i = 0; i < o; i++) { v += a * (vnoise3(x, y, z) * 2 - 1); x = x * 2.03 + 5.1; y = y * 2.03 + 1.7; z = z * 2.03 + 9.3; a *= 0.5; }
  return v;
}
// signed distance to a polygon (negative inside), 2D
function sdPoly(px, pz, P) {
  let d = Infinity, s = 1;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [ax, az] = P[j], [bx, bz] = P[i];
    const ex = bx - ax, ez = bz - az, wx = px - ax, wz = pz - az;
    const t = Math.max(0, Math.min(1, (wx * ex + wz * ez) / (ex * ex + ez * ez)));
    const dx = wx - ex * t, dz = wz - ez * t;
    d = Math.min(d, dx * dx + dz * dz);
    const c1 = pz >= az, c2 = pz < bz, c3 = ex * wz > ez * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
  }
  return s * Math.sqrt(d);
}

function rockMesh(rock, proj, material) {
  // footprint in local metres around its centre
  const xz = rock.pts.map(([la, lo]) => proj.toXZ(la, lo));
  const cx = xz.reduce((a, p) => a + p[0], 0) / xz.length, cz = xz.reduce((a, p) => a + p[1], 0) / xz.length;
  const P = xz.map(([x, z]) => [x - cx, z - cz]);
  let ext = 0; for (const [x, z] of P) ext = Math.max(ext, Math.abs(x), Math.abs(z));
  const H = rock.H, BOT = -8;
  const S = Math.max(ext * 2 + 16, H - BOT + 8);   // cube side, metres
  const res = Math.min(96, Math.max(32, Math.round(S / 0.9)));
  const seed = rock.H * 0.37;
  // the arch: an elliptical tunnel across the rock's narrow width, in its western half
  let ax = 0;
  if (rock.arch) { let minX = Infinity; for (const [x] of P) minX = Math.min(minX, x); ax = minX * 0.42; }
  const sdf = (x, y, z) => {
    const sd2 = sdPoly(x, z, P);
    const h = Math.max(0, Math.min(1, y / H));
    // cliffs: slight taper to the top, a notch cut by the waves at the waterline, bedding ridges
    let inset = Math.pow(h, 1.5) * Math.min(8, ext * 0.22) + 1.8 * Math.exp(-((y - 0.8) ** 2) / 3.5) - 0.7 * Math.sin(y * 0.75 + fbm3(x * 0.05, y * 0.05, z * 0.05) * 3);
    // sea-stack walls: vertical buttresses and flutes (noise stretched upright), big bulges and hollows
    inset -= fbm3(x * 0.08 + seed, y * 0.014, z * 0.08) * 5.5 + fbm3(x * 0.03, y * 0.03 + seed, z * 0.03) * 4;
    let d = sd2 + inset;
    // ragged top, falling away towards the edges
    const inside = Math.max(0, Math.min(1, -sd2 / Math.max(6, ext * 0.45)));
    const top = H - (1 - inside) * Math.min(16, H * 0.32) + fbm3(x * 0.05 + seed, 0, z * 0.05) * 7 + fbm3(x * 0.2, 3, z * 0.2) * 2;
    d = Math.max(d, y - top);
    d = Math.max(d, BOT - y);
    // weathering: lumps, ledges along the bedding, small roughness
    d += fbm3(x * 0.06 + seed, y * 0.06, z * 0.06) * 2.4 + fbm3(x * 0.25, y * 0.4, z * 0.25, 3) * 1.1;
    if (rock.arch) {
      const ew = 11, eh = 26, ex2 = (x - ax) / ew, ey = (y + 3) / eh;
      const arch = (Math.sqrt(ex2 * ex2 + ey * ey) - 1) * Math.min(ew, eh) + fbm3(x * 0.2, y * 0.2, z * 0.2, 2) * 1.2;
      d = Math.max(d, -arch);
    }
    return d;
  };
  const mc = new MarchingCubes(res, material, false, false, 200000);
  mc.isolation = 0;
  const f = mc.field, half = S / 2, yMid = (H + BOT) / 2;
  for (let k = 0; k < res; k++) for (let j = 0; j < res; j++) for (let i = 0; i < res; i++) {
    const x = (i / (res - 1) - 0.5) * S, y = yMid + (j / (res - 1) - 0.5) * S, z = (k / (res - 1) - 0.5) * S;
    f[i + j * res + k * res * res] = -sdf(x, y, z);
  }
  mc.update();
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(mc.positionArray.slice(0, mc.count * 3), 3));
  g = mergeVertices(g, 1e-4);
  // marching cubes space is -1..1 across the cube
  g.scale(half, half, half);
  g.translate(0, yMid, 0);
  g.computeVertexNormals();
  // colour: limestone buff with grey crust, rust stains, dark wet band at the water, scrub on the flat top
  const pos = g.attributes.position, nrm = g.attributes.normal, col = new Float32Array(pos.count * 3);
  const c = new THREE.Color(), buff = new THREE.Color(0xb3a283), cream = new THREE.Color(0xcfc4ad), grey = new THREE.Color(0x77736b),
    rust = new THREE.Color(0xa77a52), wet = new THREE.Color(0x4a4237), scrub = new THREE.Color(0x5d6a3a), dry = new THREE.Color(0x8a7c4e);
  for (let v = 0; v < pos.count; v++) {
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v), ny = nrm.getY(v);
    const n1 = fbm3(x * 0.08, y * 0.08, z * 0.08), n2 = fbm3(x * 0.3 + 3, y * 0.6, z * 0.3);
    c.copy(buff).lerp(cream, Math.max(0, Math.min(1, 0.5 + n2 * 1.2)));
    c.lerp(grey, Math.max(0, Math.min(0.75, 0.35 + n1 * 1.4)));                          // weathered crust
    c.lerp(rust, Math.max(0, Math.min(0.35, (fbm3(x * 0.12, y * 0.3, z * 0.12) - 0.15) * 1.5)));
    c.multiplyScalar(0.78 + 0.3 * Math.max(0, Math.min(1, 0.6 + fbm3(x * 0.45, y * 0.03, z * 0.45) * 2.2))); // dark streaks running down
    c.lerp(wet, Math.max(0, Math.min(1, (2.2 - y) / 2.2)));                               // wet band
    const green = Math.max(0, Math.min(1, (ny - 0.55) * 3)) * Math.max(0, Math.min(1, (y - H * 0.55) / 8)) * Math.max(0, Math.min(1, 0.5 + fbm3(x * 0.15, 1, z * 0.15) * 2));
    c.lerp(green > 0 && n2 > 0 ? scrub : dry, green * 0.85);
    col.set([c.r, c.g, c.b], v * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mesh = new THREE.Mesh(g, material);
  mesh.position.set(cx, 0, cz);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = `raouche-${rock.name}`;
  return { mesh, P, cx, cz, H, ext };
}

export class Landmarks {
  constructor(scene, world) {
    this.group = new THREE.Group(); this.group.name = 'landmarks';
    scene.add(this.group);
    const rockMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
    this.rocks = ROCKS.map((r) => rockMesh(r, world.proj, rockMat));
    for (const r of this.rocks) this.group.add(r.mesh);
    this.buildLighthouse(world);
  }

  buildLighthouse(world) {
    const [x, z] = world.proj.toXZ(...LIGHTHOUSE);
    const g0 = world.heightAt(x, z);
    const g = new THREE.Group(); g.position.set(x, g0, z); g.name = 'beirut-lighthouse';
    const m = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0, ...o });
    const add = (geo, mat, y) => { const me = new THREE.Mesh(geo, mat); me.position.y = y; me.castShadow = me.receiveShadow = true; g.add(me); return me; };
    const stone = m(0xc9b38e, { roughness: 0.85 }), red = m(0xb82a25), white = m(0xeeeeea), blue = m(0x7fb3d6), grey = m(0xb9bcbd, { metalness: 0.3, roughness: 0.4 });
    const glass = m(0x1e2a33, { roughness: 0.15, metalness: 0.4, emissive: 0xffe6b0, emissiveIntensity: 0 });
    this.lhGlass = glass;
    // square two-storey base with a parapet and a band of windows
    add(new THREE.BoxGeometry(12, 6, 12), stone, 3);
    add(new THREE.BoxGeometry(12.6, 0.5, 12.6), stone, 6.25);
    for (const r of [0, 90, 180, 270]) { const w = add(new THREE.BoxGeometry(5, 1.2, 0.2), glass, 3.6); w.rotation.y = r * D; w.position.x = Math.sin(r * D) * 6.02; w.position.z = Math.cos(r * D) * 6.02; }
    // shaft: blue ring at the foot, then 11 bands red / white (red at both ends)
    const R = 2.75, y0 = 6.5, bandH = 3.0;
    add(new THREE.CylinderGeometry(R + 0.15, R + 0.25, 0.8, 32), blue, y0 + 0.4);
    for (let i = 0; i < 11; i++) add(new THREE.CylinderGeometry(R, R + 0.04, bandH, 32), i % 2 ? white : red, y0 + 0.8 + bandH * (i + 0.5));
    const top = y0 + 0.8 + bandH * 11; // ~40.3
    // light-blue flared collar, the observation room (glass band, gallery), lantern section, dome, mast
    add(new THREE.CylinderGeometry(3.6, R, 1.8, 32), blue, top + 0.9);
    add(new THREE.CylinderGeometry(3.7, 3.7, 0.4, 32), white, top + 2.0);
    add(new THREE.CylinderGeometry(3.4, 3.4, 1.6, 32), glass, top + 3.0);
    add(new THREE.CylinderGeometry(3.55, 3.55, 1.0, 32), white, top + 4.3);
    add(new THREE.TorusGeometry(4.1, 0.05, 4, 48).rotateX(Math.PI / 2), grey, top + 5.0); // gallery rail
    add(new THREE.CylinderGeometry(4.1, 4.1, 0.2, 32), white, top + 4.85);
    add(new THREE.CylinderGeometry(2.3, 2.5, 3.2, 24), white, top + 6.5);
    add(new THREE.CylinderGeometry(2.0, 2.0, 1.6, 24), glass, top + 8.9);                 // the lantern
    add(new THREE.SphereGeometry(2.1, 24, 8, 0, Math.PI * 2, 0, Math.PI / 2), grey, top + 9.7);
    add(new THREE.CylinderGeometry(0.1, 0.12, 4.5, 8), grey, top + 13.6);                 // mast
    const arm = add(new THREE.BoxGeometry(4.2, 0.18, 0.3), grey, top + 14.6); arm.rotation.y = 0.6;
    // the light: a glow at the lantern and two beams 90 degrees apart turning once every 10 s
    const focal = top + 8.9;
    this.lhFocal = new THREE.Vector3(x, g0 + focal, z);
    // a narrow shaft (~1.2 degrees), soft at its edges: brightest where you look through its core
    const beamGeo = new THREE.ConeGeometry(14, 1100, 24, 1, true).translate(0, -550, 0).rotateZ(Math.PI / 2); // along +x
    const beamMat = new THREE.ShaderMaterial({
      uniforms: { uOn: { value: 0 } },
      vertexShader: '#include <common>\n#include <logdepthbuf_pars_vertex>\nvarying float vU; varying vec3 vW; varying vec3 vN; void main() { vU = position.x / 1100.0; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w;\n#include <logdepthbuf_vertex>\n}',
      fragmentShader: '#include <logdepthbuf_pars_fragment>\nuniform float uOn; varying float vU; varying vec3 vW; varying vec3 vN; void main() {\n#include <logdepthbuf_fragment>\nvec3 V = normalize(cameraPosition - vW); float core = pow(abs(dot(normalize(vN), V)), 3.0); float a = uOn * 0.16 * (0.25 + 0.75 * core) * pow(1.0 - vU, 2.5) * smoothstep(0.0, 0.015, vU); gl_FragColor = vec4(vec3(1.0, 0.96, 0.86) * a, a); }',
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
    this.beamMat = beamMat;
    this.beams = new THREE.Group(); this.beams.position.y = focal; g.add(this.beams);
    for (const a of [0, 90]) { const b = new THREE.Mesh(beamGeo, beamMat); b.rotation.y = a * D; b.frustumCulled = false; b.renderOrder = 4; this.beams.add(b); }
    const lampGeo = new THREE.BufferGeometry(); lampGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, focal, 0], 3));
    this.lampMat = new THREE.ShaderMaterial({
      uniforms: { uI: { value: 0 } },
      vertexShader: '#include <common>\n#include <logdepthbuf_pars_vertex>\nuniform float uI; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = clamp((60.0 + 300.0 * uI) * 40.0 / -mv.z, 5.0, 260.0); gl_Position = projectionMatrix * mv;\n#include <logdepthbuf_vertex>\n}',
      fragmentShader: '#include <logdepthbuf_pars_fragment>\nuniform float uI; void main() {\n#include <logdepthbuf_fragment>\nfloat r = length(gl_PointCoord - 0.5) * 2.0; float a = pow(max(0.0, 1.0 - r), 3.0) * 0.6 + exp(-r * 9.0) * 1.6; gl_FragColor = vec4(vec3(1.0, 0.97, 0.9) * a * (0.6 + 3.0 * uI), 1.0); }',
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    });
    const lamp = new THREE.Points(lampGeo, this.lampMat); lamp.frustumCulled = false; lamp.renderOrder = 5; g.add(lamp);
    this.lh = { x, z, g0, R, top: top + 15 };
    this.group.add(g);
  }

  update(dt, cam, env) {
    this.t = (this.t || 0) + dt;
    if (!this.beams) return;
    const night = env.night;
    // one turn every 10 s
    const ang = (this.t / 10) * Math.PI * 2;
    this.beams.rotation.y = ang;
    this.beamMat.uniforms.uOn.value = night * (1 + 1.5 * env.haze);
    // flash: how closely either beam points at the camera (beams along +x after the turn)
    const dx = cam.x - this.lh.x, dz = cam.z - this.lh.z;
    const toCam = Math.atan2(-dz, dx); // the beam direction angle that points at the camera
    let f = 0;
    for (const off of [0, Math.PI / 2]) {
      let d = toCam - (ang + off); d = Math.atan2(Math.sin(d), Math.cos(d));
      f = Math.max(f, Math.exp(-(d * d) / (2 * (2.2 * D) ** 2)));
    }
    this.lampMat.uniforms.uI.value = night > 0.05 ? f : 0;
    this.lampMat.uniforms.uI.value += 0; // steady faint glow handled in the shader
    this.lhGlass.emissiveIntensity = 0.35 * night;
  }

  /** Solid here? For the plane's crash checks. */
  hitAt(x, y, z) {
    for (const r of this.rocks) {
      const lx = x - r.cx, lz = z - r.cz;
      if (y > r.H + 2 || Math.abs(lx) > r.ext + 4 || Math.abs(lz) > r.ext + 4) continue;
      if (sdPoly(lx, lz, r.P) < 0) return 'rock';
    }
    const L = this.lh;
    if (L) {
      const dx = x - L.x, dz = z - L.z, h = y - L.g0;
      if (h < 6.5 && Math.abs(dx) < 6.2 && Math.abs(dz) < 6.2) return 'lighthouse';
      if (h < L.top && dx * dx + dz * dz < (h > 40 ? 4.2 : 3) ** 2) return 'lighthouse';
    }
    return null;
  }
}

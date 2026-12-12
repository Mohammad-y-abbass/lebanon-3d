import * as THREE from 'three';

// Life on the water: ships at anchor off the ports, fishing boats and yachts moving along the coast with
// their wakes. Places from OpenStreetMap (ports, marinas). Everything is instanced: a handful of draw calls for all of it.
//
//   cargo ships   ~150 m: dark red hull, container stacks, white bridge at the stern; anchored off Beirut and
//                 Tripoli, one sailing slowly in and out of Beirut
//   fishing boats ~9 m: painted wooden hull, small wheelhouse; slow loops off the fishing harbours; at night
//                 a bright work lamp
//   yachts        ~20 m: white, fast loops out of the marinas, big wakes
//   wakes         Kelvin wakes: two foam arms at 19.5 degrees either side and churned water behind the stern
//   lights        night: white masthead, red (left) and green (right) side lights, deck lights on ships

const D = Math.PI / 180;

// hull: stations along the length, each a U-shaped section; bow narrows to a point
function hullGeo(L, B, Dp, bow = 0.25, stern = 0.08) {
  const S = 24, M = 7, pos = [], idx = [];
  for (let i = 0; i <= S; i++) {
    const s = i / S; // 0 stern .. 1 bow
    let w = 1;
    if (s > 1 - bow) w = Math.sqrt(Math.max(0, 1 - ((s - (1 - bow)) / bow) ** 1.6));
    if (s < stern) w *= 0.85 + 0.15 * (s / stern);
    const x = (s - 0.5) * L;
    const sheer = Dp * (1 + 0.25 * Math.max(0, s - 0.7) / 0.3); // the bow rises
    for (let j = 0; j <= M; j++) {
      const a = (j / M) * Math.PI; // 0 = right deck edge .. PI = left deck edge
      const z = Math.cos(a) * (B / 2) * w;
      const y = sheer - Math.sin(a) ** 0.6 * Dp * (0.35 + 0.65 * w); // flat-ish bottom
      pos.push(x, y, z);
    }
  }
  for (let i = 0; i < S; i++) for (let j = 0; j < M; j++) {
    const a = i * (M + 1) + j, b = a + M + 1;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  // deck
  const base = pos.length / 3;
  for (let i = 0; i <= S; i++) { const r = i * (M + 1); pos.push(pos[r * 3], pos[r * 3 + 1], pos[r * 3 + 2], pos[(r + M) * 3], pos[(r + M) * 3 + 1], pos[(r + M) * 3 + 2]); }
  for (let i = 0; i < S; i++) { const a = base + i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
// several boxes merged, each with its own colour (vertex colours)
function boxes(list) {
  const pos = [], nrm = [], col = [], idx = [];
  for (const [x, y, z, w, h, d, c] of list) {
    const b = new THREE.BoxGeometry(w, h, d).translate(x, y, z);
    const o = pos.length / 3;
    pos.push(...b.attributes.position.array); nrm.push(...b.attributes.normal.array);
    const cc = new THREE.Color(c).multiplyScalar(list.length > 20 ? 0.6 : 1); // paint on steel boxes reads darker
    for (let i = 0; i < b.attributes.position.count; i++) col.push(cc.r, cc.g, cc.b);
    idx.push(...b.index.array.map((v) => v + o));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}
// container liveries, weathered: Maersk-ish blue-grey, rust red, CMA blue, evergreen, orange, grey, white
const CONTAINER = [0x7c2a22, 0x2c4f78, 0x3c6b4c, 0xa05a22, 0x55585c, 0x6a2438, 0xb59a3a, 0x1f3550, 0x9c9c96, 0x8a3a2a];
function cargoTop(L, B, rnd) {
  const list = [];
  // containers in bays from the bow to the bridge, 4-6 high, gaps here and there
  for (let x = -L / 2 + 30; x < L / 2 - 22; x += 6.6) for (let z = -B / 2 + 2.4; z <= B / 2 - 2.4; z += 2.55) {
    const n = 2 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) if (rnd() > 0.06) list.push([x, 1.3 + k * 2.6, z, 6.1, 2.55, 2.45, CONTAINER[Math.floor(rnd() * CONTAINER.length)]]);
  }
  // bridge (accommodation block) and funnel at the stern
  list.push([-L / 2 + 15, 9, 0, 12, 18, B * 0.85, 0xe9e9e4]);
  list.push([-L / 2 + 15, 18.6, 0, 9, 1.2, B * 0.98, 0xe9e9e4]); // bridge wings
  list.push([-L / 2 + 7, 16, 0, 5, 12, 4, 0x2a2a2a]);
  return boxes(list);
}
function fishTop() {
  return boxes([[-0.8, 1.1, 0, 2.6, 2.0, 1.9, 0xe8e4da], [-0.8, 2.2, 0, 2.8, 0.15, 2.1, 0x2f6fa6], [1.5, 1.6, 0, 0.12, 3.2, 0.12, 0x444444]]);
}
function yachtTop() {
  return boxes([[-1.5, 1.2, 0, 9, 1.8, 4.2, 0xf4f4f2], [-0.5, 2.6, 0, 6, 1.4, 3.4, 0xf4f4f2], [-0.2, 2.6, 0, 6.2, 0.9, 3.5, 0x1d2a33], [-1.2, 3.6, 0, 3.5, 0.6, 2.6, 0xf4f4f2]]);
}

const TYPES = {
  cargo: { L: 150, B: 24, D: 15, draft: 7, hull: 0x3e1512, speed: 4, wake: 1, top: cargoTop },
  fish: { L: 9, B: 3, D: 1.2, draft: 0.4, hull: 0x2f6fa6, speed: 2.5, wake: 0.6, top: fishTop },
  yacht: { L: 20, B: 5.2, D: 1.8, draft: 0.6, hull: 0xf2f2f0, speed: 9, wake: 1.4, top: yachtTop },
};

// where: [lat, lon, type, how many, moving]
const SPOTS = [
  [33.925, 35.488, 'cargo', 4, false], [33.915, 35.505, 'cargo', 1, true], [34.475, 35.795, 'cargo', 2, false],
  [33.900, 35.484, 'fish', 4, true], [33.980, 35.612, 'fish', 3, true], [34.121, 35.642, 'fish', 3, true],
  [34.258, 35.655, 'fish', 3, true], [33.565, 35.369, 'fish', 4, true], [33.273, 35.196, 'fish', 4, true],
  [34.455, 35.812, 'fish', 3, true], [33.867, 35.478, 'fish', 2, true],
  [33.9032, 35.4972, 'yacht', 3, true], [33.9328, 35.5838, 'yacht', 3, true], [33.978, 35.612, 'yacht', 2, true], [34.2582, 35.6573, 'yacht', 2, true],
];

const wakeShader = {
  vertexShader: /* glsl */ `
    #include <common>
    #include <logdepthbuf_pars_vertex>
    attribute float aSpeed; varying vec2 vUv; varying float vSpeed; varying vec3 vW;
    void main() { vUv = uv; vSpeed = aSpeed; vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w;
      #include <logdepthbuf_vertex>
    }`,
  fragmentShader: /* glsl */ `
    #include <logdepthbuf_pars_fragment>
    uniform float uTime, uDay; varying vec2 vUv; varying float vSpeed; varying vec3 vW;
    float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
    void main() {
      // u: 0 at the stern .. 1 far behind; v: -1 .. 1 across
      #include <logdepthbuf_fragment>
      float u = vUv.x, v = vUv.y * 2.0 - 1.0;
      float arm = abs(abs(v) - u * 0.95);               // the two arms of the V (tan 19.5 deg, scaled)
      // thin broken lines of white water along the arms, fading out behind
      float arms = exp(-arm * arm * 6000.0 / (0.2 + u * 3.0)) * pow(1.0 - u, 2.2);
      // churned water right behind the stern, spreading and dying out
      float wash = exp(-v * v * 60.0 / (0.04 + u * u * 6.0)) * exp(-u * 7.0);
      float breakup = smoothstep(0.3, 0.75, n(vW.xz * 0.45 + vec2(uTime * 0.4, 0.0))) * (0.6 + 0.4 * n(vW.xz * 2.1));
      float foam = arms * 0.55 * breakup + wash * (0.5 + 0.5 * breakup);
      float a = clamp(foam * vSpeed, 0.0, 0.75);
      if (a < 0.01) discard;
      gl_FragColor = vec4(vec3(0.88, 0.91, 0.93) * mix(0.08, 1.0, uDay), a);
      #include <colorspace_fragment>
    }`,
};

let glowTexture = null;
function glowTex() {
  if (glowTexture) return glowTexture;
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d'), id = x.createImageData(64, 64);
  for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) {
    const r = Math.hypot(i - 31.5, j - 31.5) / 32, a = r >= 1 ? 0 : (Math.exp(-r * 7) * 0.9 + Math.max(0, 1 - r * 6) * 0.6) * (1 - r);
    id.data.set([255, 255, 255, Math.min(255, a * 255)], (j * 64 + i) * 4);
  }
  x.putImageData(id, 0, 0);
  return (glowTexture = new THREE.CanvasTexture(c));
}

export class Boats {
  constructor(scene, world) {
    this.scene = scene; this.world = world;
    this.group = new THREE.Group(); this.group.name = 'boats';
    scene.add(this.group);
    this.time = 0;
    let s = 3;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    this.rnd = rnd;
    this.boats = [];
    const sea = (x, z) => world.heightAt(x, z) < 0.05;
    for (const [lat, lon, type, n, moving] of SPOTS) {
      const [cx, cz] = world.proj.toXZ(lat, lon);
      // the way out to sea from here: the direction with water furthest along
      let best = null;
      for (let a = 0; a < 360; a += 15) {
        const dx = Math.cos(a * D), dz = Math.sin(a * D);
        let k = 0; while (k < 12 && sea(cx + dx * (k + 1) * 250, cz + dz * (k + 1) * 250)) k++;
        if (!best || k > best.k) best = { k, dx, dz };
      }
      for (let i = 0; i < n; i++) {
        const T = TYPES[type];
        const off = type === 'cargo' ? 1200 + rnd() * 2500 : type === 'fish' ? 250 + rnd() * 1200 : 500 + rnd() * 2000;
        const side = (rnd() - 0.5) * (type === 'cargo' ? 3000 : 1600);
        const ox = cx + best.dx * off - best.dz * side, oz = cz + best.dz * off + best.dx * side;
        if (!sea(ox, oz)) continue;
        // a loop that stays on the water: shrink until every point is sea
        let r = moving ? (type === 'fish' ? 150 + rnd() * 400 : type === 'yacht' ? 500 + rnd() * 1200 : 1800) : 0;
        const ok = (rr) => { for (let a = 0; a < 16; a++) if (!sea(ox + Math.cos(a / 16 * 6.283) * rr, oz + Math.sin(a / 16 * 6.283) * rr * 0.6)) return false; return true; };
        while (r > 40 && !ok(r)) r *= 0.7;
        if (r <= 40) r = 0;
        this.boats.push({ type, T, cx: ox, cz: oz, r, ang: rnd() * 6.283, dir: rnd() < 0.5 ? 1 : -1, heading: rnd() * 6.283, phase: rnd() * 10, x: ox, z: oz, speed: r ? T.speed * (0.7 + 0.6 * rnd()) : 0 });
      }
    }
    // instanced meshes per type: hull and topsides
    this.inst = {};
    for (const [type, T] of Object.entries(TYPES)) {
      const list = this.boats.filter((b) => b.type === type);
      if (!list.length) continue;
      const hull = new THREE.InstancedMesh(hullGeo(T.L, T.B, T.D), new THREE.MeshStandardMaterial({ color: T.hull, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide }), list.length);
      const topMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.05, emissive: 0xffd9a0, emissiveIntensity: 0 });
      const top = new THREE.InstancedMesh(T.top(T.L, T.B, rnd), topMat, list.length);
      for (const m of [hull, top]) { m.castShadow = true; m.receiveShadow = true; m.frustumCulled = false; this.group.add(m); }
      this.inst[type] = { hull, top, list, topMat };
    }
    // wakes
    const wg = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2).translate(-0.5, 0, 0); // x: 0 at stern .. -1 behind
    const uvs = wg.attributes.uv; for (let i = 0; i < uvs.count; i++) uvs.setXY(i, 1 - uvs.getX(i), uvs.getY(i));
    const speedA = new THREE.InstancedBufferAttribute(new Float32Array(this.boats.length), 1);
    wg.setAttribute('aSpeed', speedA);
    this.wakeMat = new THREE.ShaderMaterial({ ...wakeShader, uniforms: { uTime: { value: 0 }, uDay: { value: 1 } }, transparent: true, depthWrite: false });
    this.wakes = new THREE.InstancedMesh(wg, this.wakeMat, this.boats.length);
    this.wakes.frustumCulled = false; this.wakes.renderOrder = 1; this.wakeSpeed = speedA;
    this.group.add(this.wakes);
    // navigation and deck lights
    const MAXL = this.boats.length * 6 + 400;
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAXL * 3), 3));
    lg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAXL * 3), 3));
    lg.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(MAXL), 1));
    this.lights = new THREE.Points(lg, new THREE.ShaderMaterial({
      uniforms: { uTex: { value: glowTex() }, uScale: { value: 1400 } },
      vertexShader: '#include <common>\n#include <logdepthbuf_pars_vertex>\nattribute float aSize; varying vec3 vC; uniform float uScale; void main() { vC = color; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = clamp(aSize * uScale / -mv.z, 2.5, 60.0); gl_Position = projectionMatrix * mv;\n#include <logdepthbuf_vertex>\n}',
      fragmentShader: '#include <logdepthbuf_pars_fragment>\nuniform sampler2D uTex; varying vec3 vC; void main() {\n#include <logdepthbuf_fragment>\nfloat r_ = length(gl_PointCoord - 0.5) * 2.0; float a_ = pow(max(0.0, 1.0 - r_), 2.0) * 0.55 + exp(-r_ * 6.0) * 0.9; gl_FragColor = vec4(vC * a_, 1.0); }',
      vertexColors: true,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    this.lights.frustumCulled = false; this.lights.renderOrder = 3;
    this.group.add(this.lights);
  }

  update(dt, cam, env) {
    this.time += dt;
    const t = this.time, m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3(1, 1, 1);
    const night = env.night, sea = env.seaState;
    const L = this.lights.geometry, lp = L.attributes.position.array, lc = L.attributes.color.array, ls = L.attributes.aSize.array;
    let nl = 0;
    const light = (x, y, z, r, g, b, size) => { lp.set([x, y, z], nl * 3); lc.set([r, g, b], nl * 3); ls[nl] = size; nl++; };
    const counts = {};
    this.boats.forEach((b, i) => {
      // move along the loop (an ellipse), heading along it
      if (b.r) {
        b.ang += (b.speed / b.r) * dt * b.dir;
        const nx = b.cx + Math.cos(b.ang) * b.r, nz = b.cz + Math.sin(b.ang) * b.r * 0.6;
        b.heading = Math.atan2(nz - b.z, nx - b.x); b.x = nx; b.z = nz;
      }
      const T = b.T, k = counts[b.type] = (counts[b.type] ?? -1) + 1;
      // bobbing on the swell: smaller boats move more
      const s = 1 / Math.sqrt(T.L / 9), w = (0.3 + 0.9 * sea);
      const heave = Math.sin(t * 1.1 + b.phase) * 0.25 * w * s;
      e.set(Math.sin(t * 0.9 + b.phase) * 3 * D * w * s, -b.heading, Math.sin(t * 0.7 + b.phase * 1.3) * 2 * D * w * s, 'YXZ');
      q.setFromEuler(e);
      // hull geometry: keel at y = 0, deck at y = D; the keel sits the draft below the water
      const I = this.inst[b.type];
      m.compose(p.set(b.x, heave - T.draft, b.z), q, sc);
      I.hull.setMatrixAt(k, m);
      m.compose(p.set(b.x, heave - T.draft + T.D, b.z), q, sc);
      I.top.setMatrixAt(k, m);
      // wake behind the stern: length and spread grow with speed
      const len = b.speed ? T.L * (2.5 + b.speed * 0.9) * T.wake : 0.001;
      const stX = b.x - Math.cos(b.heading) * T.L * 0.5, stZ = b.z - Math.sin(b.heading) * T.L * 0.5;
      m.compose(p.set(stX, 0.35, stZ), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -b.heading), sc.set(len, 1, len * 0.7));
      this.wakes.setMatrixAt(i, m); sc.set(1, 1, 1);
      this.wakeSpeed.array[i] = b.speed ? Math.min(1, b.speed / 6) * T.wake : 0;
      // lights at night, only for boats within ~15 km
      if (night > 0.05 && Math.hypot(b.x - cam.x, b.z - cam.z) < 15000) {
        const c = Math.cos(b.heading), sn = Math.sin(b.heading), y0 = heave - T.draft + T.D;
        const at = (f, up, r) => [b.x + c * f - sn * r, y0 + up, b.z + sn * f + c * r];
        const n = night;
        if (b.type === 'cargo') {
          light(...at(-T.L / 2 + 15, 22, 0), n, n, n * 0.9, 3);
          light(...at(T.L / 2 - 4, 14, 0), n, n, n * 0.9, 2.5);
          for (let f = -T.L / 2 + 30; f < T.L / 2 - 20; f += 22) light(...at(f, 16, 0), n * 1.0, n * 0.75, n * 0.45, 4); // deck floodlights
          light(...at(-T.L / 2 + 15, 19, -T.B / 2), n, 0, 0, 2); light(...at(-T.L / 2 + 15, 19, T.B / 2), 0, n, n * 0.2, 2);
        } else {
          light(...at(T.L * 0.1, T.type === 'fish' ? 3.4 : 4.2, 0), n, n, n * 0.9, 0.9);
          light(...at(T.L * 0.2, 1.4, -T.B / 2), n, 0.02, 0.02, 0.6); light(...at(T.L * 0.2, 1.4, T.B / 2), 0.02, n, 0.2 * n, 0.6);
          if (b.type === 'fish') light(...at(-T.L * 0.1, 2.6, 0), n * 1.4, n * 1.3, n * 1.1, 3.5); // fishing lamp
        }
      }
    });
    for (const I of Object.values(this.inst)) { I.hull.instanceMatrix.needsUpdate = true; I.top.instanceMatrix.needsUpdate = true; I.topMat.emissiveIntensity = 0.35 * night; }
    this.wakes.instanceMatrix.needsUpdate = true; this.wakeSpeed.needsUpdate = true;
    this.wakeMat.uniforms.uTime.value = t; this.wakeMat.uniforms.uDay.value = env.day;
    L.setDrawRange(0, nl); L.attributes.position.needsUpdate = L.attributes.color.needsUpdate = L.attributes.aSize.needsUpdate = true;
  }
}

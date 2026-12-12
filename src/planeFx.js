import * as THREE from 'three';

// Looks of the Cessna (src/plane.js), all on the loaded c172p model (glTF axes: x forward, y up, z right):
//   livery         the blue paint repainted Lebanese-flag red, a green cedar on both sides of the fin
//   moving parts   ailerons, elevator, rudder, flaps, both yokes, propeller blur disc at speed
//   gauges         airspeed, altimeter, vertical speed, rpm, attitude, heading, turn coordinator
//   lights         red / green wingtip lights, white strobes, red beacon, landing light at night
//   smoke          tyre smoke (spray when wet) on touchdown, smoke and dust after a crash
// Cost: the landing light is one spot light in every lit material (~0.3 ms); the rest is a few hundred
// sprites at most and some matrix updates.

const D = Math.PI / 180;
const RED = [206, 17, 38], GREEN = [0, 132, 61]; // Lebanese flag red, cedar green
const v1 = new THREE.Vector3(), box = new THREE.Box3();

// ---- livery ----------------------------------------------------------------------------------------------
// Blue paint is replaced by red at the same shade, so the baked shadows and edges stay; the Cessna logo and
// "SKYHAWK" on the fin go under a cedar. Fin spots in the 2048 px tail texture (both sides of the fin).
const FIN = [
  { logo: [1128, 82, 62, 62], text: [955, 278, 125, 32], cedar: [1015, 245, 175] },
  { logo: [206, 916, 62, 62], text: [314, 1114, 125, 32], cedar: [318, 1028, 175] },
];
function repaint(tex, kind) {
  const img = tex.image, w = img.width, h = img.height;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const id = g.getImageData(0, 0, w, h), p = id.data;
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i], gg = p[i + 1], b = p[i + 2];
    const s = Math.min(1, Math.max(0, (b - r - 18) / 60)); // how blue (navy is b - r ~ 85)
    if (s <= 0 || b - gg < 20) continue;
    const shade = Math.min(1.15, b / 96);
    p[i] = r + (RED[0] * shade - r) * s; p[i + 1] = gg + (RED[1] * shade - gg) * s; p[i + 2] = b + (RED[2] * shade - b) * s;
  }
  g.putImageData(id, 0, 0);
  if (kind === 'tail') for (const f of FIN) {
    for (const [x, y, rw, rh] of [f.logo, f.text]) { // cover with the fin's own white from just beside it
      g.fillStyle = sample(g, x - 6, y + rh / 2); g.fillRect(x, y, rw, rh);
    }
    cedar(g, ...f.cedar);
  }
  const t = new THREE.CanvasTexture(c);
  for (const k of ['flipY', 'wrapS', 'wrapT', 'colorSpace', 'anisotropy', 'channel']) t[k] = tex[k];
  t.needsUpdate = true;
  return t;
}
function sample(g, x, y) { const d = g.getImageData(x, y, 1, 1).data; return `rgb(${d[0]},${d[1]},${d[2]})`; }
// The cedar of the flag: a trunk under stacked, widening tiers of branches; (cx, cy) is its middle.
function cedar(g, cx, cy, size) {
  const s = size / 100;
  g.save(); g.translate(cx, cy); g.scale(s, s);
  g.fillStyle = `rgb(${GREEN})`;
  g.fillRect(-5, 30, 10, 22); // trunk
  const tiers = [[-48, 10, 12], [-34, 22, 8], [-20, 34, 4], [-6, 44, 0], [8, 50, -3], [22, 52, -6], [32, 46, -8]];
  for (const [y, half, droop] of tiers) { // flat-topped, drooping branch layers
    g.beginPath(); g.moveTo(0, y - 10);
    g.quadraticCurveTo(half * 0.6, y - 6, half, y + 4 + droop * 0.3);
    g.lineTo(half * 0.55, y + 4); g.lineTo(-half * 0.55, y + 4); g.lineTo(-half, y + 4 + droop * 0.3);
    g.quadraticCurveTo(-half * 0.6, y - 6, 0, y - 10);
    g.fill();
  }
  g.restore();
}

// ---- moving parts ----------------------------------------------------------------------------------------
// Re-parent a part under a pivot at point (model coords), keeping it in place.
function pivotAt(root, obj, point) {
  const piv = new THREE.Group(); piv.position.copy(point);
  obj.parent.add(piv); piv.updateMatrixWorld(true); piv.attach(obj);
  return piv;
}
function localBox(root, obj) { // bounding box in the model's own frame
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  box.makeEmpty();
  obj.traverse((o) => { if (o.isMesh) { o.geometry.computeBoundingBox(); box.union(o.geometry.boundingBox.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld))); } });
  return box.clone();
}
// Control surface on its hinge (front edge of its box); returns a setter in radians, + lowers the trailing edge.
function hinge(root, name, axis) {
  const o = root.getObjectByName(name); if (!o) return () => {};
  const b = localBox(root, o);
  const p = name === 'rudder' ? v1.set(b.max.x, b.min.y, 0) : v1.set(b.max.x, (b.min.y + b.max.y) / 2, (b.min.z + b.max.z) / 2);
  const piv = pivotAt(root, o, p.clone());
  return (a) => piv.setRotationFromAxisAngle(axis, a);
}
const AX = new THREE.Vector3(1, 0, 0), AY = new THREE.Vector3(0, 1, 0), AZ = new THREE.Vector3(0, 0, 1);

// Gauge needle turning about the panel normal (x) around the centre of its dial (the face mesh drawn with
// the same texture). Angles are clockwise as the pilot sees them, from the needle's modelled position.
function needle(root, name, faceMat) {
  const o = root.getObjectByName(name); if (!o) return null;
  let face = null;
  root.traverse((m) => { if (!face && m.isMesh && m !== o && [].concat(m.material).some((x) => x.name === faceMat)) face = m; });
  if (!face) return null;
  const b = localBox(root, face), c = b.getCenter(new THREE.Vector3());
  const piv = pivotAt(root, o, c);
  return { set: (a) => piv.setRotationFromAxisAngle(AX, a * D), piv, centre: c };
}
// piecewise-linear dial scale: [[value, degrees clockwise from 12 o'clock], ...]
const scale = (table) => (v) => {
  if (v <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) if (v <= table[i][0]) {
    const [a, da] = table[i - 1], [b, db] = table[i];
    return da + ((v - a) / (b - a)) * (db - da);
  }
  return table[table.length - 1][1];
};
const ASI = scale([[0, 0], [40, 30], [60, 78], [80, 150], [100, 195], [120, 240], [140, 285], [160, 330], [200, 352]]);
const RPM = scale([[0, -150], [500, -120], [1000, -65], [1500, -30], [2000, 0], [2500, 45], [3000, 95], [3500, 130]]);

// ---- sprites ---------------------------------------------------------------------------------------------
let glow = null;
function glowTex() {
  if (glow) return glow;
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  // bright point, quickly falling halo (exp falloff), exactly 0 at the edge
  const id = x.createImageData(64, 64);
  for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) {
    const r = Math.hypot(i - 31.5, j - 31.5) / 32, a = r >= 1 ? 0 : (Math.exp(-r * 7) * 0.9 + Math.max(0, 1 - r * 6) * 0.6) * (1 - r);
    id.data.set([255, 255, 255, Math.min(255, a * 255)], (j * 64 + i) * 4);
  }
  x.putImageData(id, 0, 0);
  return (glow = new THREE.CanvasTexture(c));
}
let puffT = null;
function puffTex() { // soft, lumpy smoke
  if (puffT) return puffT;
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  for (let i = 0; i < 9; i++) {
    const px = 32 + (Math.random() - 0.5) * 22, py = 32 + (Math.random() - 0.5) * 22, r = 12 + Math.random() * 10;
    const gr = x.createRadialGradient(px, py, 0, px, py, r);
    gr.addColorStop(0, 'rgba(255,255,255,.45)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
  }
  return (puffT = new THREE.CanvasTexture(c));
}

export class PlaneFx {
  constructor(scene, model) {
    this.scene = scene; this.model = model;
    // livery: each exterior texture once
    const done = new Map();
    model.traverse((o) => {
      if (!o.isMesh) return;
      for (const m of [].concat(o.material)) {
        const kind = /fuselage\.png/.test(m.name) ? 'fuselage' : /tail\.png/.test(m.name) ? 'tail' : /wing\.png/.test(m.name) ? 'wing' : null;
        if (!kind || !m.map || m.transparent) continue;
        if (!done.has(m.map)) done.set(m.map, repaint(m.map, kind));
        m.map = done.get(m.map); m.needsUpdate = true;
      }
    });

    // the cabin's dial faces (and other interior parts) were converted facing away from the pilot and got
    // culled: draw both sides of everything inside
    model.getObjectByName('cabin')?.traverse((o) => {
      if (o.isMesh) for (const m of [].concat(o.material)) { m.side = THREE.DoubleSide; m.needsUpdate = true; }
    });

    // night: the panel glows (backlit dials and needles, a dim warm flood on the rest of the cabin), and the
    // outside shows faintly, flashing white with the strobes. Glow on the plane's own materials: no lights.
    this.dials = []; this.cabinMats = []; this.skin = [];
    const DIAL = /asi|alt\.png|VSI|RPM|AI\.png|tc\.png|hi\.png|vor|adf|dme|clock|fuel-oil|vac|EGT|BatteryGauge|hobbs|mag-compass|oat|kx165|kma20|kr87|kt76a|screens|symbols|knob/;
    const cabin = model.getObjectByName('cabin'), seen = new Set();
    model.traverse((o) => {
      if (!o.isMesh) return;
      let inCabin = false; for (let p = o; p; p = p.parent) if (p === cabin) inCabin = true;
      for (const m of [].concat(o.material)) {
        if (seen.has(m) || !m.isMeshStandardMaterial) continue;
        seen.add(m);
        if (m.transparent && (!inCabin || !m.map)) continue; // glass never glows
        m.emissive.set(0xffffff); m.emissiveMap = m.map || null; m.emissiveIntensity = 0; m.needsUpdate = true;
        m.userData.day = m.color.clone(); // the cabin goes dark at night: nothing shades it from the sky light
        (inCabin ? (DIAL.test(m.name) ? this.dials : this.cabinMats) : this.skin).push(m);
      }
    });

    this.ail = [hinge(model, 'aileronL', AZ), hinge(model, 'aileronR', AZ)];
    this.elev = hinge(model, 'elevator', AZ);
    this.rud = hinge(model, 'rudder', AY);
    this.flap = hinge(model, 'flaps', AZ);
    this.flapAngle = 0;

    // yokes: the wheel turns, wheel and shaft slide in and out
    this.yokes = [];
    for (const side of ['Left', 'Right']) {
      const wheel = model.getObjectByName(`g_yoke_${side}Yoke`), shaft = model.getObjectByName(`g_yoke_${side}YokeMain`);
      if (!wheel || !shaft) continue;
      const b = localBox(model, wheel);
      const slide = pivotAt(model, shaft, new THREE.Vector3());
      const turn = pivotAt(model, wheel, b.getCenter(new THREE.Vector3()));
      slide.attach(turn);
      this.yokes.push({ slide, turn });
    }

    this.g = {
      asi: needle(model, 'g_asi_Needle', 'Material|asi.png'),
      alt100: needle(model, 'g_alt_Needle100', 'Material|alt.png'),
      alt1000: needle(model, 'g_alt_Needle1000', 'Material|alt.png'),
      alt10000: needle(model, 'g_alt_Needle10000', 'Material|alt.png'),
      vsi: needle(model, 'g_VSI_PointerTip', 'Material|VSI.png'),
      vsiC: needle(model, 'g_VSI_PointerCentre', 'Material|VSI.png'),
      rpm: needle(model, 'g_RPM_PointerTip', 'Material|RPM.png'),
      rpmC: needle(model, 'g_RPM_PointerCentre', 'Material|RPM.png'),
      aiRoll: needle(model, 'g_AI_Roll', 'knob|AI.png'),
      hi: needle(model, 'g_hi_Face', 'Material.001|hi.png'),
      tc: needle(model, 'g_tc_Airplane', 'needle|tc.png'),
    };
    // the attitude indicator's pitch card slides up and down inside the roll ring
    const pitch = model.getObjectByName('g_AI_Pitch');
    if (pitch && this.g.aiRoll) { this.aiPitch = pivotAt(model, pitch, new THREE.Vector3()); this.g.aiRoll.piv.attach(this.aiPitch); }

    // propeller: blades when slow, blurred disc when fast
    this.prop = model.getObjectByName('prop');
    this.disc = model.getObjectByName('propDisc');
    if (this.disc) this.disc.material = new THREE.MeshBasicMaterial({ color: 0x3a3a3a, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });

    // lights
    const lamp = (color, x, y, z, size) => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex(), color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false }));
      s.position.set(x, y, z); s.scale.setScalar(size); model.add(s); return s;
    };
    this.navL = lamp(0xff2020, -0.95, 0.5, -5.68, 1.4);
    this.navR = lamp(0x20ff40, -0.95, 0.5, 5.68, 1.4);
    this.strobes = [lamp(0xffffff, -1.2, 0.5, -5.68, 2.2), lamp(0xffffff, -1.2, 0.5, 5.68, 2.2)];
    this.beacon = lamp(0xff3010, -5.75, 1.08, 0, 1.2);
    // always in the scene (a light appearing would recompile every material): intensity 0 by day
    this.land = new THREE.SpotLight(0xfff1d6, 0, 160, 14 * D, 0.45, 1.3);
    this.land.position.set(-0.75, 0.45, -2.4); this.land.target.position.set(60, -6, -2.4);
    model.add(this.land, this.land.target);
    this.landGlow = lamp(0xfff4dd, -0.7, 0.45, -2.4, 0.9);

    // smoke puffs live in the world, not on the plane
    this.puffs = [];
    this.pool = [];
    this.smoking = 0;
  }

  puff(pos, color, size, life, vel, grow = 1.6, alpha = 0.6) {
    let s = this.pool.pop();
    if (!s) s = new THREE.Sprite(new THREE.SpriteMaterial({ map: puffTex(), transparent: true, depthWrite: false }));
    s.userData.base = new THREE.Color(color); s.position.copy(pos); s.material.rotation = Math.random() * 6.28;
    this.scene.add(s);
    this.puffs.push({ s, t: 0, life, size, grow, alpha, v: vel.clone() });
  }

  /** Tyre smoke (or spray on a wet runway) at the main wheels. */
  touchdown(f, strength, wet) {
    for (const side of [-1, 1]) for (let i = 0; i < 6 * strength + 4; i++) {
      v1.copy(f.pos).addScaledVector(f.U, -1.25).addScaledVector(f.F, -0.55).addScaledVector(f.R, side * 1.25);
      const vel = new THREE.Vector3(f.vel.x * 0.25, 0.4 + Math.random() * 0.4, f.vel.z * 0.25).addScaledVector(f.R, (Math.random() - 0.5) * 1.2);
      this.puff(v1, wet ? 0xc9d6e2 : 0xe6e6e6, wet ? 2 : 1.1, 1.4 + Math.random(), vel, wet ? 2.4 : 2, wet ? 0.7 : 0.55);
    }
  }

  crash(f) { this.smoking = 1; this.crashPos = f.pos.clone(); this.burst = 1; }
  clearCrash() { this.smoking = 0; }

  /** f: Flight; dt; env: { night, wet } (0..1). */
  update(f, dt, env, t) {
    const c = f.controls;
    // surfaces follow the controls (aileron +: roll right -> right aileron up)
    this.ail[0](c.aileron * 18 * D); this.ail[1](-c.aileron * 18 * D);
    this.elev(-c.elevator * 22 * D); this.rud(c.rudder * 18 * D);
    this.flapAngle += (Math.round(c.flaps) * 10 - this.flapAngle) * Math.min(1, dt * 1.2); // the motor takes a few seconds
    this.flap(this.flapAngle * D);
    for (const y of this.yokes) { y.turn.rotation.x = c.aileron * 40 * D; y.slide.position.x = -c.elevator * 0.06; }

    // gauges
    const att = f.attitude(), G = this.g;
    G.asi?.set(ASI(f.airspeed * 1.944));
    const ft = f.pos.y * 3.281;
    G.alt100?.set((ft % 1000) / 1000 * 360); G.alt1000?.set((ft % 10000) / 10000 * 360); G.alt10000?.set((ft % 100000) / 100000 * 360);
    const vsi = Math.max(-2000, Math.min(2000, f.vs * 196.85)) / 100 * 9; // 9° per 100 ft/min from the 9 o'clock zero
    G.vsi?.set(vsi); G.vsiC?.set(vsi);
    G.rpm?.set(RPM(f.rpm)); G.rpmC?.set(RPM(f.rpm));
    G.aiRoll?.set(-att.roll);
    if (this.aiPitch) this.aiPitch.position.y = -Math.max(-25, Math.min(25, att.pitch)) * 0.0011;
    G.hi?.set(-att.heading);
    G.tc?.set(Math.max(-30, Math.min(30, f.rates.r / (3 * D) * 15)));

    // propeller: blades fade into the disc between 1000 and 1600 rpm
    const blur = Math.min(1, Math.max(0, (f.rpm - 1000) / 600));
    if (this.disc) { this.disc.visible = blur > 0 && !this.cockpit; this.disc.material.opacity = 0.17 * blur; } // not seen from inside
    if (this.prop) this.prop.visible = blur < 0.98;

    // night glow: dials backlit warm white, cabin in a dim warm flood, the skin faintly visible and flashing
    // with the strobes (and a little red with the beacon)
    const glowN = Math.min(1, env.night * 1.3);
    for (const m of this.dials) { m.emissive.setRGB(1, 0.92, 0.8); m.emissiveIntensity = 0.55 * glowN; }
    for (const m of this.cabinMats) { m.emissive.setRGB(1, 0.78, 0.55); m.emissiveIntensity = 0.01 * glowN; m.color.copy(m.userData.day).multiplyScalar(1 - 0.95 * glowN); }
    for (const m of this.dials) m.color.copy(m.userData.day).multiplyScalar(1 - 0.9 * glowN);
    const phS = t % 1.2, strobeOn = phS < 0.05 || (phS > 0.13 && phS < 0.18);
    const bea = 0.5 + 0.5 * Math.sin(t * 6.3);
    const skinI = this.cockpit ? 0 : env.night * (0.05 + (strobeOn ? 0.35 : 0)); // from inside it would light the cabin walls
    // seen from the cockpit, the body around you (glare shield, panel shell, doors) is unlit too
    const skinDark = this.cockpit ? 1 - 0.95 * glowN : 1;
    for (const m of this.skin) m.color.copy(m.userData.day).multiplyScalar(skinDark);
    for (const m of this.skin) { m.emissive.setRGB(1, 1 - 0.35 * bea * (strobeOn ? 0 : 1), 1 - 0.4 * bea * (strobeOn ? 0 : 1)); m.emissiveIntensity = skinI; }

    // lights: nav lights steady, strobes double-flash every 1.2 s, beacon pulses; all brighter at night
    const n = env.night, day = 1 - n;
    const nav = 0.35 + 0.65 * n;
    this.navL.material.opacity = this.navR.material.opacity = nav;
    const ph = t % 1.2, st = ph < 0.05 || (ph > 0.13 && ph < 0.18);
    for (const s of this.strobes) { s.visible = st; s.material.opacity = 0.5 + 0.5 * n; }
    const b = 0.5 + 0.5 * Math.sin(t * 6.3);
    this.beacon.scale.setScalar((0.6 + 1.2 * b) * (0.6 + 0.6 * n));
    // landing light: on at night when low or on the ground
    const want = n > 0.3 && (f.onGround || f.agl < 60) && !f.crashed ? 1 : 0; // final approach and the ground only
    this.land.intensity += (want * 1800 - this.land.intensity) * Math.min(1, dt * 4);
    this.landGlow.material.opacity = (this.land.intensity / 1800) * (0.4 + 0.6 * n);
    this.landGlow.visible = this.land.intensity > 10;
    void day;

    // crash: thick dark smoke and a burst of dust
    if (this.smoking && this.crashPos) {
      if (this.burst) {
        for (let i = 0; i < 40; i++) this.puff(this.crashPos, 0xa08a6a, 2.5, 2 + Math.random() * 2,
          new THREE.Vector3((Math.random() - 0.5) * 8, Math.random() * 2, (Math.random() - 0.5) * 8), 2.5, 0.55);
        this.burst = 0;
      }
      if (this.puffs.length < 220 && Math.random() < dt * 30) {
        v1.copy(this.crashPos).add(new THREE.Vector3((Math.random() - 0.5) * 2, 1, (Math.random() - 0.5) * 2));
        this.puff(v1, 0x2a2a2a, 3, 7 + Math.random() * 3, new THREE.Vector3((Math.random() - 0.5) * 0.8 + 1.2, 2.5 + Math.random(), (Math.random() - 0.5) * 0.8), 3.5, 0.7);
      }
    }
    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const p = this.puffs[i]; p.t += dt;
      const k = p.t / p.life;
      if (k >= 1) { this.scene.remove(p.s); this.pool.push(p.s); this.puffs.splice(i, 1); continue; }
      p.s.position.addScaledVector(p.v, dt); p.v.multiplyScalar(1 - dt * 0.6);
      p.s.scale.setScalar(p.size * (1 + p.grow * k));
      p.s.material.opacity = p.alpha * (k < 0.1 ? k / 0.1 : 1 - (k - 0.1) / 0.9);
      p.s.material.color.copy(p.s.userData.base).multiplyScalar(1 - 0.85 * env.night); // smoke is lit by the sky
    }
  }
}

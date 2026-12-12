import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PlaneFx } from './planeFx.js';
import { PlaneAudio } from './planeAudio.js';

/**
 * Flyable Cessna 172P (G toggles walk/fly ↔ plane). Same flight model as ~/repos/lebanon-flight
 * (point mass with real mass, wing area, lift curve, stall, drag polar and power-limited thrust; attitude
 * from control rates plus natural stability), here in the local frame: x east, y up, z south.
 * Model: public/models/c172p.glb, the FlightGear c172p (GPL-2.0), converted to glTF.
 * glTF axes of the model: x forward, y up, z right.
 *
 * Keys: ↑↓ / W S pitch (↓/S pulls up), ← → / A D roll, Q E rudder, Shift/Ctrl throttle, F/V flaps,
 * [ ] trim, B/Space brakes, C camera (chase / cockpit), R restart, N mute.
 * Mouse: hold the right (or middle) button and drag to look around without steering; let go to look ahead
 * again. Wheel: chase camera distance. Looks and sounds: planeFx.js, planeAudio.js.
 */

const G = 9.81, DEG = Math.PI / 180;
const A = {
  // power, static thrust and drag tuned for speed, far from the real 119 kW / 2.6 kN / cd0 0.034: about 380 kt flat out
  mass: 1043, wingArea: 16.2, power: 3e6, propEff: 0.78, staticThrust: 8000,
  cd0: 0.022, k: 0.055, clAlpha: 4.9, cl0: 0.28, stallAlpha: 15.5 * DEG,
  flapCl: [0, 0.28, 0.5, 0.65], flapCd: [0, 0.008, 0.02, 0.04], gearHeight: 1.37,
};
const UP = new THREE.Vector3(0, 1, 0), EAST = new THREE.Vector3(1, 0, 0), NORTH = new THREE.Vector3(0, 0, -1);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const t1 = new THREE.Vector3(), t2 = new THREE.Vector3(), t3 = new THREE.Vector3();
// collision points in the plane's frame: metres forward, up, right; and whether they may not touch the terrain
const COLLIDE_PTS = [
  [2.0, 0, 0, true], [1.2, 0.9, 0, true],             // spinner, cabin roof
  [-1.0, 0.5, -5.5, true], [-1.0, 0.5, 5.5, true],    // wingtips
  [-1.0, 0.6, -2.8, false], [-1.0, 0.6, 2.8, false],  // mid-wing
  [-5.8, 1.0, 0, true], [-5.4, -0.3, 0, false],       // top of the fin, tail
  [0.3, -1.3, -1.2, false], [0.3, -1.3, 1.2, false],  // main wheels
];

export class Flight {
  constructor() {
    this.pos = new THREE.Vector3(); this.vel = new THREE.Vector3();
    this.F = new THREE.Vector3(); this.U = new THREE.Vector3(); this.R = new THREE.Vector3();
    this.rates = { p: 0, q: 0, r: 0 };
    this.controls = { elevator: 0, aileron: 0, rudder: 0, throttle: 0, flaps: 0, brake: 0, trim: 0 };
    this.groundHeight = 0; this.onGround = false; this.crashed = null; this.rpm = 0; this.stalled = false;
    this.groundSlope = 1; this.water = false; this.paved = true; // set by Plane each frame: ground normal's up
    // component, sea below, on an airport (runway, taxiway, apron)
    this.alpha = 0; this.beta = 0; this.airspeed = 0; this.vs = 0; this.agl = 0;
  }

  reset({ x, y, z, heading, speed = 0, onGround = false }) {
    this.pos.set(x, y, z);
    const h = heading * DEG;
    this.F.copy(NORTH).multiplyScalar(Math.cos(h)).addScaledVector(EAST, Math.sin(h)).normalize();
    this.vel.copy(this.F).multiplyScalar(speed);
    this.U.copy(UP);
    this.R.crossVectors(this.F, this.U);
    if (!onGround) { this.F.applyAxisAngle(this.R, 2 * DEG); this.U.crossVectors(this.R, this.F); }
    this.rates = { p: 0, q: 0, r: 0 };
    this.onGround = onGround; this.crashed = null;
    Object.assign(this.controls, { throttle: onGround ? 0 : 0.72, flaps: 0, trim: onGround ? 0.25 : 0.15, elevator: 0, aileron: 0, rudder: 0 });
    this.rpm = onGround ? 800 : 2300;
  }

  attitude() {
    const heading = (Math.atan2(this.F.dot(EAST), this.F.dot(NORTH)) / DEG + 360) % 360;
    const pitch = Math.asin(clamp(this.F.y, -1, 1)) / DEG;
    const roll = Math.atan2(-this.R.y, this.U.y) / DEG;
    return { heading, pitch, roll };
  }

  step(dt) {
    if (this.crashed) return;
    const n = Math.max(1, Math.ceil(dt * 120));
    for (let i = 0; i < n; i++) this.substep(Math.min(dt / n, 0.05));
  }

  substep(dt) {
    const c = this.controls;
    const rho = 1.225 * Math.exp(-this.pos.y / 8500);
    const V = this.vel.length();
    const vf = this.vel.dot(this.F), vu = this.vel.dot(this.U), vr = this.vel.dot(this.R);
    const alpha = V > 1 ? Math.atan2(-vu, Math.max(vf, 0.1)) : 0;
    const beta = V > 1 ? Math.atan2(vr, Math.max(Math.abs(vf), 0.1)) : 0;
    const q = 0.5 * rho * V * V;
    const flap = Math.round(c.flaps);
    const aS = A.stallAlpha + flap * 0.01;
    let cl = alpha < aS ? A.cl0 + A.clAlpha * alpha : (A.cl0 + A.clAlpha * aS) * Math.max(0.55, 1 - (alpha - aS) * 2.2);
    if (alpha < -0.25) cl = A.cl0 + A.clAlpha * -0.25;
    cl += A.flapCl[flap];
    this.stalled = alpha > aS && V > 5;
    const cd = A.cd0 + A.flapCd[flap] + A.k * cl * cl + (this.stalled ? 0.15 : 0);

    const force = t3.set(0, -A.mass * G, 0);
    if (V > 0.5) {
      const vhat = t1.copy(this.vel).divideScalar(V);
      const ldir = t2.copy(this.U).addScaledVector(vhat, -this.U.dot(vhat));
      if (ldir.lengthSq() > 1e-6) force.addScaledVector(ldir.normalize(), q * A.wingArea * cl);
      force.addScaledVector(vhat, -q * A.wingArea * cd);
      force.addScaledVector(this.R, -q * A.wingArea * 0.6 * beta);
    }
    const thr = clamp(c.throttle, 0, 1);
    force.addScaledVector(this.F, Math.min(A.staticThrust * thr, (A.power * A.propEff * thr) / Math.max(V, 1)));
    this.rpm += (700 + 1750 * thr + Math.min(V, 60) * 9 - this.rpm) * Math.min(1, dt * 2);

    const eff = clamp(q / 1500, 0, 1.4);
    const tail = Math.min(1.6, eff + 0.25 * thr);
    // the trim holds the nose at the angle of attack for level flight at this speed (at low speed, the
    // Cessna's fixed trim angle), so the plane neither balloons up nor sinks as it gets faster
    const alpha1g = (A.mass * G / (Math.max(q, 50) * A.wingArea) - A.cl0 - A.flapCl[flap]) / A.clAlpha;
    // minus a share of the climb angle, which damps the slow up-and-down swing at high speed (hands off: level)
    const gamma = V > 1 ? Math.asin(clamp(this.vel.y / V, -1, 1)) : 0;
    const trimAlpha = Math.min((2 + c.trim * 8) * DEG + flap * 0.012, alpha1g + c.trim * 2 * DEG - 0.6 * gamma);
    let qCmd = c.elevator * 0.75 * tail + (this.onGround ? 0 : 2.2 * (trimAlpha - alpha) * Math.min(eff, 1));
    let pCmd = c.aileron * 0.85 * eff;
    let rCmd = c.rudder * 0.45 * tail + (this.onGround ? 0 : 3 * beta * Math.min(eff, 1));
    if (this.stalled && !this.onGround) { qCmd -= 0.6; pCmd += Math.sin(performance.now() / 700) * 0.4; }
    if (this.onGround) { rCmd = c.rudder * 0.6 * Math.min(1, Math.abs(vf) / 6) * Math.sign(vf || 1); pCmd = 0; }
    const k = Math.min(1, dt * 5);
    this.rates.q += (qCmd - this.rates.q) * k;
    this.rates.p += (pCmd - this.rates.p) * k;
    this.rates.r += (rCmd - this.rates.r) * k;

    this.vel.addScaledVector(force, dt / A.mass);
    this.pos.addScaledVector(this.vel, dt);
    this.F.applyAxisAngle(this.R, this.rates.q * dt); this.U.applyAxisAngle(this.R, this.rates.q * dt);
    this.U.applyAxisAngle(this.F, this.rates.p * dt);
    this.F.applyAxisAngle(this.U, -this.rates.r * dt);
    this.orthonormalize();
    this.ground(dt);
    this.alpha = alpha; this.beta = beta; this.airspeed = V; this.vs = this.vel.y;
  }

  orthonormalize() {
    this.F.normalize();
    this.R.crossVectors(this.F, this.U).normalize();
    this.U.crossVectors(this.R, this.F).normalize();
  }

  ground(dt) {
    this.agl = this.pos.y - A.gearHeight - this.groundHeight;
    if (this.agl > 0.02) { this.onGround = false; return; }
    const vDown = -this.vel.y;
    const { pitch, roll } = this.attitude();
    const hs = Math.hypot(this.vel.x, this.vel.z); // ground speed
    if (!this.onGround) {
      if (this.water) return this.crash('Ditched in the sea');
      if (this.groundSlope < 0.94) return this.crash('Flew into the mountainside');
      if (hs > (this.paved ? 72 : 36)) return this.crash(this.paved ? `Hit the runway at ${Math.round(hs * 1.944)} kt` : `Crash-landed off the runway at ${Math.round(hs * 1.944)} kt`);
      if (vDown > 4.5) return this.crash(`Hit the ground at ${(vDown * 196.85).toFixed(0)} ft/min`);
      if (Math.abs(roll) > 25) return this.crash('Wing hit the ground');
      if (pitch < -8) return this.crash('Nose-first into the ground');
    } else if (Math.abs(roll) > 35 || pitch < -15) return this.crash('Crashed');
    else if ((this.groundSlope < 0.9 && hs > 15) || (!this.paved && hs > 36)) return this.crash('Ran off onto rough ground');
    this.onGround = true;
    this.pos.y -= this.agl;
    const fh = t1.set(this.F.x, 0, this.F.z).normalize();
    let along = this.vel.dot(fh);
    const up = Math.max(0, this.vel.y);
    const lift = Math.min(1, (0.5 * 1.225 * along * along * A.wingArea * (A.cl0 + A.flapCl[Math.round(this.controls.flaps)])) / (A.mass * G));
    const decel = (0.03 + this.controls.brake * 0.45) * G * (1 - lift);
    along = Math.sign(along) * Math.max(0, Math.abs(along) - decel * dt);
    this.vel.copy(fh).multiplyScalar(along); this.vel.y = up;
    if (pitch > 0.05 && this.controls.elevator < 0.3) {
      const s = -Math.min(pitch, 5 * dt * (1 - lift)) * DEG;
      this.F.applyAxisAngle(this.R, s); this.U.applyAxisAngle(this.R, s);
    }
    if (Math.abs(roll) > 0.05) this.U.applyAxisAngle(this.F, -roll * DEG * Math.min(1, dt * 6));
    if (pitch < 0 || pitch > 13) {
      const d = ((pitch < 0 ? 0 : 13) - pitch) * DEG;
      this.F.applyAxisAngle(this.R, d); this.U.applyAxisAngle(this.R, d);
      if ((pitch < 0 && this.rates.q < 0) || (pitch > 13 && this.rates.q > 0)) this.rates.q = 0;
    }
    this.rates.p = 0;
    this.orthonormalize();
  }

  crash(reason) { this.crashed = reason; this.vel.set(0, 0, 0); this.rates = { p: 0, q: 0, r: 0 }; }
}

export class Plane {
  /** @param groundAt (x, z) => ground/roof height in metres */
  constructor(scene, camera, groundAt) {
    this.scene = scene; this.camera = camera; this.groundAt = groundAt;
    this.flight = new Flight();
    this.active = false;
    this.view = 'chase';
    this.keys = new Set();
    this.camPos = new THREE.Vector3();
    this.propAngle = 0;
    this.root = new THREE.Group(); this.root.visible = false; this.root.matrixAutoUpdate = false;
    scene.add(this.root);
    this.ready = new GLTFLoader().loadAsync(`${import.meta.env.BASE_URL}models/c172p.glb`).then((g) => {
      g.scene.traverse((o) => {
        if (o.isMesh) {
          o.castShadow = true; o.frustumCulled = false;
          // white paint under the city's strong sun + sky light blew out to pure white; real white paint
          // reflects ~75%, and a little gloss gives the fuselage its highlight back
          for (const m of [].concat(o.material)) {
            if (!m.color || m.transparent) continue;
            m.color.multiplyScalar(0.72);
            if ('roughness' in m) m.roughness = Math.min(m.roughness, 0.45);
            if ('envMapIntensity' in m) m.envMapIntensity = 1.6;
          }
        }
        if (o.name === 'glass_inside' || o.name === 'propDisc') o.visible = false;
      });
      this.prop = g.scene.getObjectByName('prop');
      this.root.add(g.scene);
      this.fx = new PlaneFx(scene, g.scene);
    });
    this.audio = new PlaneAudio();
    this.env = () => ({ night: 0, wet: 0, rain: 0, cover: 0, flash: 0 }); // set by lebanon.js from the weather
    // mouse look: yaw/pitch away from straight ahead (radians), chase distance (metres)
    this.look = { yaw: 0, pitch: 0, dragging: false, x: 0, y: 0 };
    this.chaseDist = 16;
    addEventListener('pointerdown', (e) => {
      if (!this.active || e.target.tagName !== 'CANVAS' || (e.button !== 2 && e.button !== 1)) return;
      Object.assign(this.look, { dragging: true, x: e.clientX, y: e.clientY }); e.preventDefault();
    });
    addEventListener('pointermove', (e) => {
      const L = this.look; if (!L.dragging) return;
      L.yaw -= (e.clientX - L.x) * 0.006; L.pitch = clamp(L.pitch - (e.clientY - L.y) * 0.006, -1.3, 1.3);
      L.x = e.clientX; L.y = e.clientY;
    });
    addEventListener('pointerup', (e) => { if (e.button === 2 || e.button === 1) this.look.dragging = false; });
    addEventListener('contextmenu', (e) => { if (e.target.tagName === 'CANVAS') e.preventDefault(); });
    addEventListener('wheel', (e) => {
      if (!this.active || e.target.tagName !== 'CANVAS') return;
      this.chaseDist = clamp(this.chaseDist * Math.exp(e.deltaY * 0.001), 8, 80);
    }, { passive: true });
    this.hitAt = null; // (x, y, z) -> what solid is there (world.hitAt), set by lebanon.js
    this.paved = () => true; // (x, z) -> on an airport (airports.blocks), set by lebanon.js
    this.shake = 0; this.wasOnGround = false; this.wasCrashed = false; this.lastFlash = 0; this.lastFlaps = 0;
    // crash prompt
    this.crashBox = document.createElement('div');
    this.crashBox.style.cssText = 'position:fixed;left:50%;top:40%;transform:translate(-50%,-50%);padding:16px 22px;border-radius:14px;background:rgba(10,14,20,.72);color:#fff;font:15px/1.5 system-ui,sans-serif;text-align:center;display:none;z-index:25';
    this.crashBox.innerHTML = '<div class="why" style="font-weight:600;color:#ff8a7a;margin-bottom:10px"></div><button style="font:600 14px system-ui;padding:8px 16px;border-radius:9px;border:0;background:#d9a531;color:#201400;cursor:pointer">R · Restart</button>';
    this.crashBox.querySelector('button').onclick = () => this.press('KeyR');
    document.body.appendChild(this.crashBox);
    this.hud = document.createElement('div');
    this.hud.className = 'plane-hud';
    this.hud.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);padding:8px 14px;border-radius:10px;background:rgba(10,14,20,.62);color:#fff;font:13px/1.5 system-ui,sans-serif;display:none;text-align:center;pointer-events:none;z-index:20;white-space:nowrap';
    document.body.appendChild(this.hud);
    addEventListener('keydown', (e) => {
      if (!this.active) return;
      if (!this.keys.has(e.code)) this.press(e.code);
      this.keys.add(e.code);
      if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
  }

  press(code) {
    const c = this.flight.controls;
    if (code === 'KeyF') c.flaps = Math.min(3, Math.round(c.flaps) + 1);
    if (code === 'KeyV') c.flaps = Math.max(0, Math.round(c.flaps) - 1);
    if (code === 'KeyC') this.view = this.view === 'chase' ? 'cockpit' : 'chase';
    if (code === 'KeyR') { this.flight.reset(this.spawn); this.fx?.clearCrash(); if (this.spawn.onGround) this.audio.startup(); }
  }

  /** Start flying from the camera's spot: in the air, heading where the camera looks. */
  /** Parked on the ground (a runway threshold), engine idling, ready for take-off. */
  startOnGround(x, z, heading) {
    const g = this.groundAt(x, z);
    this.spawn = { x, y: g + 1.37, z, heading, speed: 0, onGround: true };
    this.flight.reset(this.spawn);
    this.active = true; this.root.visible = true; this.hud.style.display = 'block';
    this.fresh = true; this.fx?.clearCrash(); this.audio.startup();
  }

  start(from) {
    const dir = new THREE.Vector3(); this.camera.getWorldDirection(dir);
    const heading = (Math.atan2(dir.x, -dir.z) / DEG + 360) % 360;
    const g = this.groundAt(from.x, from.z);
    this.spawn = { x: from.x, y: Math.max(from.y, g + 120), z: from.z, heading, speed: 50 };
    this.flight.reset(this.spawn);
    this.active = true; this.root.visible = true; this.hud.style.display = 'block';
    this.fresh = true; this.fx?.clearCrash();
  }

  /**
   * Points on the plane (nose, wingtips, tail, wheels) against buildings and lamp posts, and the nose, wingtips
   * and fin against the terrain (the wheels and the tail skid are allowed to touch it). Along the path moved
   * this frame too, so a fast plane can't skip through a thin building.
   */
  collide(f) {
    const pts = COLLIDE_PTS, steps = Math.min(6, Math.max(1, Math.ceil(f.vel.length() * 0.016 / 3)));
    for (let s = 0; s < steps; s++) {
      const back = (steps - 1 - s) / steps * 0.016; // earlier positions along this frame's path
      for (const [a, b, c, terrainToo] of pts) {
        t1.copy(f.pos).addScaledVector(f.vel, -back).addScaledVector(f.F, a).addScaledVector(f.U, b).addScaledVector(f.R, c);
        const what = this.hitAt?.(t1.x, t1.y, t1.z);
        if (what) return f.crash(what === 'building' ? 'Hit a building' : 'Hit a lamp post');
        if (terrainToo && t1.y < this.groundAt(t1.x, t1.z) - 0.1) {
          return f.crash(this.groundAt(t1.x, t1.z) < 0.5 ? 'Ditched in the sea' : a > 1 ? 'Flew into the terrain' : 'Wing hit the ground');
        }
      }
    }
  }

  stop() { this.active = false; this.root.visible = false; this.hud.style.display = 'none'; this.crashBox.style.display = 'none'; this.keys.clear(); }

  update(dt) {
    if (!this.active) return;
    dt = Math.min(dt, 0.1);
    const f = this.flight, c = f.controls, has = (...k) => k.some((x) => this.keys.has(x));
    const toward = (v, t, rate) => v + Math.sign(t - v) * Math.min(Math.abs(t - v), rate * dt);
    const pT = (has('ArrowDown', 'KeyS') ? 1 : 0) - (has('ArrowUp', 'KeyW') ? 1 : 0);
    const rT = (has('ArrowRight', 'KeyD') ? 1 : 0) - (has('ArrowLeft', 'KeyA') ? 1 : 0);
    const yT = (has('KeyE') ? 1 : 0) - (has('KeyQ') ? 1 : 0);
    c.elevator = toward(c.elevator, pT, pT ? 1.6 : 3);
    c.aileron = toward(c.aileron, rT, rT ? 2.5 : 4);
    c.rudder = toward(c.rudder, yT, yT ? 2.5 : 4);
    if (has('ShiftLeft', 'ShiftRight')) c.throttle = Math.min(1, c.throttle + dt * 0.45);
    if (has('ControlLeft', 'ControlRight')) c.throttle = Math.max(0, c.throttle - dt * 0.45);
    if (has('BracketRight')) c.trim = Math.min(1, c.trim + dt * 0.3);
    if (has('BracketLeft')) c.trim = Math.max(-1, c.trim - dt * 0.3);
    c.brake = has('KeyB', 'Space') ? 1 : 0;

    f.groundHeight = this.groundAt(f.pos.x, f.pos.z);
    // slope under the plane (5 m either way) and sea, for the touchdown rules
    const gx = (this.groundAt(f.pos.x + 5, f.pos.z) - this.groundAt(f.pos.x - 5, f.pos.z)) / 10;
    const gz = (this.groundAt(f.pos.x, f.pos.z + 5) - this.groundAt(f.pos.x, f.pos.z - 5)) / 10;
    f.groundSlope = 1 / Math.sqrt(1 + gx * gx + gz * gz);
    f.water = f.groundHeight < 0.5;
    f.paved = this.paved(f.pos.x, f.pos.z);
    const vyBefore = f.vel.y;
    f.step(dt);
    if (!f.crashed) this.collide(f);
    const env = this.env(), now = performance.now() / 1000;
    // events: touchdown, crash, lightning
    if (f.onGround && !this.wasOnGround && !f.crashed && vyBefore < -0.6) {
      const k = Math.min(1, -vyBefore / 3.5);
      this.fx?.touchdown(f, k, env.wet > 0.3); this.audio.chirp(0.4 + 0.6 * k); this.shake = Math.max(this.shake, 0.4 + k);
    }
    if (f.crashed && !this.wasCrashed) { this.fx?.crash(f); this.audio.crash(); this.shake = 3; }
    this.wasOnGround = f.onGround; this.wasCrashed = !!f.crashed;
    if (env.flash > 0.3 && this.lastFlash <= 0.3) this.audio.thunder(Math.random());
    this.lastFlash = env.flash;
    const flapsMoving = Math.abs(Math.round(c.flaps) * 10 - (this.fx?.flapAngle ?? 0)) > 0.5;
    if (this.fx) this.fx.cockpit = this.view === 'cockpit';
    this.fx?.update(f, dt, env, now);
    this.audio.update({
      active: this.active, rpm: f.rpm, throttle: c.throttle, airspeed: f.airspeed, onGround: f.onGround,
      groundSpeed: Math.hypot(f.vel.x, f.vel.z), stalled: f.stalled, crashed: !!f.crashed, flapsMoving,
      cockpit: this.view === 'cockpit', rain: env.rain,
    }, dt);
    this.crashBox.style.display = f.crashed ? 'block' : 'none';
    if (f.crashed) this.crashBox.querySelector('.why').textContent = f.crashed;

    // model: glTF x forward, y up, z right
    this.root.matrix.makeBasis(f.F, f.U, f.R).setPosition(f.pos);
    this.root.matrixWorldNeedsUpdate = true;
    if (this.prop) { this.propAngle += (f.rpm / 60) * 2 * Math.PI * dt; this.prop.rotation.x = this.propAngle; }

    // mouse look eases back to straight ahead when the button is let go
    const L = this.look;
    if (!L.dragging) { const k = 1 - Math.exp(-dt * 4); L.yaw -= L.yaw * k; L.pitch -= L.pitch * k; }
    const cam = this.camera;
    if (this.view === 'cockpit') {
      cam.position.copy(f.pos).addScaledVector(f.F, -0.36).addScaledVector(f.U, 0.27).addScaledVector(f.R, -0.21);
      cam.up.copy(f.U);
      const dir = t1.copy(f.F).addScaledVector(f.U, -0.08).normalize().applyAxisAngle(f.U, L.yaw);
      dir.applyAxisAngle(t2.crossVectors(dir, f.U).normalize(), L.pitch);
      cam.lookAt(t3.copy(cam.position).add(dir));
    } else {
      const v = f.vel.lengthSq() > 64 ? t1.copy(f.vel).normalize() : t1.copy(f.F);
      const d = this.chaseDist;
      const off = t2.copy(v).multiplyScalar(-d).addScaledVector(UP, 4 * (d / 16));
      off.applyAxisAngle(UP, L.yaw);
      off.applyAxisAngle(t3.crossVectors(off, UP).normalize(), -L.pitch);
      const want = off.add(f.pos);
      // the chase camera trails smoothly, but follows the mouse directly
      if (this.fresh || L.dragging || Math.abs(L.yaw) > 0.02) this.camPos.copy(want); else this.camPos.lerp(want, 1 - Math.exp(-dt * 6));
      const minY = this.groundAt(this.camPos.x, this.camPos.z) + 1.5;
      if (this.camPos.y < minY) this.camPos.y = minY;
      cam.position.copy(this.camPos);
      cam.up.copy(UP);
      cam.lookAt(t3.copy(f.pos).addScaledVector(f.U, 1.2));
    }
    // camera shake: turbulence under cloud and rain, stall buffet, rolling fast, touchdown and crash kicks
    this.shake = Math.max(0, this.shake - dt * 2.5);
    const turb = f.onGround ? Math.min(1, Math.hypot(f.vel.x, f.vel.z) / 40) * 0.25 : (env.cover * 0.35 + env.rain * 0.5) * Math.min(1, f.airspeed / 40);
    const amp = (turb + (f.stalled ? 0.8 : 0) + this.shake) * (this.view === 'cockpit' ? 0.006 : 0.03);
    if (amp > 0 && !f.crashed) {
      const n = (a, b) => Math.sin(now * a) * 0.6 + Math.sin(now * b + 1.7) * 0.4;
      cam.position.addScaledVector(f.U, n(23, 37) * amp).addScaledVector(f.R, n(19, 31) * amp);
      cam.rotateZ(n(13, 29) * amp * 0.6);
    }
    this.fresh = false;
    this.root.visible = true; // the cockpit view looks at the real panel
    const att = f.attitude();
    const warn = f.crashed ? `<b style="color:#ff6b5b">${f.crashed}</b> · R to restart` : f.stalled ? '<b style="color:#ffb340">STALL</b>' : '';
    this.hud.innerHTML = `${Math.round(f.airspeed * 1.944)} kt · ${Math.round(f.pos.y * 3.281)} ft (${Math.round(f.agl * 3.281)} above ground) · `
      + `${String(Math.round(att.heading) % 360).padStart(3, '0')}° · ${Math.round(f.vs * 196.85)} ft/min<br>`
      + `throttle ${Math.round(c.throttle * 100)}% · flaps ${Math.round(c.flaps) * 10}° ${warn ? `· ${warn}` : ''}`;
  }
}

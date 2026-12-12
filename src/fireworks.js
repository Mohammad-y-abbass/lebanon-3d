import * as THREE from 'three';

// Fireworks over Lebanon at night: wedding fireworks over the towns (a Lebanese night sound: most nights,
// busiest Thursday to Sunday from 8 pm to 1 am), a big show over downtown Beirut and the towns at midnight
// on New Year, and a downtown show on Independence Day (22 November) in the evening. ?fireworks forces shows
// whenever it's dark.
//
// Each shell rises on a spark trail and bursts 150-300 m up as one of: peony (a sphere of stars),
// chrysanthemum (stars leaving trails), gold willow (long drooping trails), crackle (white strobing),
// ring. Stars fall under gravity with air drag, burn out and flicker; each burst flashes, and its boom
// reaches you at the speed of sound. All the stars are one point cloud: one draw call.

const MAX = 6000;
const G = 9.81;
const PALETTE = [[1, 0.18, 0.12], [0.2, 0.45, 1], [0.15, 1, 0.35], [1, 0.85, 0.3], [0.85, 0.25, 1], [1, 0.5, 0.1], [0.95, 0.95, 1], [0.2, 0.95, 1]];
const GOLD = [1, 0.62, 0.22];
const DOWNTOWN = [33.9015, 35.5035]; // Zaitunay Bay / downtown waterfront

export class Fireworks {
  constructor(scene, world, audio) {
    this.world = world; this.audio = audio;
    this.force = new URLSearchParams(location.search).has('fireworks');
    // particle state on the CPU, written into one point cloud
    this.p = new Float32Array(MAX * 3); this.v = new Float32Array(MAX * 3); this.c = new Float32Array(MAX * 3);
    this.life = new Float32Array(MAX); this.age = new Float32Array(MAX); this.size = new Float32Array(MAX);
    this.kind = new Uint8Array(MAX); // 0 star, 1 trail spark, 2 rising shell, 3 flash
    this.drag = new Float32Array(MAX); this.trail = new Uint8Array(MAX); this.shell = [];
    this.n = 0;
    const g = new THREE.BufferGeometry();
    this.gp = new THREE.BufferAttribute(new Float32Array(MAX * 3), 3); this.gc = new THREE.BufferAttribute(new Float32Array(MAX * 3), 3); this.gs = new THREE.BufferAttribute(new Float32Array(MAX), 1);
    for (const a of [this.gp, this.gc, this.gs]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.gp); g.setAttribute('color', this.gc); g.setAttribute('aSize', this.gs);
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({
      vertexShader: '#include <common>\n#include <logdepthbuf_pars_vertex>\nattribute float aSize; varying vec3 vC; void main() { vC = color; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = clamp(aSize * 2400.0 / -mv.z, 2.5, 90.0); gl_Position = projectionMatrix * mv;\n#include <logdepthbuf_vertex>\n}',
      fragmentShader: '#include <logdepthbuf_pars_fragment>\nvarying vec3 vC; void main() {\n#include <logdepthbuf_fragment>\nfloat r = length(gl_PointCoord - 0.5) * 2.0; float a = pow(max(0.0, 1.0 - r), 2.0) * 0.5 + exp(-r * 7.0); gl_FragColor = vec4(vC * a * 0.8, 1.0); }',
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    this.points.frustumCulled = false; this.points.renderOrder = 6;
    scene.add(this.points);
    this.nextShow = 5 + Math.random() * 20; this.shows = [];
    this.rnd = Math.random;
  }

  emit(x, y, z, vx, vy, vz, col, life, size, kind, drag = 0.25, trail = 0) {
    if (this.n >= MAX) return -1;
    const i = this.n++;
    this.p.set([x, y, z], i * 3); this.v.set([vx, vy, vz], i * 3); this.c.set(col, i * 3);
    this.life[i] = life; this.age[i] = 0; this.size[i] = size; this.kind[i] = kind; this.drag[i] = drag; this.trail[i] = trail;
    return i;
  }

  // a show: shells from one spot, one every 1-4 s
  startShow(x, z, shells, big = false) {
    this.shows.push({ x, z, left: shells, next: 0, big });
  }

  launch(show, camPos) {
    const r = this.rnd;
    const g = this.world.heightAt(show.x, show.z);
    const ox = show.x + (r() - 0.5) * (show.big ? 300 : 40), oz = show.z + (r() - 0.5) * (show.big ? 300 : 40);
    const h = (show.big ? 220 : 150) + r() * 120;
    const vy = Math.sqrt(2 * G * h) * 1.08;
    const i = this.emit(ox, g + 2, oz, (r() - 0.5) * 6, vy, (r() - 0.5) * 6, [1, 0.75, 0.4], vy / G, 1.2, 2, 0.05);
    if (i >= 0) this.shell.push({ i, type: Math.floor(r() * 5), col: PALETTE[Math.floor(r() * PALETTE.length)], col2: PALETTE[Math.floor(r() * PALETTE.length)], big: show.big });
    void camPos;
  }

  burst(s, cam) {
    const r = this.rnd, i = s.i;
    const x = this.p[i * 3], y = this.p[i * 3 + 1], z = this.p[i * 3 + 2];
    const n = (s.big ? 260 : 150) + Math.floor(r() * 90);
    const speed = (s.big ? 62 : 50) + r() * 12; // ~100 m wide bursts
    for (let k = 0; k < n; k++) {
      // even directions on a sphere (or a ring)
      let dx, dy, dz;
      if (s.type === 4) { const a = (k / n) * Math.PI * 2; dx = Math.cos(a); dy = Math.sin(a) * 0.15; dz = Math.sin(a); }
      else { const u = r() * 2 - 1, a = r() * Math.PI * 2, q = Math.sqrt(1 - u * u); dx = q * Math.cos(a); dy = u; dz = q * Math.sin(a); }
      const sp = speed * (0.85 + r() * 0.3);
      const col = s.type === 2 ? GOLD : s.type === 3 ? [1, 1, 1] : (k % 2 ? s.col : s.col2);
      const life = s.type === 2 ? 3.4 + r() * 1.2 : 1.6 + r() * 0.9;
      this.emit(x, y, z, dx * sp, dy * sp, dz * sp, col, life, s.type === 3 ? 1.6 : 2.2, 0, s.type === 2 ? 1.3 : 0.85, s.type === 1 || s.type === 2 ? 1 : s.type === 3 ? 2 : 0);
    }
    this.emit(x, y, z, 0, 0, 0, [1, 0.9, 0.8], 0.18, 26, 3, 0); // flash
    const dist = Math.hypot(x - cam.x, y - cam.y, z - cam.z);
    this.audio?.boom?.(dist);
  }

  /** env: { night, beirutDate: Date parts { month, day, hour, weekday } } */
  update(dt, cam, env) {
    const r = this.rnd;
    // schedule shows
    if (env.night > 0.6) {
      this.nextShow -= dt;
      const { month, day, hour, weekday } = env.when;
      const newYear = month === 1 && day === 1 && hour < 1;
      const independence = month === 11 && day === 22 && hour >= 20 && hour < 22;
      if (this.nextShow <= 0) {
        if (newYear || independence) {
          const [dx, dz] = this.world.proj.toXZ(...DOWNTOWN);
          this.startShow(dx, dz, 40, true);
          this.nextShow = newYear ? 6 + r() * 6 : 40;
          if (newYear) this.weddingNear(cam, 12);
        } else {
          this.weddingNear(cam, 8 + Math.floor(r() * 12));
          const busy = [4, 5, 6, 0].includes(weekday) && (hour >= 20 || hour < 1);
          this.nextShow = this.force ? 15 + r() * 15 : busy ? 40 + r() * 60 : 120 + r() * 180;
        }
      }
    }
    // run shows
    for (let k = this.shows.length - 1; k >= 0; k--) {
      const s = this.shows[k];
      s.next -= dt;
      if (s.next <= 0 && s.left > 0) {
        this.launch(s, cam); s.left--;
        s.next = s.big ? 0.4 + r() * 1.2 : 1 + r() * 3;
        if (r() < 0.25) s.next = 0.2; // pairs fired together
      }
      if (s.left <= 0) this.shows.splice(k, 1);
    }
    // simulate
    const p = this.p, v = this.v;
    for (let i = 0; i < this.n; i++) {
      this.age[i] += dt;
      const k = this.kind[i];
      if (k === 2) {
        // rising shell: trail of sparks, burst at the top
        if (r() < 0.8) this.emit(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], (r() - 0.5) * 2, -2, (r() - 0.5) * 2, [1, 0.6, 0.25], 0.5 + r() * 0.4, 0.5, 1, 1.5);
      } else if (k === 0 && this.trail[i] === 1 && r() < 0.5) {
        this.emit(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], 0, -1, 0, [this.c[i * 3] * 0.6, this.c[i * 3 + 1] * 0.5, this.c[i * 3 + 2] * 0.4], 0.6 + r() * 0.6, 0.7, 1, 2);
      }
      const dr = Math.exp(-this.drag[i] * dt);
      v[i * 3] *= dr; v[i * 3 + 1] = v[i * 3 + 1] * dr - G * dt * (k === 2 ? 1 : 0.6); v[i * 3 + 2] *= dr;
      p[i * 3] += v[i * 3] * dt; p[i * 3 + 1] += v[i * 3 + 1] * dt; p[i * 3 + 2] += v[i * 3 + 2] * dt;
    }
    // shells reaching the top burst
    for (let k = this.shell.length - 1; k >= 0; k--) {
      const s = this.shell[k];
      if (this.age[s.i] >= this.life[s.i] - 0.05) { this.burst(s, cam); this.shell.splice(k, 1); }
    }
    // remove the dead (swap with last), keeping shell indices valid
    for (let i = this.n - 1; i >= 0; i--) {
      if (this.age[i] < this.life[i]) continue;
      const last = --this.n;
      if (i !== last) {
        for (const a of [this.p, this.v, this.c]) { a[i * 3] = a[last * 3]; a[i * 3 + 1] = a[last * 3 + 1]; a[i * 3 + 2] = a[last * 3 + 2]; }
        this.life[i] = this.life[last]; this.age[i] = this.age[last]; this.size[i] = this.size[last]; this.kind[i] = this.kind[last]; this.drag[i] = this.drag[last]; this.trail[i] = this.trail[last];
        for (const s of this.shell) if (s.i === last) s.i = i;
      }
    }
    // write the point cloud: brightness fades as each star burns out; crackle stars strobe
    const gp = this.gp.array, gc = this.gc.array, gs = this.gs.array;
    for (let i = 0; i < this.n; i++) {
      const t = this.age[i] / this.life[i];
      let b = this.kind[i] === 3 ? 6 * (1 - t) : this.kind[i] === 1 ? 0.6 * (1 - t) : Math.min(1, (1 - t) * 2.2) * 1.7;
      if (this.trail[i] === 2) b *= r() < 0.5 ? 2.2 : 0.1;
      else if (this.kind[i] === 0 && t > 0.6) b *= 0.6 + 0.4 * r(); // flicker as they burn out
      gp[i * 3] = this.p[i * 3]; gp[i * 3 + 1] = this.p[i * 3 + 1]; gp[i * 3 + 2] = this.p[i * 3 + 2];
      gc[i * 3] = this.c[i * 3] * b; gc[i * 3 + 1] = this.c[i * 3 + 1] * b; gc[i * 3 + 2] = this.c[i * 3 + 2] * b;
      gs[i] = this.size[i];
    }
    this.points.geometry.setDrawRange(0, this.n);
    this.gp.needsUpdate = this.gc.needsUpdate = this.gs.needsUpdate = true;
    this.points.visible = this.n > 0;
  }

  // a wedding show over a lit town 2-8 km from the camera
  weddingNear(cam, shells) {
    const r = this.rnd, meta = this.world.meta, T = this.world.T;
    for (let tries = 0; tries < 30; tries++) {
      const a = r() * Math.PI * 2, d = 2000 + r() * 6000;
      const x = cam.x + Math.cos(a) * d, z = cam.z + Math.sin(a) * d;
      const t = meta.tiles[`${Math.floor(x / T)}_${Math.floor(z / T)}`];
      if (!t?.b || t.b < 60 || this.world.heightAt(x, z) < 2) continue;
      this.startShow(x, z, shells);
      return;
    }
  }
}

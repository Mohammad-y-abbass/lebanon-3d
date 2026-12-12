import * as THREE from 'three';

// Birds by day: gull flocks working the coast near you (flapping, gliding, wheeling), and a few eagles
// (Bonelli's eagles nest in the Qadisha cliffs) soaring in slow circles high over the valley. One instanced
// mesh; the wing beat is done in the vertex shader from a per-bird phase and flap amount.

const GULLS = 40, EAGLES = 4;
const QADISHA = [34.262, 35.955];

// a bird: body along +x, wings along +-z; vertex colour; aWing = 0 on the body, 1 at the wingtip
function birdGeo() {
  const P = [], C = [], W = [];
  const tri = (a, b, c, col, wa, wb, wc) => { P.push(...a, ...b, ...c); for (let i = 0; i < 3; i++) C.push(...col); W.push(wa, wb, wc); };
  const body = [0.92, 0.92, 0.9], tip = [0.12, 0.12, 0.13], grey = [0.62, 0.65, 0.68];
  // body: a thin double-sided diamond
  tri([0.55, 0, 0], [-0.1, 0.07, 0], [-0.45, 0, 0], body, 0, 0, 0);
  tri([0.55, 0, 0], [-0.45, 0, 0], [-0.1, -0.06, 0], body, 0, 0, 0);
  for (const s of [1, -1]) {
    // inner wing and outer wing (the outer one flexes more), swept back a little
    tri([0.12, 0, 0], [-0.12, 0, 0], [0.05, 0.02, 0.55 * s], grey, 0, 0, 0.5);
    tri([-0.12, 0, 0], [-0.12, 0.02, 0.55 * s], [0.05, 0.02, 0.55 * s], grey, 0, 0.5, 0.5);
    tri([0.05, 0.02, 0.55 * s], [-0.12, 0.02, 0.55 * s], [-0.2, 0.03, 1.0 * s], tip, 0.5, 0.5, 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.setAttribute('aWing', new THREE.Float32BufferAttribute(W, 1));
  g.computeVertexNormals();
  return g;
}

export class Birds {
  constructor(scene, world) {
    this.world = world;
    const n = GULLS + EAGLES;
    const g = birdGeo();
    this.phase = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);
    this.flapA = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);
    this.tint = new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3);
    g.setAttribute('aPhase', this.phase); g.setAttribute('aFlap', this.flapA); g.setAttribute('aTint', this.tint);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide });
    mat.onBeforeCompile = (sh) => {
      sh.vertexShader = 'attribute float aWing, aPhase, aFlap; attribute vec3 aTint;\n' + sh.vertexShader
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          // wing beat: the wing rotates up and down about the body, the outer part lags and bends more
          float beat = sin(aPhase) * aFlap;
          float lift = beat * (0.55 * min(aWing, 0.5) * 2.0 + 0.5 * max(aWing - 0.5, 0.0) * 2.0 * (1.0 + 0.4 * sin(aPhase - 0.6)));
          transformed.y += abs(transformed.z) * lift;`)
        .replace('#include <color_vertex>', '#include <color_vertex>\nvColor.rgb *= aTint;');
    };
    mat.customProgramCacheKey = () => 'birds-v1';
    this.mesh = new THREE.InstancedMesh(g, mat, n);
    this.mesh.frustumCulled = false; this.mesh.castShadow = true;
    scene.add(this.mesh);
    this.birds = [];
    const r = Math.random;
    for (let i = 0; i < n; i++) {
      const eagle = i >= GULLS;
      this.birds.push({ eagle, flock: eagle ? -1 : Math.floor(i / 10), ang: r() * 6.28, rad: 0, h: 0, speed: 0, phase: r() * 6.28, rate: eagle ? 0.8 : 4.5 + r(), flap: 1, glide: 0, ox: (r() - 0.5) * 60, oz: (r() - 0.5) * 60, oy: (r() - 0.5) * 15, x: 0, y: -1000, z: 0 });
      if (eagle) this.tint.setXYZ(i, 0.42, 0.33, 0.24); // brown
    }
    this.tint.needsUpdate = true;
    this.flocks = [];
    const [ex, ez] = world.proj.toXZ(...QADISHA);
    this.eagleHome = [ex, ez];
  }

  // a gull flock centre on the coast near the camera (water here, land within 400 m)
  coastSpot(cam) {
    const W = this.world, r = Math.random;
    for (let t = 0; t < 40; t++) {
      const a = r() * 6.28, d = 200 + r() * 1800;
      const x = cam.x + Math.cos(a) * d, z = cam.z + Math.sin(a) * d;
      if (W.heightAt(x, z) > 0.5) continue;
      // land within 400 m: put the flock ~180 m further out to sea from it, if that's still water
      for (let k = 0; k < 8; k++) {
        const b = (k / 8) * 6.28;
        if (W.heightAt(x + Math.cos(b) * 400, z + Math.sin(b) * 400) > 3) {
          const fx = x - Math.cos(b) * 180, fz = z - Math.sin(b) * 180;
          if (W.heightAt(fx, fz) < 0.5) return [fx, fz];
        }
      }
    }
    return null;
  }

  update(dt, cam, env) {
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3();
    const day = env.day > 0.25;
    this.mesh.visible = day;
    if (!day) return;
    // gull flocks: (re)place any flock that is missing or far from the camera
    for (let f = 0; f < GULLS / 10; f++) {
      const fl = this.flocks[f];
      if (!fl || Math.hypot(fl.x - cam.x, fl.z - cam.z) > 3500) {
        const spot = this.coastSpot(cam);
        this.flocks[f] = spot ? { x: spot[0], z: spot[1], rad: 50 + Math.random() * 90, h: 18 + Math.random() * 35, dir: Math.random() < 0.5 ? 1 : -1 } : { x: 1e9, z: 1e9 };
      }
    }
    this.birds.forEach((b, i) => {
      let cx, cz, base;
      if (b.eagle) {
        cx = this.eagleHome[0] + Math.cos(i * 2.1) * 400; cz = this.eagleHome[1] + Math.sin(i * 2.1) * 400;
        base = this.world.heightAt(cx, cz) + 250 + i * 30; b.rad = 120 + i * 25; b.speed = 13;
      } else {
        const fl = this.flocks[b.flock];
        if (!fl || fl.x > 1e8) { m.makeScale(0, 0, 0); this.mesh.setMatrixAt(i, m); return; }
        cx = fl.x + b.ox; cz = fl.z + b.oz; base = fl.h + b.oy; b.rad = fl.rad * (0.8 + 0.4 * ((i * 0.37) % 1)); b.speed = 11;
      }
      b.ang += (b.speed / b.rad) * dt * (b.eagle ? 1 : this.flocks[b.flock].dir);
      // gulls alternate bursts of flapping with glides; eagles soar on still wings with the odd beat
      b.glide -= dt;
      if (b.glide < -3) b.glide = b.eagle ? 8 + Math.random() * 10 : 1 + Math.random() * 3;
      const flapping = b.glide < 0;
      b.flap += ((flapping ? 1 : 0.06) - b.flap) * Math.min(1, dt * 3);
      b.phase += dt * b.rate * 2 * Math.PI * (flapping ? 1 : 0.3);
      const dir = b.eagle ? 1 : this.flocks[b.flock].dir;
      const x = cx + Math.cos(b.ang) * b.rad, z = cz + Math.sin(b.ang) * b.rad;
      let y = base + Math.sin(b.ang * 2 + i) * (b.eagle ? 20 : 6);
      y = Math.max(y, this.world.heightAt(x, z) + (b.eagle ? 120 : 15)); // never into the ground
      const heading = Math.atan2(Math.cos(b.ang) * dir, -Math.sin(b.ang) * dir);
      e.set(0, heading, dir * (b.eagle ? 0.35 : 0.25), 'YXZ'); // banked into the turn
      q.setFromEuler(e);
      const size = b.eagle ? 1.9 : 0.68; // half span, m: eagle ~1.9 m wingspan x2, gull ~1.35 m
      m.compose(p.set(x, y, z), q, s.set(size, size, size));
      this.mesh.setMatrixAt(i, m);
      this.phase.array[i] = b.phase; this.flapA.array[i] = b.flap * (b.eagle ? 0.35 : 0.8);
    });
    this.mesh.instanceMatrix.needsUpdate = true; this.phase.needsUpdate = true; this.flapA.needsUpdate = true;
  }
}

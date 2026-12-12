import * as THREE from 'three';
import { patchMaterial, NOISE_GLSL } from '../shaders.js';

// Runways, taxiways and aprons (public/data/lb/airports.json, from pipeline/airports.mjs). The terrain under
// them is already levelled to the runway profile, so these are thin painted surfaces laid on top.
// Runway markings follow ICAO Annex 14: threshold bars, designator numbers, centreline dashes,
// touchdown-zone and aiming-point marks, edge lines. All drawn in the shader from runway coordinates.

const LIFT_RWY = 0.14, LIFT_TWY = 0.1, LIFT_APRON = 0.08;

function asphaltTex() {
  const t = new THREE.TextureLoader().load(`${import.meta.env.BASE_URL}textures/asphalt_02_diffuse.jpg`);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}

// Designator ("17", "06L") as white digits on transparent, 12 m wide x 9 m long on the runway.
function numberTexture(text) {
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 192;
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.font = 'bold 170px "DejaVu Sans Condensed", "Arial Narrow", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.save(); g.translate(128, 96); g.scale(0.8, 1.05); g.fillText(text, 0, 8); g.restore();
  const t = new THREE.CanvasTexture(cv);
  t.anisotropy = 8;
  return t;
}

const RUNWAY_GLSL = /* glsl */ `
uniform float uL, uW, uConc;
uniform sampler2D uAsph, uNumA, uNumB;
varying vec2 vRw; // x: metres across (right of the a->b direction), y: metres along from end a
float band(float x, float a, float b) { return step(a, x) * step(x, b); }
// white paint at runway coordinates (across, along), seen from one end (s = metres from that threshold)
float marks(float ac, float s, float L, float W) {
  float a = abs(ac), m = 0.0;
  // threshold: bars 30 m long from 6 m in, 1.8 m wide with 1.8 m gaps, a wider gap on the centreline
  m += band(s, 6.0, 36.0) * band(a, 1.8, W * 0.5 - 3.0) * step(fract((a - 1.8) / 3.6), 0.5);
  // touchdown zone: pairs of 22.5 m bars, 3, 2, 2, 1, 1 per side at 150 m steps; aiming point at 300 m
  float tz = s - 150.0;
  float idx = floor(tz / 150.0), f = tz - idx * 150.0;
  float n = idx < 0.5 ? 3.0 : idx < 2.5 ? 2.0 : idx < 4.5 ? 1.0 : 0.0;
  if (idx == 1.0) n = 0.0; // 300 m: aiming point instead
  m += step(0.0, tz) * step(f, 22.5) * band(a, 9.0, 9.0 + n * 3.0 - 1.2) * step(fract((a - 9.0) / 3.0), 0.6);
  m += band(s, 300.0, 345.0) * band(a, 7.0, 7.0 + min(10.0, W * 0.22));
  // centreline: 30 m dashes, 20 m gaps, from beyond the numbers
  m += step(66.0, s) * band(a, 0.0, 0.45) * step(fract((s - 66.0) / 50.0), 0.6);
  return min(m, 1.0);
}
`;

function runwayMaterial(r, asph) {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0 });
  return patchMaterial(m, {
    key: 'runway-v1',
    uniforms: { uConc: { value: /concrete/.test(r.surface) ? 1 : 0 }, uL: { value: r.length }, uW: { value: r.width }, uAsph: { value: asph }, uNumA: { value: numberTexture(r.ends[0]) }, uNumB: { value: numberTexture(r.ends[1]) } },
    vertex: {
      decl: 'attribute vec2 aRw; varying vec2 vRw;',
      replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvRw = aRw;' },
    },
    fragment: {
      decl: RUNWAY_GLSL + NOISE_GLSL,
      replace: {
        '#include <color_fragment>': /* glsl */ `#include <color_fragment>
          float ac = vRw.x, al = vRw.y;
          vec3 asph = texture(uAsph, vRw / 6.0).rgb;
          vec3 col = mix(vec3(0.11, 0.11, 0.115), vec3(0.3, 0.29, 0.27), uConc) * mix(asph / vec3(0.104, 0.102, 0.09), vec3(1.0), uConc * 0.6);
          col *= 1.0 - uConc * 0.2 * step(0.47, abs(fract(al / 7.5) - 0.5)); // concrete slab joints
          col *= 0.85 + 0.25 * fbm(vRw * vec2(0.05, 0.01));
          // rubber from landings in both touchdown zones
          float sNear = min(al, uL - al);
          float rubber = band(sNear, 120.0, 900.0) * (1.0 - smoothstep(4.0, 11.0, abs(ac))) * smoothstep(0.35, 0.8, fbm(vRw * vec2(0.6, 0.03)));
          col *= 1.0 - 0.55 * rubber;
          float paint = max(marks(ac, al, uL, uW), marks(-ac, uL - al, uL, uW));
          // edge lines
          paint = max(paint, band(abs(ac), uW * 0.5 - 1.4, uW * 0.5 - 0.5));
          // designators, bottom of the digits toward the threshold, read by the landing pilot
          vec2 nA = vec2((ac + 6.0) / 12.0, (al - 46.0) / 9.0);
          vec2 nB = vec2((-ac + 6.0) / 12.0, (uL - al - 46.0) / 9.0);
          if (nA.x > 0.0 && nA.x < 1.0 && nA.y > 0.0 && nA.y < 1.0) paint = max(paint, texture(uNumA, nA).a);
          if (nB.x > 0.0 && nB.x < 1.0 && nB.y > 0.0 && nB.y < 1.0) paint = max(paint, texture(uNumB, nB).a);
          paint *= 0.75 + 0.25 * vnoise(vRw * 1.7); // worn paint
          col = mix(col, vec3(0.82, 0.82, 0.8), paint);
          diffuseColor.rgb = col;`,
        '#include <roughnessmap_fragment>': '#include <roughnessmap_fragment>\nroughnessFactor = 0.85;',
      },
    },
  });
}

export class Airports {
  constructor(scene, world) { this.scene = scene; this.world = world; this.runways = []; this.zones = []; }

  async init() {
    const data = await fetch(`${import.meta.env.BASE_URL}data/lb/airports.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!data) return this;
    this.data = data;
    this.runways = data.runways;
    const group = new THREE.Group();
    group.name = 'airports';
    const asph = asphaltTex();
    const h = (x, z) => this.world.heightAt(x, z);

    for (const r of data.runways) {
      const dx = r.b[0] - r.a[0], dz = r.b[1] - r.a[1], L = Math.hypot(dx, dz);
      const fx = dx / L, fz = dz / L, rx = -fz, rz = fx; // forward, right
      const hw = r.width / 2, pos = [], rw = [], idx = [];
      const STEP = 50, n = Math.ceil(L / STEP);
      for (let i = 0; i <= n; i++) {
        const s = Math.min(L, i * STEP), y = r.h0 + ((r.h1 - r.h0) * s) / L + LIFT_RWY;
        for (const side of [-1, 1]) {
          pos.push(r.a[0] + fx * s + rx * hw * side, y, r.a[1] + fz * s + rz * hw * side);
          rw.push(hw * side, s);
        }
        if (i < n) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('aRw', new THREE.Float32BufferAttribute(rw, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      if (geo.attributes.normal.getY(0) < 0) { geo.index.array.reverse(); geo.computeVertexNormals(); }
      const mesh = new THREE.Mesh(geo, runwayMaterial(r, asph));
      mesh.receiveShadow = true;
      mesh.name = `runway ${r.icao || ''} ${r.ends.join('/')}`;
      group.add(mesh);
      Object.assign(r, { fx, fz, rx, rz });
      this.zones.push((x, z) => { const ox = x - r.a[0], oz = z - r.a[1], s = ox * fx + oz * fz, a = Math.abs(ox * rx + oz * rz); return a < hw + 120 && s > -300 && s < L + 300; });
    }

    // taxiways: one ribbon quad per segment, extended by half the width so the joints are covered
    const tw = { pos: [], uv: [] };
    for (const t of data.taxiways) {
      for (let i = 0; i < t.pts.length - 1; i++) {
        const [ax, az] = t.pts[i], [bx, bz] = t.pts[i + 1], L = Math.hypot(bx - ax, bz - az);
        if (L < 0.5) continue;
        const fx = (bx - ax) / L, fz = (bz - az) / L, rx = -fz * t.width / 2, rz = fx * t.width / 2, e = t.width / 2;
        const p0 = [ax - fx * e, az - fz * e], p1 = [bx + fx * e, bz + fz * e];
        const v = (p, side, s) => { const x = p[0] + rx * side, z = p[1] + rz * side; tw.pos.push(x, Math.max(t.y, h(x, z)) + LIFT_TWY, z); tw.uv.push(side * t.width / 2, s); };
        const quad = [[p0, -1, -e], [p1, -1, L + e], [p0, 1, -e], [p0, 1, -e], [p1, -1, L + e], [p1, 1, L + e]];
        for (const q of quad) v(...q); // double-sided, normals set straight up below
      }
      const xs = t.pts.map((p) => p[0]), zs = t.pts.map((p) => p[1]);
      const box = [Math.min(...xs) - t.width - 30, Math.min(...zs) - t.width - 30, Math.max(...xs) + t.width + 30, Math.max(...zs) + t.width + 30];
      this.zones.push((x, z) => x > box[0] && x < box[2] && z > box[1] && z < box[3] && t.pts.some(([px, pz], i) => i < t.pts.length - 1 && segDist(x, z, px, pz, t.pts[i + 1][0], t.pts[i + 1][1]) < t.width / 2 + 25));
    }
    if (tw.pos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(tw.pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(tw.uv, 2));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(tw.pos.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
      const m = patchMaterial(new THREE.MeshStandardMaterial({ roughness: 0.9, side: THREE.DoubleSide }), {
        key: 'taxiway-v1', uniforms: { uAsph: { value: asph } },
        vertex: { decl: 'varying vec2 vTw; varying vec2 vTP;', replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvTw = uv; vTP = (modelMatrix * vec4(transformed, 1.0)).xz;' } },
        fragment: {
          decl: 'uniform sampler2D uAsph; varying vec2 vTw; varying vec2 vTP;\n' + NOISE_GLSL,
          replace: { '#include <color_fragment>': `#include <color_fragment>
            vec3 col = vec3(0.12, 0.12, 0.12) * (texture(uAsph, vTP / 6.0).rgb / vec3(0.104, 0.102, 0.09)) * (0.85 + 0.25 * fbm(vTP * 0.04));
            col = mix(col, vec3(0.78, 0.6, 0.12), step(abs(vTw.x), 0.3) * (0.8 + 0.2 * vnoise(vTP * 2.0))); // yellow centreline
            diffuseColor.rgb = col;` },
        },
      });
      const mesh = new THREE.Mesh(geo, m);
      mesh.receiveShadow = true; mesh.name = 'taxiways';
      group.add(mesh);
    }

    // aprons: flat concrete with 5 m slab joints
    const ap = [];
    for (const a of data.aprons) {
      const tris = THREE.ShapeUtils.triangulateShape(a.outer.slice(0, -1).map(([x, z]) => new THREE.Vector2(x, z)), []);
      for (const t of tris) {
        const [p, q, r] = t.map((i) => a.outer[i]);
        const up = (q[1] - p[1]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[1] - p[1]) > 0;
        for (const v of up ? [p, q, r] : [p, r, q]) ap.push(v[0], a.y + LIFT_APRON, v[1]);
      }
      const xs = a.outer.map((p) => p[0]), zs = a.outer.map((p) => p[1]);
      const box = [Math.min(...xs) - 30, Math.min(...zs) - 30, Math.max(...xs) + 30, Math.max(...zs) + 30];
      this.zones.push((x, z) => x > box[0] && x < box[2] && z > box[1] && z < box[3]);
    }
    if (ap.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(ap, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(ap.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
      const m = patchMaterial(new THREE.MeshStandardMaterial({ roughness: 0.8, side: THREE.DoubleSide }), {
        key: 'apron-v1',
        vertex: { decl: 'varying vec2 vAP;', replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvAP = (modelMatrix * vec4(transformed, 1.0)).xz;' } },
        fragment: {
          decl: 'varying vec2 vAP;\n' + NOISE_GLSL,
          replace: { '#include <color_fragment>': `#include <color_fragment>
            vec2 j = abs(fract(vAP / 5.0) - 0.5);
            vec3 col = vec3(0.56, 0.55, 0.52) * (0.88 + 0.18 * fbm(vAP * 0.08)) * (0.95 + 0.1 * vnoise(floor(vAP / 5.0) * 3.1));
            col *= 1.0 - 0.25 * step(0.48, max(j.x, j.y));
            diffuseColor.rgb = col;` },
        },
      });
      const mesh = new THREE.Mesh(geo, m);
      mesh.receiveShadow = true; mesh.name = 'aprons';
      group.add(mesh);
    }
    this.scene.add(group);
    this.group = group;
    return this;
  }

  /** true where no tree should grow: runway strips, taxiways, aprons */
  blocks(x, z) { return this.zones.some((f) => f(x, z)); }

  /** Lined up on a runway end, 40 m past the threshold: { x, z, heading, name } */
  runwayStart(i) {
    const list = this.runways.flatMap((r) => [{ r, end: 0 }, { r, end: 1 }]);
    if (!list.length) return null;
    const { r, end } = list[((i % list.length) + list.length) % list.length];
    const [p, f] = end === 0 ? [r.a, 1] : [r.b, -1];
    const s = 40;
    return {
      x: p[0] + r.fx * f * s, z: p[1] + r.fz * f * s,
      heading: ((Math.atan2(r.fx * f, -r.fz * f) * 180) / Math.PI + 360) % 360,
      name: `${r.airport || 'airstrip'}, runway ${r.ends[end]}`,
    };
  }
}

function segDist(x, z, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2));
  return Math.hypot(x - ax - dx * t, z - az - dz * t);
}

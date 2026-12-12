import * as THREE from 'three';
import { NOISE_GLSL, LIGHT_GLSL, patchMaterial } from './shaders.js';
import { SAT_GLSL, satUniforms } from './satellite.js';
import { ATMOS_GLSL, atmos } from './atmosphere.js';

// Weather and night on roads and pavements (src/atmosphere.js): wet surfaces get darker and glossy, with
// puddles in the dips that mirror the sky; snow settles; at night orange sodium street lights leave pools of
// light every ~30 m. puddly = how much water stands (asphalt more than paving).
const ROAD_WEATHER = (puddly, metric) => /* glsl */ `
  float acrossM = ${metric ? 'vRUV.y' : 'vRUV.y * vRW * 0.5'}; // metres from the centre line
  diffuseColor.rgb *= 1.0 - cloudShadow(vWPos);
  float puddle = uWet * smoothstep(0.58, 0.66, fbm(wp * 0.35 + 5.0)) * ${puddly.toFixed(2)};
  rWet = uWet * 0.75 + puddle;
  diffuseColor.rgb *= mix(1.0, 0.55, uWet) * (1.0 - 0.35 * puddle);
  rSnow = snowAt(vWPos, 1.0) * (0.6 + 0.4 * smoothstep(0.15, 0.45, abs(acrossM) / max(vRW, 1.0))); // tracks keep the middle clearer
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.8, 0.82, 0.86), rSnow);
  if (uNight > 0.01 && vRW >= 4.0) {
    float slot = floor(vRUV.x / 31.0 + 0.5);
    float side = mod(slot, 2.0) < 1.0 ? 1.0 : -1.0;
    vec2 lp = vec2(slot * 31.0, side * (vRW * 0.5 + 0.8));
    float d = length(vec2(vRUV.x, acrossM) - lp);
    // a tight pool under each lamp with darker road between; lamps out here and there, and whole stretches
    // dark (Beirut's power cuts)
    float pool = exp(-d * d / 28.0) + 0.06 * exp(-d * d / 220.0);
    if (hash12(vec2(slot, floor(vRW))) < 0.2) pool *= 0.0;
    if (hash12(vec2(floor(slot / 7.0), floor(vRW) + 3.0)) < 0.3) pool *= 0.0;
    // main roads have white LED lamps, the rest orange sodium; the road's own shade, not the photo's pale grey
    vec3 lampC = vRW >= 9.0 ? vec3(0.85, 0.88, 0.95) : vec3(1.0, 0.5, 0.15);
    float shade = 0.25 + 0.5 * dot(diffuseColor.rgb, vec3(0.3, 0.55, 0.15));
    rEmis = lampC * shade * pool * uNight * (1.4 + 1.6 * rWet);
  }
`;
const WEATHER_FRAG = {
  '#include <roughnessmap_fragment>': '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.12, clamp(rWet, 0.0, 1.0) * (1.0 - rSnow));',
  '#include <emissivemap_fragment>': '#include <emissivemap_fragment>\ntotalEmissiveRadiance += rEmis;',
};
const WEATHER_DECL = '\nfloat rWet = 0.0, rSnow = 0.0; vec3 rEmis = vec3(0.0);\n' + ATMOS_GLSL;

// Road surfaces as ribbons draped on the terrain, with sidewalks under the wider ones.
// Layering above ground: sidewalk +0.12 m, road +0.16 m (roads always win at overlaps).

const SIDEWALK_KINDS = new Set(['trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link']);
const FOOT_KINDS = new Set(['footway', 'path', 'steps', 'pedestrian', 'cycleway', 'track']);
const STEP = 3; // resample spacing in metres so ribbons follow the terrain
const CANYON_RANGE = 40;

function resample(pts) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [x0, z0] = pts[i - 1], [x1, z1] = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / STEP));
    for (let k = 1; k <= n; k++) out.push([x0 + ((x1 - x0) * k) / n, z0 + ((z1 - z0) * k) / n]);
  }
  return out;
}

// halfWidth: a number, or (x, z, nx, nz) => [left, right] half widths at that point (nx, nz: left normal).
// metric: v is metres from the centre line instead of -1..1.
function ribbon(target, pts, halfWidth, lift, terrain, extra, walls, metric = false) {
  const p = resample(pts);
  let along = 0;
  const rows = [];
  for (let i = 0; i < p.length; i++) {
    const prev = p[Math.max(0, i - 1)], next = p[Math.min(p.length - 1, i + 1)];
    let dx = next[0] - prev[0], dz = next[1] - prev[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    if (i > 0) along += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
    const nx = -dz, nz = dx; // left side
    const [x, z] = p[i];
    const [wl, wr] = typeof halfWidth === 'function' ? halfWidth(x, z, nx, nz) : [halfWidth, halfWidth];
    const l = [x + nx * wl, z + nz * wl];
    const r = [x - nx * wr, z - nz * wr];
    const yl = terrain.heightAt(...l), yr = terrain.heightAt(...r);
    rows.push({
      l, r, along, yl: yl + lift, yr: yr + lift, vl: metric ? -wl : -1, vr: metric ? wr : 1,
      bl: walls ? walls.blockedBothSides(l[0], l[1], yl, nx, nz, CANYON_RANGE) : 0,
      br: walls ? walls.blockedBothSides(r[0], r[1], yr, nx, nz, CANYON_RANGE) : 0,
    });
  }
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1];
    const quad = [
      [a.l, a.yl, a.along, a.vl, a.bl], [a.r, a.yr, a.along, a.vr, a.br], [b.r, b.yr, b.along, b.vr, b.br],
      [a.l, a.yl, a.along, a.vl, a.bl], [b.r, b.yr, b.along, b.vr, b.br], [b.l, b.yl, b.along, b.vl, b.bl],
    ];
    // make it face up
    const cross = (a.r[0] - a.l[0]) * (b.r[1] - a.l[1]) - (a.r[1] - a.l[1]) * (b.r[0] - a.l[0]);
    if (cross > 0) { [quad[1], quad[2]] = [quad[2], quad[1]]; [quad[4], quad[5]] = [quad[5], quad[4]]; }
    for (const [[x, z], y, u, v, blk] of quad) {
      target.pos.push(x, y, z);
      target.uv.push(u, v);
      target.width.push(extra);
      target.block.push(blk);
    }
  }
}

function build(target, material, name) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(target.pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(target.uv, 2));
  geo.setAttribute('rWidth', new THREE.Float32BufferAttribute(target.width, 1));
  geo.setAttribute('aBlock', new THREE.Float32BufferAttribute(target.block, 1));
  if (target.nrm) geo.setAttribute('normal', new THREE.Float32BufferAttribute(target.nrm, 3));
  else geo.computeVertexNormals();
  geo.computeBoundingSphere();
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = name;
  return mesh;
}

// Round patch of surface at a junction or road end, so crossings and dead ends are not left to the photo.
function disc(target, x, z, radius, lift, terrain, width, block = 0) {
  const N = 12, y0 = terrain.heightAt(x, z) + lift;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const p0 = [x + Math.cos(a0) * radius, z + Math.sin(a0) * radius], p1 = [x + Math.cos(a1) * radius, z + Math.sin(a1) * radius];
    // counter-clockwise seen from above (x east, z south): centre, p1, p0
    for (const [px, pz] of [[x, z], p1, p0]) {
      target.pos.push(px, px === x && pz === z ? y0 : terrain.heightAt(px, pz) + lift, pz);
      target.uv.push(0, 0);
      target.width.push(width);
      target.block.push(block);
    }
  }
}

// `walls` (a WallIndex) is optional: with it, street canyons get ambient occlusion.
/** Road, sidewalk and path ribbons as typed arrays (worker-safe, see src/country/cityWorker.js). */
export function roadData(roads, terrain, walls) {
  const asphalt = { pos: [], uv: [], width: [], block: [] };
  const sidewalk = { pos: [], uv: [], width: [], block: [] };
  const paths = { pos: [], uv: [], width: [], block: [] };
  // junctions: way ends and vertices shared by several ways get a round patch (widest road there)
  const jkey = (x, z) => `${Math.round(x * 2)},${Math.round(z * 2)}`;
  const joints = new Map();
  for (const r of roads) {
    if (FOOT_KINDS.has(r.kind)) continue;
    r.pts.forEach(([x, z], i) => {
      const k = jkey(x, z);
      const j = joints.get(k) || { x, z, n: 0, end: false, w: 0, side: false };
      j.n++; j.end ||= i === 0 || i === r.pts.length - 1; j.w = Math.max(j.w, r.width || 6); j.side ||= SIDEWALK_KINDS.has(r.kind);
      joints.set(k, j);
    });
  }
  for (const j of joints.values()) {
    if (j.n < 2 && !j.end) continue;
    disc(asphalt, j.x, j.z, j.w / 2, 0.155, terrain, 0);
    if (j.side) disc(sidewalk, j.x, j.z, j.w / 2 + 2.2, 0.115, terrain, j.w);
  }
  for (const r of roads) {
    if (FOOT_KINDS.has(r.kind)) {
      ribbon(paths, r.pts, r.width / 2, 0.14, terrain, r.width, walls, true);
      continue;
    }
    ribbon(asphalt, r.pts, r.width / 2, 0.16, terrain, r.width, walls);
    if (SIDEWALK_KINDS.has(r.kind)) {
      // the pavement runs up to the buildings when they are close (otherwise a strip of stretched photo is
      // left between kerb and wall), 2.2 m wide elsewhere
      const hw = r.width / 2;
      const side = (x, z, nx, nz) => {
        if (!walls) return hw + 2.2;
        const hit = walls.raycast(x + nx * hw, z + nz * hw, nx, nz, 12);
        return hit ? hw + Math.max(1.2, hit.dist + 0.4) : hw + 2.2;
      };
      ribbon(sidewalk, r.pts, (x, z, nx, nz) => [side(x, z, nx, nz), side(x, z, -nx, -nz)], 0.12, terrain, r.width, walls, true);
    }
  }
  // flat normal per triangle, computed here (in the worker, for the country view) rather than on the main thread
  const F = (t) => {
    const pos = new Float32Array(t.pos), nrm = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 9) {
      const ax = pos[i + 3] - pos[i], ay = pos[i + 4] - pos[i + 1], az = pos[i + 5] - pos[i + 2];
      const bx = pos[i + 6] - pos[i], by = pos[i + 7] - pos[i + 1], bz = pos[i + 8] - pos[i + 2];
      let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      for (let k = 0; k < 9; k += 3) { nrm[i + k] = nx; nrm[i + k + 1] = ny; nrm[i + k + 2] = nz; }
    }
    return { pos, nrm, uv: new Float32Array(t.uv), width: new Float32Array(t.width), block: new Float32Array(t.block) };
  };
  return { asphalt: F(asphalt), sidewalk: F(sidewalk), paths: F(paths) };
}

export function roadMeshes({ asphalt, sidewalk, paths }) {
  const group = new THREE.Group();
  group.name = 'roads';
  group.add(build(asphalt, asphaltMaterial(), 'asphalt'));
  group.add(build(sidewalk, pavingMaterial(), 'sidewalks'));
  if (paths.pos.length) group.add(build(paths, pavingMaterial(), 'paths'));
  return group;
}

const VERT = {
  decl: 'attribute float rWidth; attribute float aBlock; varying float vRW; varying float vBlock; varying vec2 vRUV; varying vec3 vWPos;',
  replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvRW = rWidth; vBlock = aBlock; vRUV = uv; vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;' },
};
// Beyond the shadow map (110 m around the camera) nothing shades the street: let the buildings that hide
// its sky (vBlock) hide most of its sun too.
const CANYON_FRAG = { '#include <aomap_fragment>': '#include <aomap_fragment>\napplyCanyonLight(reflectedLight, diffuseColor.rgb, vBlock);\n'
  + '{ vec2 cd_ = abs(vWPos.xz - cameraPosition.xz); float so_ = 0.85 * smoothstep(0.15, 0.5, vBlock) * smoothstep(80.0, 105.0, max(cd_.x, cd_.y));\n'
  + '  reflectedLight.directDiffuse *= 1.0 - so_; reflectedLight.directSpecular *= 1.0 - so_; }' };

function asphaltMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.92, envMapIntensity: 0.4, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  // CC0 photo texture (pipeline/fetch-textures.mjs); skipped until it has loaded.
  const { tex, ready } = loadSurface('asphalt_02_diffuse');
  return patchMaterial(m, {
    key: 'asphalt-v7',
    vertex: VERT,
    uniforms: { uAsphalt: { value: tex }, uTexReady: ready, ...satUniforms, ...atmos },
    fragment: {
      decl: 'varying float vRW; varying float vBlock; varying vec2 vRUV; varying vec3 vWPos; uniform sampler2D uAsphalt; uniform float uTexReady;\n' + LIGHT_GLSL + NOISE_GLSL + WEATHER_DECL + SAT_GLSL,
      replace: {
        '#include <color_fragment>': /* glsl */ `
          #include <color_fragment>
          vec2 wp = vWPos.xz;
          float across = abs(vRUV.y);
          // each stretch was laid at a different time: older is paler and greyer
          float age = hash12(vec2(floor(vRUV.x / 45.0), floor(vRW * 3.0)));
          vec3 col = mix(vec3(0.24, 0.235, 0.23), vec3(0.36, 0.35, 0.335), age);
          col *= 0.82 + 0.3 * fbm(wp * 0.3);
          if (uTexReady < 0.5) col *= 0.9 + 0.15 * vnoise(wp * 12.0);
          // worn areas and rectangular repairs in fresher, darker asphalt
          col = mix(col, vec3(0.42, 0.41, 0.39), smoothstep(0.6, 0.72, fbm(wp * 0.08 + 3.0)) * 0.6);
          vec2 pc = vec2(floor(vRUV.x / 3.0), floor(vRUV.y * 2.0));
          if (vRW > 0.0 && hash12(pc + floor(vRW)) < 0.06) col = mix(col, vec3(0.17, 0.17, 0.17), 0.8);
          // cracks, some sealed with black tar
          float cr = abs(vnoise(wp * 0.55 + 11.0) - 0.5);
          float crack = (1.0 - smoothstep(0.0, 0.012, cr)) * smoothstep(0.45, 0.65, fbm(wp * 0.05 + 2.0));
          col = mix(col, vec3(0.08), crack * 0.75);
          float seal = (1.0 - smoothstep(0.0, 0.02, abs(vnoise(wp * 0.25 + 41.0) - 0.5))) * step(0.6, age);
          col = mix(col, vec3(0.06), seal * 0.6);
          // tyre tracks darker, oil drips between them
          col *= 1.0 - 0.1 * smoothstep(0.15, 0.3, across) * (1.0 - smoothstep(0.55, 0.7, across));
          col *= 1.0 - 0.18 * (1.0 - smoothstep(0.0, 0.12, abs(across - 0.45))) * smoothstep(0.55, 0.8, vnoise(wp * 1.3));
          // markings: dashed centre line on wider roads, solid edge lines on main roads, all worn
          float wear = smoothstep(0.25, 0.65, vnoise(wp * 2.0)) * (0.6 + 0.4 * (1.0 - age));
          if (vRW >= 7.0 && abs(vRUV.y) * vRW * 0.5 < 0.08 && fract(vRUV.x / 6.0) < 0.5) col = mix(col, vec3(0.85, 0.85, 0.8), 0.7 * wear);
          if (vRW >= 11.0 && abs(abs(vRUV.y) * vRW * 0.5 - (vRW * 0.5 - 0.6)) < 0.07) col = mix(col, vec3(0.85, 0.85, 0.8), 0.6 * wear);
          // manhole covers now and then
          {
            float slot = floor(vRUV.x / 23.0);
            vec2 mc = vec2(slot * 23.0 + 11.5, (hash12(vec2(slot, vRW)) - 0.5) * 0.6 * vRW * 0.5);
            float md = length(vec2(vRUV.x, vRUV.y * vRW * 0.5) - mc);
            if (vRW >= 5.0 && hash12(vec2(slot, 7.0 + vRW)) < 0.5 && md < 0.36) { col = vec3(0.16, 0.155, 0.15) * (0.8 + 0.4 * step(0.5, fract(vRUV.x * 8.0))); if (md > 0.31) col *= 0.6; }
          }
          // dusty edges
          col = mix(col, vec3(0.45, 0.42, 0.38), smoothstep(0.82, 1.0, across) * 0.6);
          diffuseColor.rgb = srgb(col);
          // photo detail is applied in linear space, normalised by the texture's mean colour
          if (uTexReady > 0.5) diffuseColor.rgb *= mix(vec3(1.0), texture2D(uAsphalt, wp / 3.0).rgb / vec3(0.112, 0.11, 0.098), 0.85);

          // Satellite photo from a distance (src/satellite.js); up close our own surface, the photo has flat cars on it
          { float sd_ = length(wp - cameraPosition.xz); vec4 sat_ = satColor(wp, sd_);
            diffuseColor.rgb = mix(diffuseColor.rgb, satAlbedo(sat_.rgb), sat_.a * smoothstep(70.0, 180.0, sd_) * 0.85); }
        ` + ROAD_WEATHER(1.0, false),
        ...CANYON_FRAG, ...WEATHER_FRAG,
      },
    },
  });
}

const surfaces = new Map(); // one texture per surface, shared by every road material
function loadSurface(name) {
  if (surfaces.has(name)) return surfaces.get(name);
  const ready = { value: 0 };
  const tex = new THREE.TextureLoader().load(`${import.meta.env.BASE_URL}textures/${name}.jpg`, () => { ready.value = 1; });
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  surfaces.set(name, { tex, ready });
  return { tex, ready };
}

function pavingMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.85, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  // Grooved 30 cm concrete tiles (CC0 photo, 1.8 m repeat). Only its brightness is used: the photo is brown.
  const { tex, ready } = loadSurface('square_concrete_pavers_diffuse');
  return patchMaterial(m, {
    key: 'paving-v8',
    vertex: VERT,
    uniforms: { uPavers: { value: tex }, uTexReady: ready, ...satUniforms, ...atmos },
    fragment: {
      decl: 'varying float vRW; varying float vBlock; varying vec2 vRUV; varying vec3 vWPos; uniform sampler2D uPavers; uniform float uTexReady;\n' + LIGHT_GLSL + NOISE_GLSL + WEATHER_DECL + SAT_GLSL,
      replace: {
        '#include <color_fragment>': /* glsl */ `
          #include <color_fragment>
          vec2 wp = vWPos.xz;
          vec3 col = vec3(0.54, 0.525, 0.49) * (0.8 + 0.3 * fbm(wp * 0.35)); // dusty grey, blotchy
          col = mix(col, vec3(0.40, 0.38, 0.35), smoothstep(0.6, 0.75, fbm(wp * 0.9 + 7.0)) * 0.55); // grime
          // 30 cm tiles: each a slightly different shade; some cracked, some missing (bare dirt)
          vec2 ti = floor(wp / 0.3);
          float th = hash12(ti);
          col *= 0.9 + 0.2 * th;
          float broken = smoothstep(0.55, 0.75, fbm(wp * 0.4 + 19.0));
          if (th < 0.18 * broken) col = vec3(0.42, 0.36, 0.29) * (0.8 + 0.3 * vnoise(wp * 6.0)); // missing tile
          else if (th > 1.0 - 0.25 * broken) col *= 1.0 - 0.5 * (1.0 - smoothstep(0.0, 0.015, abs(fract(wp.x / 0.3 + wp.y / 0.3 * 0.7 + th) - 0.5)));
          if (uTexReady < 0.5) {
            vec2 t = fract(wp / 0.3);
            col *= 1.0 - 0.18 * min(step(t.x, 0.05) + step(t.y, 0.05), 1.0);
          }
          diffuseColor.rgb = srgb(col);
          if (uTexReady > 0.5) {
            float l = dot(texture2D(uPavers, wp / 1.8).rgb, vec3(0.2126, 0.7152, 0.0722)) / 0.148;
            diffuseColor.rgb *= mix(1.0, l, 0.9);
          }
          // kerb along the road edge: a 22 cm stone, dusty and chipped, a dark line where its face drops to the
          // gutter; some main roads have it painted in black and white blocks. vRUV.y is metres from the centre.
          {
            float e = abs(vRUV.y) - vRW * 0.5;
            if (e > 0.0 && e < 0.26 && vRW >= 4.0) {
              vec3 kerb = vec3(0.60, 0.59, 0.56) * (0.85 + 0.2 * vnoise(wp * 3.0)) * (0.9 + 0.15 * hash12(floor(vec2(vRUV.x, 3.0))));
              if (vRW >= 10.0 && vnoise(floor(wp / 150.0) + 0.5) > 0.5) kerb = mix(fract(vRUV.x / 1.0) < 0.5 ? vec3(0.78, 0.78, 0.74) : vec3(0.1), kerb, 0.25 + 0.5 * vnoise(wp * 1.5));
              if (hash12(floor(vec2(vRUV.x * 2.0, e * 10.0))) < 0.06) kerb *= 0.6; // chips
              kerb *= 1.0 - 0.08 * step(0.48, abs(fract(vRUV.x / 1.0) - 0.5)); // joints every metre
              diffuseColor.rgb = e < 0.05 ? diffuseColor.rgb * 0.35 : srgb(kerb);
            }
          }

          // Satellite photo from a distance (src/satellite.js); up close our own surface, the photo has flat cars on it
          { float sd_ = length(wp - cameraPosition.xz); vec4 sat_ = satColor(wp, sd_);
            diffuseColor.rgb = mix(diffuseColor.rgb, satAlbedo(sat_.rgb), sat_.a * smoothstep(70.0, 180.0, sd_) * 0.85); }
        ` + ROAD_WEATHER(0.4, true),
        ...CANYON_FRAG, ...WEATHER_FRAG,
      },
    },
  });
}

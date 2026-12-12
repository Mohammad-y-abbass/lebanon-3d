import * as THREE from 'three';

// The sea surface, shared by the open-sea plane and the sea parts of the coastal terrain tiles
// (src/country/world.js), so the coast has no seam.
//
//   waves     eight wind waves from the west (the Mediterranean's usual swell onto the Lebanese coast), each
//             moving at its real deep-water speed (c = sqrt(g / k)), steeper with worse weather; the short
//             ones fade out with distance so the far sea doesn't shimmer
//   by day    the sun's glitter path and the sky's reflection come from the lighting itself (low roughness on
//             the wave normals, the sky as environment map); white crests in rough weather
//   by night  the coast's lights reflected as long shimmering streaks: each pixel follows its reflected ray
//             over a map of where the towns are (buildings per 2 km tile) and picks up their light; the moon's
//             path comes from the lighting like the sun's
//   shore     foam where the water meets the land, moving with the waves

export const seaUniforms = {
  uTime: { value: 0 },
  uSeaState: { value: 0.3 },  // 0 calm .. 1 storm
  uGlowMap: { value: null },  // city light density, one texel per 2 km tile
  uGlowXf: { value: new THREE.Vector4(0, 0, 1, 1) }, // minX, minZ, sizeX, sizeZ (metres)
};

// waves: direction (degrees from east, towards north), wavelength m, relative height
const WAVES = [[8, 68, 1.0], [-22, 37, 0.8], [31, 21, 0.65], [-9, 11.5, 0.5], [47, 6.3, 0.38], [-38, 3.4, 0.3], [17, 1.9, 0.22], [-57, 1.1, 0.16]];

export const SEA_GLSL = /* glsl */ `
uniform float uTime, uSeaState; uniform sampler2D uGlowMap; uniform vec4 uGlowXf;
float cityGlow(vec2 p) {
  vec2 uv = (p - uGlowXf.xy) / uGlowXf.zw;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  return texture2D(uGlowMap, uv).r;
}
// slope of the water (dh/dx, dh/dz) and a crest value for white caps; dist fades out the short waves
vec3 seaSlope(vec2 p, float dist) {
  vec2 g = vec2(0.0); float crest = 0.0;
  float steep = mix(0.32, 0.75, uSeaState);
  ${WAVES.map(([a, L, h], i) => {
    const r = (a * Math.PI) / 180, k = (2 * Math.PI) / L, w = Math.sqrt(9.81 * k);
    return `{
    vec2 d = vec2(${Math.cos(r).toFixed(4)}, ${(-Math.sin(r)).toFixed(4)});
    float ph = dot(d, p) * ${k.toFixed(5)} - uTime * ${w.toFixed(5)} + ${(i * 1.7).toFixed(2)};
    float amp = steep * ${(h / 8).toFixed(4)} * (1.0 - smoothstep(${(L * 25).toFixed(1)}, ${(L * 90).toFixed(1)}, dist));
    g += d * amp * cos(ph);
    crest += amp * max(sin(ph), 0.0);
  }`;
  }).join('\n  ')}
  // irregular ripples on top, so the sum of sines never reads as stripes (gradient of drifting noise)
  for (int o = 0; o < 2; o++) {
    float sc = o == 0 ? 0.09 : 0.31, a = (o == 0 ? 0.05 : 0.025) * steep;
    float fade = 1.0 - smoothstep(o == 0 ? 600.0 : 150.0, o == 0 ? 2500.0 : 700.0, dist);
    if (fade <= 0.0) continue;
    vec2 q = p * sc + vec2(uTime * 0.35 * sc * 9.0, uTime * 0.11);
    float n0 = vnoise(q), nx = vnoise(q + vec2(0.07, 0.0)), nz = vnoise(q + vec2(0.0, 0.07));
    g += vec2(nx - n0, nz - n0) / 0.07 * a * fade;
  }
  return vec3(g, crest);
}
// world-space normal of the water
vec3 seaNormal(vec2 p, float dist) {
  vec3 s = seaSlope(p, dist);
  return normalize(vec3(-s.x, 1.0, -s.y));
}
// coastal lights mirrored in the water at night. Real night water is dark: a lamp shows only on the wave
// facets that tilt its light to the eye, which strings its reflection out into a shimmering streak. So each
// pixel follows its reflected ray over the shore and checks for actual lamps (one in some 30 m cells, more
// where the town map is denser, at random heights): with the waves moving the normals, the hits sparkle.
float seaHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec3 seaCityLights(vec3 wp, vec3 n) {
  vec3 V = normalize(wp - cameraPosition);
  vec3 R = reflect(V, n);
  if (R.y <= 0.0) return vec3(0.0);
  float hl = length(R.xz); if (hl < 1e-3) return vec3(0.0);
  vec2 dir = R.xz / hl; float slope = R.y / hl;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 10; i++) {
    float d = 120.0 * pow(1.45, float(i));            // 120 m .. 3.4 km
    vec2 q = wp.xz + dir * d;
    float g = cityGlow(q);
    if (g < 0.03) continue;
    vec2 c = floor(q / 30.0);
    float h1 = seaHash(c), h2 = seaHash(c + 17.3);
    if (h1 > g * 0.25) continue;                        // no lamp in this cell
    vec2 lp = (c + 0.2 + 0.6 * vec2(h2, seaHash(c + 5.1))) * 30.0;
    float lh = 4.0 + 30.0 * seaHash(c + 9.7);          // street lamp .. window high up
    float sig = 1.5 + d * 0.006;                       // a light's size seen from here
    float dh = slope * d - lh, dl = length(q - lp);
    float w = exp(-(dl * dl + dh * dh) / (sig * sig * 6.0));
    acc += (h2 > 0.65 ? vec3(0.85, 0.9, 1.0) : vec3(1.0, 0.62, 0.3)) * w;
  }
  return acc * 0.35;
}
`;

/** City light map from the tile index (buildings per 2 km tile). */
export function makeGlowMap(meta) {
  const { tx0, tz0, tx1, tz1 } = meta.grid, T = meta.tile;
  const w = tx1 - tx0 + 1, h = tz1 - tz0 + 1;
  const data = new Uint8Array(w * h);
  for (const [key, t] of Object.entries(meta.tiles)) {
    if (!t.b) continue;
    const [x, z] = key.split('_').map(Number);
    data[(z - tz0) * w + (x - tx0)] = Math.round(Math.min(1, Math.sqrt(t.b / 2500)) * 255);
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  seaUniforms.uGlowMap.value = tex;
  seaUniforms.uGlowXf.value.set(tx0 * T, tz0 * T, w * T, h * T);
  return tex;
}

/** The open-sea plane's material: the same water as the coastal tiles. */
export function seaMaterial(patchMaterial, NOISE_GLSL, ATMOS_GLSL, atmos) {
  const m = new THREE.MeshStandardMaterial({ color: 0x0b2a3a, roughness: 0.1, metalness: 0 });
  return patchMaterial(m, {
    key: 'sea-v1',
    uniforms: { ...seaUniforms, ...atmos },
    vertex: {
      decl: 'varying vec3 vSeaW;',
      replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvSeaW = (modelMatrix * vec4(transformed, 1.0)).xyz;' },
    },
    fragment: {
      decl: 'varying vec3 vSeaW;\n' + NOISE_GLSL + ATMOS_GLSL + SEA_GLSL + 'vec3 seaN; float seaCrest; float seaDist;',
      replace: {
        '#include <map_fragment>': `#include <map_fragment>
          seaDist = length(vSeaW - cameraPosition);
          vec3 sl = seaSlope(vSeaW.xz, seaDist);
          seaN = normalize(vec3(-sl.x, 1.0, -sl.y)); seaCrest = sl.z;
          // deep blue offshore, a little lighter and greener where the swell lifts towards the light
          diffuseColor.rgb = mix(vec3(0.010, 0.045, 0.075), vec3(0.02, 0.09, 0.10), clamp(sl.z * 6.0, 0.0, 1.0)) * mix(1.0, 0.7, uWet);
          // white crests in rough weather
          float caps = smoothstep(0.05, 0.11, seaCrest) * smoothstep(0.45, 0.9, uSeaState) * (0.6 + 0.4 * vnoise(vSeaW.xz * 0.15 + uTime * 0.3));
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.75, 0.78, 0.8), caps * 0.7);`,
        '#include <normal_fragment_maps>': `#include <normal_fragment_maps>
          normal = normalize((viewMatrix * vec4(seaN, 0.0)).xyz);`,
        '#include <roughnessmap_fragment>': `#include <roughnessmap_fragment>
          // sharp glitter close by, smoother far away where the waves are too small to see
          roughnessFactor = mix(0.07, 0.22, smoothstep(400.0, 9000.0, seaDist)) + 0.1 * uSeaState;`,
        '#include <emissivemap_fragment>': `#include <emissivemap_fragment>
          if (uNight > 0.01) totalEmissiveRadiance += seaCityLights(vSeaW, seaN) * uNight; // only at night`,
      },
    },
  });
}

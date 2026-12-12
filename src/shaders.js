// Shared GLSL snippets for the procedural materials.

// Palette colours in the shaders are written as sRGB (what you'd pick in a colour picker).
// Lighting works in linear space, so every diffuse colour goes through srgb() first.
export const NOISE_GLSL = /* glsl */ `
vec3 srgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x),
             mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return v;
}
`;

// Street-canyon lighting, applied right after Three's own AO step (so it only touches indirect light;
// direct sun is handled by the shadow map). `block` is the fraction of sky hidden by buildings.
// Hidden sky means less cool skylight, but more warm light bounced off sunlit walls and pavement.
// A macro rather than a function because Three declares ReflectedLight after our injected code.
export const LIGHT_GLSL = /* glsl */ `
#define CANYON_SKY_AO 0.8
#define CANYON_BOUNCE vec3(0.32, 0.256, 0.186) // sunlight bounced between the walls: scaled by uDay (dark at night)
// Baked sky + bounce (kit instance light) -> what reference photos of Beirut streets show:
// shade in Dahye streets is much brighter than the physical bake (hazy bright sky, light walls on every
// side) and warm-neutral, not blue. Measured 2026-12-09: shaded walls 44-84 sRGB in the render vs ~100-130
// in photos. SHADE_LIFT is the gain, SHADE_NEUTRAL how much of the sky's blue tint is removed.
#define SHADE_LIFT 1.6
#define SHADE_NEUTRAL 0.4
vec3 shadeLight(vec3 l) {
  float y = dot(l, vec3(0.2126, 0.7152, 0.0722));
  return mix(l, y * vec3(1.05, 1.0, 0.92), SHADE_NEUTRAL) * SHADE_LIFT;
}
#define applyCanyonLight(rl, albedo, block) { float skyAO_ = 1.0 - CANYON_SKY_AO * (block); rl.indirectDiffuse *= skyAO_; rl.indirectSpecular *= skyAO_ * skyAO_; rl.indirectDiffuse += (albedo) * CANYON_BOUNCE * (block) * uDay; }
`;

// Patch a MeshStandardMaterial: inject declarations and replace chunks.
// `vertex` / `fragment`: { decl, replace: { '#include <chunk>': 'code' } }
export function patchMaterial(material, { vertex = {}, fragment = {}, uniforms = {}, key }) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = (vertex.decl || '') + '\n' + shader.vertexShader;
    for (const [k, v] of Object.entries(vertex.replace || {})) shader.vertexShader = shader.vertexShader.replace(k, v);
    shader.fragmentShader = (fragment.decl || '') + '\n' + shader.fragmentShader;
    for (const [k, v] of Object.entries(fragment.replace || {})) shader.fragmentShader = shader.fragmentShader.replace(k, v);
  };
  material.customProgramCacheKey = () => key;
  return material;
}

// Colours shared by the facade shader (openings seen from far away) and the kit shader (the real pieces
// up close), so nothing changes colour when the LOD switches. Inputs: the building seed. sRGB values.
export const KIT_GLSL = /* glsl */ `
vec3 shutterColor(float seed) {
  float i = floor(fract(seed * 23.17) * 6.0);
  if (i < 2.0) return vec3(0.80, 0.75, 0.64);  // beige aluminium (most common)
  if (i < 3.0) return vec3(0.86, 0.86, 0.83);  // white
  if (i < 4.0) return vec3(0.62, 0.62, 0.60);  // grey
  if (i < 5.0) return vec3(0.52, 0.42, 0.31);  // brown
  return vec3(0.74, 0.70, 0.60);               // faded cream
}
vec3 frameColor(float seed) {
  float i = floor(fract(seed * 41.3) * 5.0);
  if (i < 2.0) return vec3(0.84, 0.84, 0.82);  // white powder-coat
  if (i < 4.0) return vec3(0.70, 0.71, 0.72);  // bare aluminium
  return vec3(0.36, 0.29, 0.22);               // bronze anodised
}
vec3 railColor(float seed) {
  float i = floor(fract(seed * 57.9) * 10.0);
  if (i < 4.0) return vec3(0.86, 0.86, 0.84);  // white
  if (i < 7.0) return vec3(0.12, 0.12, 0.12);  // black
  if (i < 8.0) return vec3(0.16, 0.24, 0.18);  // dark green
  return vec3(0.68, 0.69, 0.70);               // aluminium
}
// Car paint: Beirut's parked cars are mostly white, silver, grey and black.
vec3 carColor(float s) {
  float i = floor(s * 20.0);
  if (i < 6.0) return vec3(0.86, 0.86, 0.84);   // white
  if (i < 10.0) return vec3(0.62, 0.63, 0.64);  // silver
  if (i < 13.0) return vec3(0.32, 0.33, 0.34);  // grey
  if (i < 16.0) return vec3(0.06, 0.06, 0.07);  // black
  if (i < 17.0) return vec3(0.12, 0.18, 0.32);  // dark blue
  if (i < 18.0) return vec3(0.50, 0.08, 0.07);  // red
  if (i < 19.0) return vec3(0.68, 0.62, 0.50);  // beige
  return vec3(0.18, 0.28, 0.22);                // dark green
}
// Awning fabric: stripes along u (metres), colour pair per awning (r = per-instance random).
vec3 awningColor(float r, float u) {
  float i = floor(r * 6.0);
  vec3 a, b;
  if (i < 1.0)      { a = vec3(0.20, 0.42, 0.26); b = vec3(0.88, 0.86, 0.80); }  // green / white
  else if (i < 2.0) { a = vec3(0.45, 0.30, 0.20); b = vec3(0.80, 0.70, 0.55); }  // brown / beige
  else if (i < 3.0) { a = vec3(0.78, 0.45, 0.20); b = vec3(0.88, 0.82, 0.68); }  // orange / cream
  else if (i < 4.0) { a = vec3(0.20, 0.32, 0.55); b = vec3(0.86, 0.86, 0.84); }  // blue / white
  else if (i < 5.0) { a = vec3(0.46, 0.33, 0.24); b = a; }                         // plain brown
  else              { a = vec3(0.74, 0.64, 0.48); b = a; }                         // plain beige
  return mix(a, b, step(0.5, fract(u / 0.3)));
}
// Ribs of a roller shutter, 4.5 cm apart: brightness factor for a height in metres.
float shutterRibs(float v) { return 0.82 + 0.18 * smoothstep(0.0, 0.5, abs(fract(v / 0.045) - 0.5) * 2.0); }
`;

// Facade colours and the facade as seen from afar, shared by the near buildings (buildings.js) and the far
// blocks (country/far.js) so they match where one hands over to the other.
// Needs NOISE_GLSL, ATMOS_GLSL (atmosphere.js) and KIT_GLSL before it.
export const FACADE_GLSL = /* glsl */ `
// Beirut from the air: a patchwork of cream, sand, ochre, salmon, bare and dirty concrete, the odd pale
// green or blue, mostly darker than fresh paint (sRGB)
vec3 wallPalette(float s) {
  float i = floor(s * 12.0);
  if (i < 1.0) return vec3(0.80, 0.77, 0.69);   // off-white plaster
  if (i < 2.0) return vec3(0.78, 0.69, 0.52);   // cream
  if (i < 3.0) return vec3(0.50, 0.49, 0.46);   // bare grey concrete
  if (i < 4.0) return vec3(0.72, 0.58, 0.40);   // sand
  if (i < 5.0) return vec3(0.76, 0.56, 0.47);   // salmon
  if (i < 6.0) return vec3(0.62, 0.62, 0.59);   // light grey paint
  if (i < 7.0) return vec3(0.40, 0.39, 0.36);   // weathered concrete
  if (i < 8.0) return vec3(0.76, 0.70, 0.56);   // beige
  if (i < 9.0) return vec3(0.74, 0.60, 0.36);   // ochre
  if (i < 10.0) return vec3(0.58, 0.64, 0.58);  // pale green
  if (i < 11.0) return vec3(0.66, 0.48, 0.36);  // terracotta wash
  return vec3(0.54, 0.51, 0.46);                // dirty grey
}
// per building: palette colour and how fresh or grimy it is
vec3 wallBase(float seed) { return wallPalette(seed) * (0.78 + 0.32 * fract(seed * 29.0)); }
// Box-filtered stripes: the share of a pixel footprint w (in periods) around x covered by [a, b] of each
// period. Exact at any distance, so patterns fade into their average instead of breaking into noise.
float pulseI(float x, float a, float b) { return floor(x) * (b - a) + clamp(fract(x), a, b) - a; }
float pulse(float x, float a, float b, float w) { w = max(w, 1e-3); return (pulseI(x + 0.5 * w, a, b) - pulseI(x - 0.5 * w, a, b)) / w; }
// An apartment facade from afar, for a pixel footprint fp (metres). u, v: facade metres; cosV: cosine of
// the view angle to the wall (reflections); bal: 1 balcony bay, 0 window bay, -1 unknown. Night light goes
// to emis. Openings are the same rectangles the near shader draws.
// The colour of a lit window at night, from a random number: mostly warm bulbs, then white LEDs (common in
// Beirut since the generator years), some greenish fluorescent tubes, a few rooms lit only by a television.
vec3 nightLight(float k) {
  if (k < 0.45) return vec3(1.0, 0.62, 0.30) * (0.55 + 0.9 * fract(k * 37.0));  // warm bulb
  if (k < 0.75) return vec3(0.86, 0.88, 0.86) * (0.5 + 0.8 * fract(k * 53.0)); // white LED
  if (k < 0.9) return vec3(0.72, 0.9, 0.78) * (0.45 + 0.6 * fract(k * 71.0));  // fluorescent
  return vec3(0.35, 0.5, 1.0) * 0.4;                                            // television
}
vec3 facadeFar(vec3 wall, float u, float v, float seed, float floorH, float gf, float fp, float cosV, float bal, inout vec3 emis) {
  float bay = 3.0 + fract(seed * 13.7) * 1.3;
  float bx = u / bay, pw = fp / bay;
  float unres = smoothstep(0.3, 0.8, pw); // bays no longer told apart
  float fres = 0.08 + 0.92 * pow(1.0 - clamp(cosV, 0.0, 1.0), 5.0);
  vec3 glassC = mix(vec3(0.05, 0.055, 0.06), uSkyHor * 0.8, max(fres, 0.14));
  float share = mix(0.1, uLights, uNight);
  if (v < gf) { // shopfronts and shutters, sign band above
    float fy = v / gf, open = pulse(bx, 0.05, 0.95, pw);
    vec3 c = mix(wall, mix(vec3(0.42, 0.43, 0.44), glassC * 1.6, 0.5), 0.7 * open * step(fy, 0.74));
    c = mix(c, vec3(0.62, 0.52, 0.42), 0.5 * open * step(0.78, fy) * step(fy, 0.96));
    emis += nightLight(fract(seed * 17.3)) * 0.35 * open * step(fy, 0.74) * step(0.4, fract(seed * 23.1)) * uNight; // shops: some open
    return c;
  }
  float fv = (v - gf) / floorH, ph = fp / floorH;
  float b = bal < 0.0 ? 0.3 : mix(bal, 0.3, unres);
  float cw = pulse(bx, 0.24, 0.76, pw) * pulse(fv, 0.3, 0.82, ph);
  float cb = pulse(bx, 0.08, 0.92, pw) * pulse(fv, 0.06, 0.95, ph);
  vec3 winC = mix(glassC, shutterColor(seed) * 0.8, 0.25); // about a quarter of the windows are shuttered
  vec3 balC = mix(wall * 0.38, glassC, 0.35);              // deep loggia, a glass door at the back
  vec3 c = mix(mix(wall, winC, cw), mix(wall, balC, cb), b);
  c *= 1.0 - 0.2 * pulse(fv, 0.0, 0.06, ph);                // slab lines
  float r = hash12(vec2(floor(bx + 0.001) * 1.7 + seed * 40.0, floor(fv)));
  // Some buildings are mostly dark (empty flats, no generator), some busy. Once the windows are too small to
  // draw, their light is averaged, and the average of a few lit windows is dim: the city far off reads dark
  // with a faint warm sparkle, not as an evenly glowing wall.
  float busy = 0.25 + 1.5 * fract(seed * 91.7);
  float lit = mix(step(1.0 - share * busy, fract(r * 13.0)), share * busy * 0.15, unres);
  emis += nightLight(fract(r * 7.3)) * 1.1 * lit * uNight * mix(cw, cb * 0.7, b);
  return c;
}
// Sun hidden by the building across the street (one ray along the wall normal: distance cw, height ch in
// facade metres). Used beyond the shadow map's reach, where nothing else shades the streets.
float canyonSunOcc(vec3 n, float v, float cw, float ch) {
  if (cw > 99.0 || uSunDir.y <= 0.0) return 0.0;
  float toward = dot(uSunDir.xz, normalize(n.xz));
  if (toward <= 0.0) return 0.0; // sun behind the wall: the lighting already has it dark
  float hit = v + uSunDir.y * cw / max(toward, 0.05);
  return smoothstep(-1.0, 1.5, ch - hit);
}
// 0 inside the real-time shadow box around the camera (lebanon.js / sky.js: 110 m half-size), 1 beyond
float beyondShadows(vec3 w) { vec2 d = abs(w.xz - cameraPosition.xz); return smoothstep(80.0, 105.0, max(d.x, d.y)); }
`;

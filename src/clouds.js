import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { NOISE_GLSL } from './shaders.js';
import { atmos, ATMOS_GLSL } from './atmosphere.js';

// Volumetric clouds: a raymarched cloud layer drawn after the scene (a post pass, src/post.js), so it sits
// properly in front of and behind the mountains and the plane, and you can fly into it and out over the top.
//
//   coverage   the same 2D cloud field the ground's cloud shadows use (cloudDensity, src/atmosphere.js),
//              baked into a 64 km texture around the camera every couple of seconds (cheap to sample)
//   shape      cumulus: flat dark bases at ~1.9 km, rounded tops, towering to ~5 km in rain; a 3D noise
//              texture erodes the edges into billows and wisps
//   light      the sun (or moon) marched through the cloud (Beer-Lambert with the "powder" darkening of
//              thick cloud), a two-lobe phase function for bright silver edges looking towards the sun, sky
//              light from above, the sunset glow, lightning, and at night the towns' orange light on the
//              cloud bases
//   cost       drawn at half resolution, only along the stretch of each ray inside the layer, stopping once
//              the cloud is opaque: ~2-3 ms on an integrated GPU
//
// Log depth (renderer.logarithmicDepthBuffer): the scene depth d gives view depth w = 2^(d log2(far+1)) - 1.

const BASE = 1900, TOP_MIN = 3000, TOP_MAX = 5200;
const COV_SIZE = 64000, COV_RES = 512;

// 3D tileable noise (Worley inverted, mixed with value noise): billows. 64^3, one byte.
function noise3D(n = 64) {
  const data = new Uint8Array(n * n * n);
  const cells = 6, pts = [];
  let s = 7;
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let i = 0; i < cells ** 3; i++) pts.push([r(), r(), r()]);
  const cellPt = (cx, cy, cz) => {
    const w = (v) => ((v % cells) + cells) % cells;
    const p = pts[w(cx) + w(cy) * cells + w(cz) * cells * cells];
    return [cx + p[0], cy + p[1], cz + p[2]];
  };
  const val = new Float32Array(17 ** 3).map(() => r()); // value noise lattice, period 16
  const vnoise = (x, y, z) => {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z), fx = x - ix, fy = y - iy, fz = z - iz;
    const g = (a, b, c) => val[(a & 15) + (b & 15) * 17 + (c & 15) * 289];
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy), sz = fz * fz * (3 - 2 * fz);
    const l = (a, b, t) => a + (b - a) * t;
    return l(l(l(g(ix, iy, iz), g(ix + 1, iy, iz), sx), l(g(ix, iy + 1, iz), g(ix + 1, iy + 1, iz), sx), sy),
      l(l(g(ix, iy, iz + 1), g(ix + 1, iy, iz + 1), sx), l(g(ix, iy + 1, iz + 1), g(ix + 1, iy + 1, iz + 1), sx), sy), sz);
  };
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const px = (x / n) * cells, py = (y / n) * cells, pz = (z / n) * cells;
    const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz);
    let d1 = 9;
    for (let k = -1; k <= 1; k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const q = cellPt(cx + i, cy + j, cz + k);
      d1 = Math.min(d1, (q[0] - px) ** 2 + (q[1] - py) ** 2 + (q[2] - pz) ** 2);
    }
    const worley = 1 - Math.min(1, Math.sqrt(d1) * 1.15);
    const f = (x / n) * 16, g2 = (y / n) * 16, h = (z / n) * 16;
    const v = vnoise(f, g2, h) * 0.5 + vnoise(f * 2, g2 * 2, h * 2) * 0.3 + vnoise(f * 4, g2 * 4, h * 4) * 0.2;
    data[x + y * n + z * n * n] = Math.round(Math.min(1, Math.max(0, worley * 0.65 + v * 0.45 - 0.05)) * 255);
  }
  const t = new THREE.Data3DTexture(data, n, n, n);
  t.format = THREE.RedFormat; t.type = THREE.UnsignedByteType;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1; t.needsUpdate = true;
  return t;
}

const coverageShader = {
  uniforms: { ...atmos, uCenter: { value: new THREE.Vector2() } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: NOISE_GLSL + ATMOS_GLSL + /* glsl */ `
    uniform vec2 uCenter; varying vec2 vUv;
    void main() {
      vec2 p = uCenter + (vUv - 0.5) * ${COV_SIZE.toFixed(1)};
      // raw field and the thresholded density the ground shadows use
      float raw = fbm((p + uCloudShift) / 2600.0);
      gl_FragColor = vec4(raw, cloudDensity(p), 0.0, 1.0);
    }`,
};

const marchShader = {
  uniforms: {
    tDepth: { value: null }, tNoise: { value: null }, tCov: { value: null },
    uCovCenter: { value: new THREE.Vector2() }, uRes: { value: new THREE.Vector2() },
    uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() }, uCamPos: { value: new THREE.Vector3() },
    uLogFar: { value: 1 }, uCamFwd: { value: new THREE.Vector3() },
    uLightDir: { value: new THREE.Vector3(0, 1, 0) }, uLightCol: { value: new THREE.Color() },
    uAmbTop: { value: new THREE.Color() }, uAmbBot: { value: new THREE.Color() }, uGlow: { value: new THREE.Color() },
    uCity: { value: new THREE.Color() }, uFogCol: { value: new THREE.Color() }, uFlash: { value: 0 },
    uCover: { value: 0.2 }, uTop: { value: 3500 }, uShift: { value: new THREE.Vector2() }, uTime: { value: 0 }, uFrame: { value: 0 },
  },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: /* glsl */ `
    precision highp float;
    precision highp sampler3D;
    uniform sampler2D tDepth, tCov; uniform sampler3D tNoise;
    uniform vec2 uCovCenter, uRes, uShift;
    uniform mat4 uInvProj, uCamWorld; uniform vec3 uCamPos, uCamFwd;
    uniform float uLogFar, uFlash, uCover, uTop, uTime, uFrame;
    uniform vec3 uLightDir, uLightCol, uAmbTop, uAmbBot, uGlow, uCity, uFogCol;
    varying vec2 vUv;
    #define BASE ${BASE.toFixed(1)}

    float cov(vec2 p) {
      vec2 uv = (p - uCovCenter) / ${COV_SIZE.toFixed(1)} + 0.5;
      return texture2D(tCov, uv).r;
    }
    // cloud density at world point p (0..~1)
    float density(vec3 p, bool cheap) {
      float h = (p.y - BASE) / (uTop - BASE);
      if (h < 0.0 || h > 1.0) return 0.0;
      float c = cov(p.xz);
      // where the field is above the threshold there is cloud; how far above sets how tall it grows
      float t = 0.70 - 0.40 * pow(uCover, 1.5); // as cloudDensity (src/atmosphere.js)
      float a = clamp((c - t + 0.06) / 0.3, 0.0, 1.0);
      if (a <= 0.0) return 0.0;
      // cumulus profile: flat base, rounded top that rises with the coverage
      float topH = mix(0.35, 1.0, a);
      float prof = smoothstep(0.0, 0.07, h) * (1.0 - smoothstep(topH * 0.55, topH, h));
      float d = a * prof;
      if (d <= 0.0) return 0.0;
      // billows and wisps eat the edges, more towards the top
      vec3 q = (p + vec3(uShift.x, 0.0, uShift.y) * 1.15) / 2300.0;
      float n = texture(tNoise, q).r;
      d = clamp((d - (1.0 - n) * 0.55 * (0.4 + 0.6 * h)) * 1.8, 0.0, 1.0);
      if (!cheap && d > 0.0) {
        float n2 = texture(tNoise, q * 4.1 + vec3(0.0, uTime * 0.004, 0.0)).r;
        d = clamp(d - (1.0 - n2) * 0.22 * (1.0 - d), 0.0, 1.0);
      }
      return d * mix(0.9, 1.6, uCover); // storm clouds are denser
    }
    float hg(float c, float g) { float g2 = g * g; return (1.0 - g2) / (4.0 * 3.14159 * pow(1.0 + g2 - 2.0 * g * c, 1.5)); }

    void main() {
      // view ray
      vec2 ndc = vUv * 2.0 - 1.0;
      vec4 v = uInvProj * vec4(ndc, 1.0, 1.0);
      vec3 rd = normalize((uCamWorld * vec4(normalize(v.xyz / v.w), 0.0)).xyz);
      vec3 ro = uCamPos;
      // scene distance along the ray (log depth)
      float dz = texture2D(tDepth, vUv).r;
      float sceneT = dz >= 0.99999 ? 1e9 : (exp2(dz * uLogFar) - 1.0) / max(dot(rd, uCamFwd), 1e-4);
      // the part of the ray inside the cloud layer
      float t0, t1;
      if (abs(rd.y) < 1e-4) { if (ro.y < BASE || ro.y > uTop) discard; t0 = 0.0; t1 = 40000.0; }
      else {
        float ta = (BASE - ro.y) / rd.y, tb = (uTop - ro.y) / rd.y;
        t0 = max(min(ta, tb), 0.0); t1 = max(ta, tb);
      }
      t1 = min(min(t1, sceneT), 45000.0);
      if (t1 <= t0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }

      float mu = dot(rd, uLightDir);
      // forward scattering (bright silver edges towards the sun) and some back scattering; capped so the
      // sun's side of a cloud glows instead of blowing out
      float phase = min(mix(hg(mu, 0.4), hg(mu, -0.15), 0.35) * 4.0 * 3.14159, 1.7);
      // steps grow with distance: ~25 m near the camera (inside a cloud), up to 600 m far away
      const int N = 64;
      float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)) + uFrame * 0.618));
      float stepL = clamp(t0 * 0.05, 25.0, 600.0);
      float t = t0 + stepL * jitter;
      float T = 1.0;
      vec3 L = vec3(0.0);
      for (int i = 0; i < N; i++) {
        if (t > t1 || T < 0.03) break;
        vec3 p = ro + rd * t;
        float d = density(p, t > 9000.0);
        if (d > 0.002) {
          // light towards the sun: four samples, further apart each time
          float ld = 0.0;
          ld += density(p + uLightDir * 60.0, true) * 60.0;
          ld += density(p + uLightDir * 180.0, true) * 120.0;
          ld += density(p + uLightDir * 420.0, true) * 240.0;
          ld += density(p + uLightDir * 900.0, true) * 480.0;
          float sigma = 0.012; // extinction per metre at density 1
          float beer = exp(-ld * sigma * 1.1);
          float powder = 1.0 - exp(-d * 6.0);
          float h = clamp((p.y - BASE) / (uTop - BASE), 0.0, 1.0);
          vec3 amb = mix(uAmbBot, uAmbTop, smoothstep(0.0, 0.8, h));
          vec3 sun = uLightCol * beer * mix(1.0, powder, 0.6) * phase;
          // towns light the cloud bases orange at night
          vec3 city = uCity * (1.0 - smoothstep(0.0, 0.35, h)) * 0.5;
          vec3 S = sun + amb + city + uGlow * (0.4 + 0.6 * beer) + vec3(0.8, 0.82, 0.95) * uFlash * (0.4 + 0.6 * beer);
          float ext = d * sigma;
          float Ts = exp(-ext * stepL);
          L += T * S * (1.0 - Ts);
          T *= Ts;
        }
        stepL = clamp(t * 0.05, 25.0, 600.0);
        t += stepL * (d > 0.002 ? 1.0 : 1.6); // stride a little faster through clear air
      }
      // far clouds sink into the haze
      float tm = t0 + (t1 - t0) * 0.3;
      float haze = smoothstep(9000.0, 42000.0, tm);
      L = mix(L, uFogCol * (1.0 - T), haze * 0.85);
      gl_FragColor = vec4(L, T);
    }`,
};

const compositeShader = {
  uniforms: { tScene: { value: null }, tCloud: { value: null }, uTexel: { value: new THREE.Vector2() } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: /* glsl */ `
    uniform sampler2D tScene, tCloud; uniform vec2 uTexel; varying vec2 vUv;
    void main() {
      vec4 s = texture2D(tScene, vUv);
      // the march is jittered per pixel: a small blur turns the grain back into smooth cloud
      vec2 o1 = uTexel * 1.25, o2 = vec2(uTexel.x, -uTexel.y) * 1.25;
      vec4 c = texture2D(tCloud, vUv) * 0.2
        + (texture2D(tCloud, vUv + o1) + texture2D(tCloud, vUv - o1) + texture2D(tCloud, vUv + o2) + texture2D(tCloud, vUv - o2)) * 0.125
        + (texture2D(tCloud, vUv + vec2(uTexel.x * 2.5, 0.0)) + texture2D(tCloud, vUv - vec2(uTexel.x * 2.5, 0.0))
         + texture2D(tCloud, vUv + vec2(0.0, uTexel.y * 2.5)) + texture2D(tCloud, vUv - vec2(0.0, uTexel.y * 2.5))) * 0.075;
      gl_FragColor = vec4(s.rgb * c.a + c.rgb, s.a);
    }`,
};

export class CloudPass extends Pass {
  constructor(renderer, camera) {
    super();
    this.camera = camera;
    this.cov = new THREE.WebGLRenderTarget(COV_RES, COV_RES, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false });
    this.cov.texture.minFilter = this.cov.texture.magFilter = THREE.LinearFilter;
    this.covQuad = new FullScreenQuad(new THREE.ShaderMaterial(coverageShader));
    this.covCenter = new THREE.Vector2(1e9, 1e9); this.covAge = 99;
    this.march = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.march.texture.minFilter = this.march.texture.magFilter = THREE.LinearFilter;
    const mm = new THREE.ShaderMaterial(marchShader);
    mm.uniforms.tNoise.value = noise3D();
    mm.uniforms.tCov.value = this.cov.texture;
    this.marchQuad = new FullScreenQuad(mm);
    this.u = mm.uniforms;
    this.compQuad = new FullScreenQuad(new THREE.ShaderMaterial(compositeShader));
    this.enabled = true; this.needsSwap = true; this.active = true; this.frame = 0;
  }

  setSize(w, h) {
    this.march.setSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2))); this.u.uRes.value.set(w / 2, h / 2);
    this.compQuad.material.uniforms.uTexel.value.set(2 / w, 2 / h);
  }

  render(renderer, writeBuffer, readBuffer, deltaTime) {
    const cam = this.camera, u = this.u;
    if (!this.active) { // clear sky: just copy
      this.compQuad.material.uniforms.tScene.value = readBuffer.texture;
      this.compQuad.material.uniforms.tCloud.value = null;
    }
    // coverage texture around the camera: rebake when far from its centre or every 2 s (wind drift)
    this.covAge += deltaTime || 0.016;
    if (this.covAge > 2 || Math.hypot(cam.position.x - this.covCenter.x, cam.position.z - this.covCenter.y) > 4000) {
      this.covCenter.set(Math.round(cam.position.x / 500) * 500, Math.round(cam.position.z / 500) * 500);
      this.covQuad.material.uniforms.uCenter.value.copy(this.covCenter);
      renderer.setRenderTarget(this.cov); this.covQuad.render(renderer);
      this.covAge = 0;
      u.uShift.value.copy(atmos.uCloudShift.value);
    }
    u.uCovCenter.value.copy(this.covCenter);
    u.tDepth.value = readBuffer.depthTexture;
    u.uInvProj.value.copy(cam.projectionMatrixInverse);
    u.uCamWorld.value.copy(cam.matrixWorld);
    u.uCamPos.value.copy(cam.position);
    cam.getWorldDirection(u.uCamFwd.value);
    u.uLogFar.value = Math.log2(cam.far + 1);
    u.uFrame.value = (this.frame++ % 64);
    u.uTime.value += deltaTime || 0.016;
    renderer.setRenderTarget(this.march);
    if (this.active) this.marchQuad.render(renderer);
    else { renderer.setClearColor(0x000000, 1); renderer.clear(); }
    const cm = this.compQuad.material.uniforms;
    cm.tScene.value = readBuffer.texture; cm.tCloud.value = this.march.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.compQuad.render(renderer);
  }

  /** Per-frame values from the weather (src/atmosphere.js). */
  setLight({ lightDir, lightCol, ambTop, ambBot, glow, city, fog, flash, cover, rain }) {
  const u = this.u, pass = this;
  u.uLightDir.value.copy(lightDir);
  u.uLightCol.value.copy(lightCol);
  u.uAmbTop.value.copy(ambTop); u.uAmbBot.value.copy(ambBot);
  u.uGlow.value.copy(glow); u.uCity.value.copy(city); u.uFogCol.value.copy(fog);
  u.uFlash.value = flash; u.uCover.value = cover;
  u.uTop.value = TOP_MIN + (TOP_MAX - TOP_MIN) * Math.min(1, cover * 0.6 + rain * 0.6);
  pass.active = cover > 0.03;
  }
}
export const CLOUD_BOTTOM = BASE;

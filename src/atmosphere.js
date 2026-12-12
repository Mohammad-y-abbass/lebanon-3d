import * as THREE from 'three';
import { NOISE_GLSL } from './shaders.js';

// Time of day and weather.
//
// Clock: Lebanon's real time (Asia/Beirut, live). The panel can skip hours or switch to a fast day where one
// real minute is one hour (a day lasts 24 minutes); ⟲ goes back to real time.
// The sun and moon are placed from their real positions for Beirut on the game date, so sunrise, sunset and
// the sun's height follow the season. Weather is one of four presets (sunny, cloudy, rain, snow); every
// change fades over ~20 s, and wet streets and snow cover build up and dry or melt over a minute or so.
//
// Materials read the shared uniforms in `atmos` through ATMOS_GLSL (night lights, wet and snowy surfaces,
// cloud shadows, what window glass reflects).

const LAT = 33.85, LON = 35.5;
const RAD = Math.PI / 180;
export const CLOUD_BASE = 2100; // metres above sea level
const FAST = 60; // game seconds per real second in the fast day

export const WEATHERS = {
  sunny: { label: 'Sunny', cover: 0.18, overcast: 0, rain: 0, snow: 0, haze: 1 },
  cloudy: { label: 'Cloudy', cover: 0.62, overcast: 0.55, rain: 0, snow: 0, haze: 1.7 },
  rain: { label: 'Rain', cover: 0.96, overcast: 0.92, rain: 1, snow: 0, haze: 9 },
  snow: { label: 'Snow', cover: 0.96, overcast: 0.88, rain: 0, snow: 1, haze: 12 },
};
const ORDER = ['sunny', 'cloudy', 'rain', 'snow'];

export const atmos = {
  uNight: { value: 0 },      // 0 day .. 1 lights fully on (dusk to dawn)
  uLights: { value: 0.3 },   // share of rooms with the light on, by hour
  uWet: { value: 0 },        // surfaces wet from rain
  uSnow: { value: 0 },       // snow cover built up
  uCloudCover: { value: 0.18 },
  uCloudShift: { value: new THREE.Vector2() }, // wind drift of the cloud field, metres
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSkyHor: { value: new THREE.Color(0.68, 0.74, 0.80) }, // what glass reflects (sRGB-ish, like the palettes)
  uSkyZen: { value: new THREE.Color(0.34, 0.50, 0.76) },
  uDay: { value: 1 },        // daylight on the cloud tops and in the glass
};

// Needs NOISE_GLSL before it.
export const ATMOS_GLSL = /* glsl */ `
uniform float uNight, uLights, uWet, uSnow, uCloudCover, uDay;
uniform vec2 uCloudShift;
uniform vec3 uSunDir, uSkyHor, uSkyZen;
float cloudDensity(vec2 p) {
  // sunny: a few cumulus; cloudy: broken cloud with blue gaps; rain/snow: overcast (src/clouds.js matches)
  float t = 0.70 - 0.40 * pow(uCloudCover, 1.5);
  return smoothstep(t, t + 0.2, fbm((p + uCloudShift) / 2600.0));
}
// share of direct sun taken away by the cloud over this point (only with scattered clouds: overcast skies
// already dim the sun everywhere)
float cloudShadow(vec3 w) {
  if (uCloudCover < 0.05 || uSunDir.y < 0.05) return 0.0;
  vec2 p = w.xz + uSunDir.xz / uSunDir.y * (${CLOUD_BASE.toFixed(1)} - w.y);
  return cloudDensity(p) * 0.55 * (1.0 - smoothstep(0.6, 0.92, uCloudCover)) * smoothstep(0.05, 0.2, uSunDir.y);
}
// snow lying on a surface facing up by \`up\` (normal.y) at height y: everywhere when it snows, thick on the mountains
float snowAt(vec3 w, float up) {
  if (uSnow < 0.01) return 0.0;
  float s = uSnow * smoothstep(0.45, 0.85, up) * mix(0.3, 1.0, smoothstep(80.0, 1100.0, w.y));
  return clamp(s * (0.75 + 0.5 * vnoise(w.xz * 0.35)), 0.0, 1.0);
}
`;

// ---------- sun and moon ----------

function altAz(ra, dec, d) {
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const H = (gmst * 15 + LON) * RAD - ra, phi = LAT * RAD;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(phi) - Math.sin(phi) * Math.cos(H)); // from north, clockwise
  return { alt, az };
}
// direction in the local frame (x east, y up, z south)
const toDir = ({ alt, az }, v) => v.set(Math.sin(az) * Math.cos(alt), Math.sin(alt), -Math.cos(az) * Math.cos(alt));

function sunMoon(ms) {
  const d = ms / 86400000 - 10957.5; // days since J2000
  const e = (23.439 - 0.00000036 * d) * RAD;
  const g = (357.529 + 0.98560028 * d) * RAD;
  const Ls = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const sun = altAz(Math.atan2(Math.cos(e) * Math.sin(Ls), Math.cos(Ls)), Math.asin(Math.sin(e) * Math.sin(Ls)), d);
  const L = (218.316 + 13.176396 * d) * RAD, M = (134.963 + 13.064993 * d) * RAD, F = (93.272 + 13.22935 * d) * RAD;
  const lm = L + 6.289 * RAD * Math.sin(M), bm = 5.128 * RAD * Math.sin(F);
  const ra = Math.atan2(Math.sin(lm) * Math.cos(e) - Math.tan(bm) * Math.sin(e), Math.cos(lm));
  const dec = Math.asin(Math.sin(bm) * Math.cos(e) + Math.cos(bm) * Math.sin(e) * Math.sin(lm));
  const moon = altAz(ra, dec, d);
  moon.lit = (1 - Math.cos(lm - Ls)) / 2; // illuminated fraction
  return { sun, moon };
}

// ---------- the same cloud field in JS (for flying into cloud) ----------
const fract = (x) => x - Math.floor(x);
function hash12(x, y) {
  let a = fract(x * 0.1031), b = fract(y * 0.1031), c = a;
  const s = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33);
  a += s; b += s; c += s;
  return fract((a + b) * c);
}
function vnoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = hash12(ix, iy), b = hash12(ix + 1, iy), c = hash12(ix, iy + 1), dd = hash12(ix + 1, iy + 1);
  return (a + (b - a) * ux) * (1 - uy) + (c + (dd - c) * ux) * uy;
}
function fbm(x, y) {
  let v = 0, a = 0.5;
  for (let i = 0; i < 4; i++) { v += a * vnoise(x, y); x = x * 2.03 + 17.1; y = y * 2.03 + 17.1; a *= 0.5; }
  return v;
}
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- sky pieces ----------

function cloudLayer() {
  const geo = new THREE.PlaneGeometry(90000, 90000, 1, 1).rotateX(-Math.PI / 2);
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...atmos, uSunCol: { value: new THREE.Color() }, uAmb: { value: new THREE.Color() }, uFogCol: { value: new THREE.Color() }, uFlash: { value: 0 }, uGlow: { value: new THREE.Color() } },
    vertexShader: /* glsl */ `
      varying vec3 vW;
      void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: NOISE_GLSL + ATMOS_GLSL + /* glsl */ `
      uniform vec3 uSunCol, uAmb, uFogCol, uGlow; uniform float uFlash;
      varying vec3 vW;
      void main() {
        float d = cloudDensity(vW.xz);
        if (d < 0.01) discard;
        // thickness and self-shadowing: denser parts darker underneath, brighter rims on top
        float thick = fbm((vW.xz + uCloudShift * 1.3) / 700.0 + 3.0);
        bool below = cameraPosition.y < vW.y;
        float sunUp = clamp(uSunDir.y * 3.0, 0.0, 1.0);
        vec3 top = uAmb * 0.9 + uSunCol * (0.55 + 0.45 * thick) * sunUp;
        vec3 under = uAmb * mix(0.85, 0.45, d * (0.5 + 0.5 * thick) * mix(0.6, 1.0, uCloudCover)) + uSunCol * 0.08 * sunUp;
        vec3 c = below ? under : top;
        // sunset glow, strongest on the side of the sky the sun went down
        vec3 vd = normalize(vW - cameraPosition);
        float toward = pow(max(dot(normalize(vd.xz + 1e-5), normalize(uSunDir.xz + 1e-5)), 0.0), 2.0);
        c += uGlow * (0.25 + 0.75 * toward) * (below ? 1.0 : 0.6) * (0.6 + 0.4 * thick);
        c += vec3(0.7, 0.72, 0.85) * uFlash * (0.5 + thick);
        float dist = length(vW - cameraPosition);
        float a = d * (1.0 - smoothstep(18000.0, 42000.0, dist));
        c = mix(c, uFogCol, smoothstep(6000.0, 40000.0, dist) * 0.8);
        gl_FragColor = vec4(c, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  mesh.name = 'clouds';
  return mesh;
}

function starField() {
  const N = 2600, pos = new Float32Array(N * 3), mag = new Float32Array(N);
  let s = 11;
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let i = 0; i < N; i++) {
    const u = r() * 2 - 1, th = r() * Math.PI * 2, k = Math.sqrt(1 - u * u);
    pos.set([Math.cos(th) * k * 9000, Math.abs(u) * 9000 - 400, Math.sin(th) * k * 9000], i * 3);
    mag[i] = Math.pow(r(), 6);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
  const m = new THREE.ShaderMaterial({
    uniforms: { uAlpha: { value: 0 } },
    vertexShader: 'attribute float aMag; varying float vM; void main() { vM = aMag; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; gl_PointSize = 1.2 + 2.2 * aMag; }',
    fragmentShader: 'uniform float uAlpha; varying float vM; void main() { float r = length(gl_PointCoord - 0.5); if (r > 0.5) discard; gl_FragColor = vec4(vec3(0.75 + 0.25 * vM), uAlpha * (0.35 + 0.65 * vM) * (1.0 - r * 1.6)); }',
    transparent: true, depthWrite: false, fog: false,
  });
  const p = new THREE.Points(g, m);
  p.frustumCulled = false; p.renderOrder = -1; p.name = 'stars';
  return p;
}

function moonDisc() {
  const m = new THREE.ShaderMaterial({
    uniforms: { uLit: { value: 0.5 }, uAlpha: { value: 0 }, uSunSide: { value: new THREE.Vector2(1, 0) } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: /* glsl */ `
      uniform float uLit, uAlpha; uniform vec2 uSunSide; varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0; float r = length(p); if (r > 1.0) discard;
        // lit part of a sphere: the terminator is an ellipse; uSunSide is the sun's side in the disc
        float z = sqrt(1.0 - r * r);
        vec3 n = vec3(p, z);
        float ang = acos(clamp(1.0 - 2.0 * uLit, -1.0, 1.0)); // angle sun-moon-viewer complement
        vec3 L = normalize(vec3(uSunSide * sin(ang), -cos(ang)));
        float lit = smoothstep(-0.05, 0.1, dot(n, L));
        float mare = 0.82 + 0.18 * sin(p.x * 7.0 + 1.3) * sin(p.y * 5.0 + 0.4);
        vec3 c = vec3(1.0, 0.97, 0.9) * mare * (0.04 + 0.96 * lit);
        gl_FragColor = vec4(c * 1.6, uAlpha * smoothstep(1.0, 0.96, r));
      }`,
    transparent: true, depthWrite: false, fog: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), m);
  mesh.frustumCulled = false; mesh.renderOrder = -1; mesh.name = 'moon';
  return mesh;
}

// Rain (falling streaks) or snow (flakes) in a box around the camera. Positions are fixed in the world and
// wrapped into the box, so flying through them looks like flying through rain.
function precipitation(kind) {
  const snow = kind === 'snow';
  const N = snow ? 9000 : 7000;
  const B = snow ? new THREE.Vector3(70, 45, 70) : new THREE.Vector3(80, 50, 80);
  const seed = new Float32Array(N * (snow ? 3 : 6)), end = new Float32Array(N * (snow ? 1 : 2));
  for (let i = 0; i < N; i++) {
    const a = [Math.random(), Math.random(), Math.random()];
    if (snow) seed.set(a, i * 3);
    else { seed.set(a, i * 6); seed.set(a, i * 6 + 3); end[i * 2 + 1] = 1; }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(seed, 3));
  if (!snow) g.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uCam: { value: new THREE.Vector3() }, uBox: { value: B }, uAmount: { value: 0 }, uLight: { value: new THREE.Color(1, 1, 1) }, uWind: { value: new THREE.Vector2(1.5, 0.6) } },
    vertexShader: /* glsl */ `
      uniform float uTime, uAmount; uniform vec3 uCam, uBox; uniform vec2 uWind;
      ${snow ? '' : 'attribute float aEnd;'}
      varying float vA;
      void main() {
        vec3 s = position;
        ${snow
    ? 'vec3 p = s * uBox + vec3(uWind.x * uTime + sin(uTime * 0.7 + s.x * 40.0) * 0.6, -1.1 * uTime * (0.8 + 0.4 * s.y), uWind.y * uTime + cos(uTime * 0.6 + s.z * 30.0) * 0.6);'
    : 'vec3 p = s * uBox + vec3(uWind.x, -9.0, uWind.y) * uTime * (0.9 + 0.2 * s.x);'}
        p = uCam + mod(p - uCam + uBox * 0.5, uBox) - uBox * 0.5;
        ${snow ? '' : 'p += vec3(uWind.x, -9.0, uWind.y) * 0.07 * aEnd;'}
        vA = uAmount * step(s.z, uAmount) * (1.0 - smoothstep(0.3, 0.5, length((p - uCam) / uBox)));
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        ${snow ? 'gl_PointSize = clamp(90.0 / -mv.z, 1.0, 7.0);' : ''}
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uLight; varying float vA;
      void main() {
        ${snow ? 'float r = length(gl_PointCoord - 0.5); if (r > 0.5) discard; float a = vA * (1.0 - r * 1.8) * 0.9;' : 'float a = vA * 0.45;'}
        gl_FragColor = vec4(uLight, a);
      }`,
    transparent: true, depthWrite: false, fog: false,
  });
  const obj = snow ? new THREE.Points(g, m) : new THREE.LineSegments(g, m);
  obj.frustumCulled = false; obj.renderOrder = 3; obj.name = kind;
  return obj;
}

const C = (r, g, b) => new THREE.Color(r, g, b);
const mixC = (a, b, t) => a.clone().lerp(b, Math.min(1, Math.max(0, t)));

const STARLIGHT = new THREE.Vector3(0.25, 1, 0.35).normalize(); // night light direction with no moon

export class Atmosphere {
  constructor({ scene, renderer, env, camera, hemi }) {
    Object.assign(this, { scene, renderer, env, camera, hemi });
    const p = new URLSearchParams(location.search);
    this.time = Date.now();
    if (p.has('time')) { // ?time=18.5: that local hour today
      const h = Number(p.get('time'));
      const now = new Date(this.time);
      const local = Number(now.toLocaleString('en-GB', { timeZone: 'Asia/Beirut', hour: 'numeric', hour12: false })) + now.getMinutes() / 60;
      this.time += (h - local) * 3600000;
    }
    this.paused = false;
    this.speed = p.has('fast') ? FAST : 1;
    this.weather = WEATHERS[p.get('weather')] ? p.get('weather') : 'sunny';
    this.cur = { ...WEATHERS[this.weather] };
    if (p.has('weather')) { atmos.uWet.value = this.cur.rain; atmos.uSnow.value = this.cur.snow; }
    this.clouds = cloudLayer();
    this.stars = starField();
    this.moon = moonDisc();
    this.rain = precipitation('rain');
    this.snow = precipitation('snow');
    scene.add(this.clouds, this.stars, this.moon, this.rain, this.snow);
    this.sunDir = new THREE.Vector3(); this.moonDir = new THREE.Vector3();
    this.lastEnv = { dir: new THREE.Vector3(0, -2, 0), overcast: -1, t: 0 };
    this.flash = 0; this.nextBolt = 8; this.elapsed = 0;
    this.baseFog = scene.fog.density;
    this.panel = this.makePanel();
    addEventListener('keydown', (e) => {
      if (e.code === 'Period') this.skip(1);
      if (e.code === 'Comma') this.skip(-1);
      if (e.code === 'KeyT') { this.paused = !this.paused; this.updatePanel(); }
      if (e.code === 'KeyL') this.live();
      if (e.code === 'KeyK') this.setWeather(ORDER[(ORDER.indexOf(this.weather) + 1) % ORDER.length]);
    });
  }

  // real Lebanon time, running at normal speed
  live() { this.time = Date.now(); this.speed = 1; this.paused = false; this.lastEnv.t = 0; this.updatePanel(); }

  skip(hours) { this.time += hours * 3600000; this.lastEnv.t = 0; }

  setWeather(name) {
    if (!WEATHERS[name]) return;
    this.weather = name;
    this.updatePanel();
  }

  localTime() {
    return new Date(this.time).toLocaleTimeString('en-GB', { timeZone: 'Asia/Beirut', hour: '2-digit', minute: '2-digit' });
  }
  localHour() {
    const d = new Date(this.time);
    return Number(d.toLocaleString('en-GB', { timeZone: 'Asia/Beirut', hour: 'numeric', hour12: false })) % 24 + d.getUTCMinutes() / 60;
  }

  makePanel() {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;right:12px;top:12px;padding:8px 10px;border-radius:12px;background:rgba(10,14,20,.6);color:#fff;font:13px system-ui,sans-serif;z-index:21;display:flex;align-items:center;gap:6px;user-select:none';
    const btn = (label, title, fn) => {
      const b = document.createElement('button');
      b.textContent = label; b.title = title;
      b.style.cssText = 'background:rgba(255,255,255,.1);color:#fff;border:0;border-radius:8px;padding:4px 7px;font:13px system-ui;cursor:pointer';
      b.onclick = (e) => { fn(); e.currentTarget.blur(); };
      return b;
    };
    this.clockEl = document.createElement('b');
    this.clockEl.style.cssText = 'font:600 18px system-ui;min-width:56px;text-align:center;font-variant-numeric:tabular-nums';
    el.append(btn('−1h', ', : one hour back', () => this.skip(-1)), this.clockEl, btn('+1h', '. : one hour on', () => this.skip(1)));
    this.pauseBtn = btn('⏸', 'T: stop or run the clock', () => { this.paused = !this.paused; this.updatePanel(); });
    this.fastBtn = btn('⏩', 'Fast day: 24 minutes for 24 hours', () => { this.speed = this.speed > 1 ? 1 : FAST; this.updatePanel(); });
    this.liveBtn = btn('⟲', 'Back to Lebanon\'s real time', () => this.live());
    el.append(this.pauseBtn, this.fastBtn, this.liveBtn);
    const sep = document.createElement('span'); sep.style.cssText = 'width:1px;height:20px;background:rgba(255,255,255,.25);margin:0 4px';
    el.append(sep);
    this.wBtns = {};
    for (const [k, icon] of [['sunny', '☀️'], ['cloudy', '☁️'], ['rain', '🌧️'], ['snow', '❄️']]) {
      this.wBtns[k] = btn(icon, `${WEATHERS[k].label} (K: next weather)`, () => this.setWeather(k));
      el.append(this.wBtns[k]);
    }
    document.body.appendChild(el);
    return el;
  }

  updatePanel() {
    this.clockEl.textContent = this.localTime();
    this.pauseBtn.textContent = this.paused ? '▶' : '⏸';
    this.fastBtn.style.background = this.speed > 1 ? 'rgba(240,180,65,.55)' : 'rgba(255,255,255,.1)';
    const isLive = !this.paused && this.speed === 1 && Math.abs(this.time - Date.now()) < 60000;
    this.liveBtn.style.display = isLive ? 'none' : '';
    this.clockEl.title = isLive ? 'Lebanon time, live' : 'Game time';
    this.clockEl.style.color = isLive ? '#fff' : '#f0b441';
    for (const [k, b] of Object.entries(this.wBtns)) b.style.background = k === this.weather ? 'rgba(240,180,65,.55)' : 'rgba(255,255,255,.1)';
  }

  update(dt, cam) {
    dt = Math.min(dt, 0.1);
    this.elapsed += dt;
    if (!this.paused) this.time += dt * this.speed * 1000;

    // weather: drift towards the chosen preset (~20 s); wet and snow cover follow more slowly
    const target = WEATHERS[this.weather], k = 1 - Math.exp(-dt / 7);
    for (const key of ['cover', 'overcast', 'rain', 'snow', 'haze']) this.cur[key] = lerp(this.cur[key], target[key], k);
    const w = this.cur;
    atmos.uWet.value = Math.min(1, Math.max(0, atmos.uWet.value + dt * (w.rain > 0.3 ? 1 / 40 : -1 / 90)));
    atmos.uSnow.value = Math.min(1, Math.max(0, atmos.uSnow.value + dt * (w.snow > 0.3 ? 1 / 60 : -1 / 150)));
    atmos.uCloudCover.value = w.cover;
    atmos.uCloudShift.value.x += dt * 9; atmos.uCloudShift.value.y += dt * 3; // ~10 m/s wind from the west

    // sun and moon
    const { sun, moon } = sunMoon(this.time);
    toDir(sun, this.sunDir); toDir(moon, this.moonDir);
    const sinA = this.sunDir.y;
    const sunVis = smooth(-0.03, 0.06, sinA);                // sun above the horizon
    const night = 1 - smooth(-0.2, -0.01, sinA);             // 1 after nautical dusk
    const golden = smooth(0.0, 0.05, sinA) * (1 - smooth(0.12, 0.35, sinA)); // low warm sun
    const o = w.overcast;
    atmos.uSunDir.value.copy(this.sunDir);
    atmos.uNight.value = smooth(0.15, 0.55, night + 0.35 * o * (1 - sunVis));
    const h = this.localHour();
    atmos.uLights.value = h >= 17 || h < 1 ? 0.45 : h < 5 ? lerp(0.45, 0.12, (h - 1) / 4) : h < 8 ? 0.2 : 0.12;

    // direct light: sun by day, moon by night
    const s = this.env.sun;
    const moonUp = smooth(-0.02, 0.1, this.moonDir.y);
    let dir = this.sunDir;
    if (sunVis > 0.02) {
      const col = mixC(C(1, 0.5, 0.24), C(1, 0.906, 0.784), smooth(0.02, 0.3, sinA));
      s.color.copy(col);
      s.intensity = 3.0 * sunVis * (1 - 0.82 * o);
    } else {
      // moonlight; with the moon down or new, a faint starlight / sky-glow floor from high up, so ridges,
      // the coast and the sea still read against the sky
      const moonI = 0.3 * moon.lit * moonUp;
      dir = moonI > 0.06 ? this.moonDir : STARLIGHT;
      s.color.setRGB(0.55, 0.65, 0.95);
      s.intensity = Math.max(moonI, 0.04) * (1 - 0.8 * o);
    }
    this.env.setLightDir(dir);
    this.renderer.shadowMap.autoUpdate = s.intensity > 0.15;
    s.castShadow = s.intensity > 0.15;

    // sky light, haze and exposure
    const dayAmb = mixC(C(0.79, 0.84, 0.87), C(0.82, 0.84, 0.86), o);
    const amb = mixC(mixC(dayAmb, C(0.75, 0.55, 0.5), golden * 0.6 + (1 - sunVis) * (1 - night) * 0.5), C(0.12, 0.16, 0.28), night);
    this.hemi.color.copy(amb);
    // at night the light from below is dark and cool (moonlit land), with only a trace of town glow
    this.hemi.groundColor.copy(mixC(C(0.66, 0.55, 0.42), C(0.07, 0.065, 0.065), night));
    // night floor 0.12 (was 0.05): enough to make out the land without lifting the city's darkness much
    this.hemi.intensity = lerp(lerp(0.55, 0.62, o), 0.07 * (1 - 0.4 * o), smooth(0, 1, night * 0.7 + (1 - sunVis) * 0.3)) + this.flash * 4;
    // at night almost no sky reflection: at grazing angles the walls mirrored enough of it to look pale grey
    this.scene.environmentIntensity = lerp(0.3 * (1 + 0.3 * o), 0.004, night) + this.flash;
    const fogDay = mixC(mixC(C(0.79, 0.81, 0.82), C(0.6, 0.63, 0.66), o), C(0.86, 0.66, 0.52), golden * 0.7);
    // after sunset the haze takes the twilight sky's horizon colour (see the sky dome in src/sky.js)
    const twilight = smooth(-0.31, -0.03, sinA) * (1 - smooth(-0.01, 0.06, sinA)); // sun 18° down .. just up
    const twiFog = C(0.055, 0.04, 0.05).multiplyScalar(twilight * (1 - 0.6 * o)).add(C(0.003, 0.004, 0.008));
    twiFog.add(C(0.006, 0.0035, 0.0018).multiplyScalar(night * (1 + o))); // city light in the night haze
    const fogCol = mixC(fogDay, twiFog, smooth(0.0, 1.0, 1 - sunVis));
    this.scene.fog.color.copy(fogCol);
    // inside the cloud layer: white-out
    const inCloud = (1 - smooth(60, 180, Math.abs(cam.y - CLOUD_BASE - 60))) * smooth(0.25, 0.6, this.cloudAt(cam.x, cam.z));
    this.scene.fog.density = this.baseFog * w.haze + inCloud * 0.004;
    this.renderer.toneMappingExposure = lerp(1.15, 2.1, night) * (1 - 0.12 * o) * (1 + 0.3 * (1 - sunVis) * (1 - night));

    // what glass reflects
    const skyLum = lerp(1, 0.04, night) * (1 - 0.35 * o);
    atmos.uDay.value = skyLum;
    atmos.uSkyHor.value.copy(mixC(mixC(C(0.68, 0.74, 0.8), C(0.62, 0.64, 0.66), o), C(0.9, 0.6, 0.45), golden)).multiplyScalar(skyLum);
    atmos.uSkyZen.value.copy(mixC(C(0.34, 0.5, 0.76), C(0.55, 0.57, 0.6), o)).multiplyScalar(skyLum);

    // sky dome: hazier and greyer under cloud; re-render its reflections when it has changed enough
    const u = this.env.skyUniforms;
    u.turbidity.value = lerp(6, 14, o);
    u.rayleigh.value = lerp(1.6, 0.8, o) * (1 - 0.5 * night) + 0.2;
    u.mieCoefficient.value = lerp(0.006, 0.02, o);
    u.sunPosition.value.copy(this.sunDir);
    u.uTwilight.value = twilight * (1 - 0.6 * o);
    // the towns light the haze over them orange; cloud cover reflects more of it
    u.uCityGlow.value = night * (0.6 + 1.6 * o);
    u.uGrey.value = smooth(0.3, 0.9, o) * 0.85;
    u.uGreyGain.value = lerp(0.75, 0.45, o);
    if (this.lastEnv.dir.angleTo(this.sunDir) > 2 * RAD || Math.abs(this.lastEnv.overcast - o) > 0.08) {
      if (this.elapsed - this.lastEnv.t > 1.5 || this.lastEnv.t === 0) {
        this.env.refresh();
        this.lastEnv.dir.copy(this.sunDir); this.lastEnv.overcast = o; this.lastEnv.t = this.elapsed;
      }
    }

    // clouds
    const cu = this.clouds.material.uniforms;
    this.clouds.position.set(cam.x, CLOUD_BASE, cam.z);
    cu.uSunCol.value.copy(s.color).multiplyScalar(sunVis * (1 - 0.6 * o) * 1.1);
    const level = smooth(-0.22, 0.12, sinA) ** 1.6; // daylight on the clouds: gone ~12° after sunset
    cu.uAmb.value.copy(amb).multiplyScalar(lerp(0.025, lerp(0.95, 0.75, o), level));
    // just before sunrise and after sunset the sun still lights the cloud bases from below: red-orange
    cu.uGlow.value.setRGB(1.0, 0.42, 0.2).multiplyScalar(smooth(-0.12, -0.01, sinA) * (1 - smooth(0.02, 0.12, sinA)) * 0.5 * (1 - 0.7 * o));
    cu.uFogCol.value.copy(fogCol);
    cu.uFlash.value = this.flash;
    this.clouds.visible = w.cover > 0.03 && !this.volumetric;
    // volumetric clouds (src/clouds.js, a post pass) when the renderer has one: same light, more of it
    if (this.volumetric) {
      const V = this._vol || (this._vol = { lightDir: new THREE.Vector3(), lightCol: new THREE.Color(), ambTop: new THREE.Color(), ambBot: new THREE.Color(), glow: new THREE.Color(), city: new THREE.Color(), fog: new THREE.Color() });
      V.lightDir.copy(dir);
      V.lightCol.copy(s.color).multiplyScalar(s.intensity * 1.25);
      V.ambTop.copy(cu.uAmb.value).multiplyScalar(1.05);
      V.ambBot.copy(cu.uAmb.value).multiplyScalar(lerp(0.3, 0.2, o));
      V.glow.copy(cu.uGlow.value).multiplyScalar(0.8);
      V.city.setRGB(1.0, 0.48, 0.18).multiplyScalar(0.05 * night * (1 + o));
      V.fog.copy(fogCol);
      this.volumetric.setLight({ ...V, flash: this.flash, cover: w.cover, rain: w.rain });
    }

    // stars and moon
    const dark = night * (1 - smooth(0.4, 0.8, w.cover));
    this.stars.position.copy(cam);
    this.stars.material.uniforms.uAlpha.value = dark;
    this.stars.visible = dark > 0.01;
    const mu = this.moon.material.uniforms;
    this.moon.position.copy(cam).addScaledVector(this.moonDir, 8000);
    this.moon.lookAt(cam);
    this.moon.scale.setScalar(160);
    mu.uLit.value = moon.lit;
    mu.uAlpha.value = moonUp * (1 - 0.85 * smooth(0.5, 0.9, w.cover)) * lerp(0.35, 1, night);
    // which side of the disc faces the sun, in the disc's own axes
    const toSun = this.sunDir.clone().sub(this.moonDir.clone().multiplyScalar(this.sunDir.dot(this.moonDir)));
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.moon.quaternion), up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.moon.quaternion);
    mu.uSunSide.value.set(toSun.dot(right), toSun.dot(up)).normalize();
    this.moon.visible = mu.uAlpha.value > 0.01;

    // rain and snow
    const light = C(0.75, 0.78, 0.82).multiplyScalar(lerp(1, 0.12, night) + this.flash);
    for (const [obj, amt] of [[this.rain, w.rain], [this.snow, w.snow]]) {
      obj.visible = amt > 0.02;
      const pu = obj.material.uniforms;
      pu.uTime.value = this.elapsed; pu.uCam.value.copy(cam); pu.uAmount.value = amt;
      pu.uLight.value.copy(light).multiplyScalar(obj === this.snow ? 1.15 : 1);
    }

    // lightning in the rain: two or three flickers every 8-25 s
    this.flash = 0;
    if (w.rain > 0.6) {
      this.nextBolt -= dt;
      if (this.nextBolt < 0) { this.bolt = this.elapsed; this.nextBolt = 8 + Math.random() * 17; }
      const t = this.elapsed - (this.bolt ?? -10);
      if (t < 0.6) this.flash = (t < 0.07 || (t > 0.16 && t < 0.24) || (t > 0.4 && t < 0.46) ? 1 : 0) * (0.4 + 0.6 * night);
    }

    if (!this.tick || this.elapsed - this.tick > 0.5) { this.tick = this.elapsed; this.updatePanel(); }
  }

  cloudAt(x, z) {
    const sh = atmos.uCloudShift.value, t = 0.70 - 0.40 * this.cur.cover ** 1.5;
    return smooth(t, t + 0.2, fbm((x + sh.x) / 2600, (z + sh.y) / 2600));
  }
}

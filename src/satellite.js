import * as THREE from 'three';
import { metersPerDegLat, metersPerDegLon } from './geo.js';

// Satellite / aerial imagery draped over the ground and the roofs (docs/ARCHITECTURE.md "Satellite layer").
//
// Source: Bing Maps aerial through Cesium ion (ion asset 2), with a free token
// (VITE_CESIUM_ION_TOKEN). Bing is near-nadir over Dahye, so roofs sit on their footprints; Google's 2D
// imagery leans and has long winter shadows. Terms: non-commercial (Cesium ion community plan), streamed
// at runtime only, never saved to disk, attribution on screen.
//
// Levels, all sampled by world position in the shaders (SAT_GLSL), each about twice as sharp as the last:
//   far    z16 (~2 m/px), a small static texture around the origin (the terrain has its own z16 photo)
//   coarse z17 (~1 m/px), 8x8 tiles (~2 km) around the camera
//   mid    z18 (~0.5 m/px), 8x8 tiles (~1 km)
//   near   z19 (~0.25 m/px), 8x8 tiles (~500 m)
// The moving windows are toroidal: a world tile always lives in slot (tx mod 8, ty mod 8), so moving only
// loads the new row or column. A tiny slot texture records which tile each slot holds and when it arrived;
// the shader ignores a slot that holds the wrong tile (still loading), fades a new tile in over half a second,
// and fades each level out smoothly towards the edge of its window, so there is no visible circle where the
// sharp photo ends. Windows are centred a little ahead of the camera along its velocity: in fast flight most
// of each window lies in front, where it is about to be seen.
// Tile numbers at z19 are ~300 000, too big for 32-bit floats to keep sub-tile precision, so the shader
// works with tile numbers relative to a fixed base tile near the area (a multiple of 8, so slots agree).

const TOKEN = import.meta.env.VITE_CESIUM_ION_TOKEN;
export const HAS_SATELLITE = Boolean(TOKEN);

const TILE = 256;
const WIN = 8; // window size in tiles (mid and near)
const FAR_Z = 16, COARSE_Z = 17, MID_Z = 18, NEAR_Z = 19;
const MAX_REQUESTS = 12;
const AHEAD_S = 2.5, AHEAD_MAX = 1.5; // window centre: this many seconds of flight ahead, at most this many tiles
const FADE_IN = 0.5; // seconds for a newly arrived tile to blend in

// Shared by every material that shows imagery. Values filled in by Satellite.
export const satUniforms = {
  uSatOn: { value: 0 },
  uSatFar: { value: null },
  uSatFarMap: { value: new THREE.Vector4() },
  uSatTime: { value: 0 },
  uSatCoarse: { value: null },
  uSatCoarseSlots: { value: null },
  uSatCoarseMap: { value: new THREE.Vector4() },
  uSatCoarseCtr: { value: new THREE.Vector2(1e9, 1e9) },
  uSatMidCtr: { value: new THREE.Vector2(1e9, 1e9) },
  uSatNearCtr: { value: new THREE.Vector2(1e9, 1e9) },
  uSatMid: { value: null },
  uSatMidSlots: { value: null },
  uSatMidMap: { value: new THREE.Vector4() },
  uSatNear: { value: null },
  uSatNearSlots: { value: null },
  uSatNearMap: { value: new THREE.Vector4() },
};

// satColor(worldXZ, distance) -> vec4(linear rgb, coverage). Coverage is 0 where no imagery is loaded.
// Maps: (a, b, c, d) with tileX = x * a + b, tileY = z * c + d (far: texture uv directly). Ctr: the window's
// centre in the same tile numbers. (distance is unused now: each level fades by its own window.)
export const SAT_GLSL = /* glsl */ `
uniform float uSatOn, uSatTime;
uniform sampler2D uSatFar, uSatCoarse, uSatMid, uSatNear, uSatCoarseSlots, uSatMidSlots, uSatNearSlots;
uniform vec4 uSatFarMap, uSatCoarseMap, uSatMidMap, uSatNearMap;
uniform vec2 uSatCoarseCtr, uSatMidCtr, uSatNearCtr;
// One moving window: its colour, and in w how much of it to show here: 0 for a slot still loading, rising
// over FADE_IN s once the tile is in, and falling off smoothly from 1.6 to 3 tiles from the window's centre
// (the window always holds every tile within 3 tiles of it).
vec3 satWindow(sampler2D tex, sampler2D slots, vec4 map, vec2 ctr, vec2 p, out float w) {
  vec2 t = vec2(p.x * map.x + map.y, p.y * map.z + map.w);
  vec2 ti = floor(t);
  vec4 held = texelFetch(slots, ivec2(mod(ti, ${WIN}.0)), 0);
  w = float(held.x == ti.x && held.y == ti.y) * clamp((uSatTime - held.z) / ${FADE_IN.toFixed(2)}, 0.0, 1.0);
  w *= 1.0 - smoothstep(1.6, 3.0, length(t - ctr));
  return texture(tex, t / ${WIN}.0).rgb;
}
vec4 satColor(vec2 p, float dist) {
  if (uSatOn < 0.5) return vec4(0.0);
  vec2 fu = vec2(p.x * uSatFarMap.x + uSatFarMap.y, p.y * uSatFarMap.z + uSatFarMap.w);
  float a = step(0.0, fu.x) * step(fu.x, 1.0) * step(0.0, fu.y) * step(fu.y, 1.0);
  vec3 c = a > 0.5 ? texture(uSatFar, fu).rgb : vec3(0.0);
  // coarse to fine, each over the last (c is kept premultiplied by a)
  float w;
  vec3 l = satWindow(uSatCoarse, uSatCoarseSlots, uSatCoarseMap, uSatCoarseCtr, p, w);
  c = c * (1.0 - w) + l * w; a = a * (1.0 - w) + w;
  l = satWindow(uSatMid, uSatMidSlots, uSatMidMap, uSatMidCtr, p, w);
  c = c * (1.0 - w) + l * w; a = a * (1.0 - w) + w;
  l = satWindow(uSatNear, uSatNearSlots, uSatNearMap, uSatNearCtr, p, w);
  c = c * (1.0 - w) + l * w; a = a * (1.0 - w) + w;
  return vec4(c / max(a, 1e-4), a);
}
// Imagery as a surface colour: the photo already contains the sun's light and shadows, and our lighting adds
// its own on top. Gentle correction only (a strong one flattened the photo into mud): take off some of the
// bluish haze, lift the darkest shade a little so photo shadow + our shadow don't go black, add back the
// saturation the haze took. Linear rgb in and out.
vec3 satAlbedo(vec3 c) {
  const vec3 LUM = vec3(0.2126, 0.7152, 0.0722);
  c = max(c - vec3(0.010, 0.010, 0.012), 0.0) * 1.06; // near-neutral: more blue made grey concrete olive
  // White balance: Bing's Dahye averages sRGB 130,128,112 (red = green reads olive); concrete and dust in
  // reference photos of Beirut streets are warm grey with red above green.
  c *= vec3(1.13, 1.0, 1.0);
  float y = dot(c, LUM);
  c *= pow(max(y, 1e-4), -0.15) * 0.92;
  return max(mix(vec3(dot(c, LUM)), c, 1.08), 0.0);
}
`;

// Web Mercator tile coordinates (fractional) of a lat/lon.
function tileXY(lat, lon, z) {
  const n = 2 ** z, s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
}

// Bing quadkey for a tile.
function quadkey(x, y, z) {
  let q = '';
  for (let i = z; i > 0; i--) {
    const m = 1 << (i - 1);
    q += ((x & m) ? 1 : 0) + ((y & m) ? 2 : 0);
  }
  return q;
}

export class Satellite {
  constructor(meta, renderer) {
    this.meta = meta;
    this.renderer = renderer;
    this.gl = renderer.getContext();
    this.queue = [];
    this.active = 0;
    this.stats = { loaded: 0, failed: 0 };
    this.t0 = performance.now() / 1000; // uSatTime counts from here (small numbers keep float precision)
    this.attribution = 'Imagery © Microsoft Bing, via Cesium ion';
  }

  // Ask Cesium ion for the Bing endpoint, then Bing for its tile URL template.
  async init() {
    const ep = await (await fetch(`https://api.cesium.com/v1/assets/2/endpoint?access_token=${TOKEN}`)).json();
    if (!ep.options?.key) throw new Error(`Cesium ion: no Bing imagery (${ep.message || 'unknown'})`);
    const md = await (await fetch(`${ep.options.url}/REST/v1/Imagery/Metadata/Aerial?key=${ep.options.key}&uriScheme=https`)).json();
    const res = md.resourceSets?.[0]?.resources?.[0];
    if (!res) throw new Error('Bing: no imagery metadata');
    this.urlFor = (x, y, z) => res.imageUrl
      .replace('{subdomain}', res.imageUrlSubdomains[(x + y) % res.imageUrlSubdomains.length])
      .replace('{quadkey}', quadkey(x, y, z))
      .replace('{culture}', '');

    const { origin, areaXZ } = this.meta;
    this.mLat = metersPerDegLat(origin.lat);
    this.mLon = metersPerDegLon(origin.lat);
    this.coarse = this.makeWindow(COARSE_Z, 'uSatCoarse');
    this.mid = this.makeWindow(MID_Z, 'uSatMid');
    this.near = this.makeWindow(NEAR_Z, 'uSatNear');
    await this.loadFar(areaXZ);
    satUniforms.uSatOn.value = 1;
    return this;
  }

  latLon(x, z) { return [this.meta.origin.lat - z / this.mLat, this.meta.origin.lon + x / this.mLon]; }

  // Linear world -> tile map at zoom z, exact in x (lon is linear in x), linearised in z around zc.
  // Over a 500 m window the Mercator curvature error is a few millimetres.
  tileMap(z, zc) {
    const [la0, lo0] = this.latLon(0, zc), [la1, lo1] = this.latLon(1000, zc + 1);
    const [tx0, ty0] = tileXY(la0, lo0, z), [tx1, ty1] = tileXY(la1, lo1, z);
    const a = (tx1 - tx0) / 1000, c = ty1 - ty0;
    return [a, tx0, c, ty0 - c * zc];
  }

  // An empty RGBA texture we write tiles into directly (texSubImage2D), with mipmaps for grazing views.
  makeTexture(w, h, wrap = THREE.RepeatWrapping) {
    const tex = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = wrap;
    tex.anisotropy = 8;
    tex.flipY = false;
    tex.needsUpdate = true;
    this.renderer.initTexture(tex);
    tex.image.data = null; // the GPU copy is all we need from now on
    return tex;
  }

  makeWindow(z, name) {
    const tex = this.makeTexture(WIN * TILE, WIN * TILE);
    // per slot: the tile it holds (relative to the base tile) and when it arrived (uSatTime seconds)
    const slots = new THREE.DataTexture(new Float32Array(WIN * WIN * 4).fill(-1), WIN, WIN, THREE.RGBAFormat, THREE.FloatType);
    slots.needsUpdate = true;
    satUniforms[name].value = tex;
    satUniforms[name + 'Slots'].value = slots;
    // base tile: a multiple of WIN near the area origin (see the precision note at the top)
    const [ox, oy] = tileXY(this.meta.origin.lat, this.meta.origin.lon, z);
    const bx = Math.floor(ox / WIN) * WIN, by = Math.floor(oy / WIN) * WIN;
    return { z, tex, slots, bx, by, map: satUniforms[name + 'Map'].value, ctr: satUniforms[name + 'Ctr'].value, cx: null, cy: null, want: new Map(), dirty: false };
  }

  async loadFar(a) {
    const m = 300; // margin so the edge of the area still has imagery when flying
    const [la0, lo0] = this.latLon(a.minX - m, a.minZ - m), [la1, lo1] = this.latLon(a.maxX + m, a.maxZ + m);
    const [fx0, fy0] = tileXY(la0, lo0, FAR_Z), [fx1, fy1] = tileXY(la1, lo1, FAR_Z);
    const x0 = Math.floor(fx0), y0 = Math.floor(fy0), nx = Math.floor(fx1) - x0 + 1, ny = Math.floor(fy1) - y0 + 1;
    const tex = this.makeTexture(nx * TILE, ny * TILE, THREE.ClampToEdgeWrapping);
    const target = { tex, dirty: false };
    const jobs = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      jobs.push(this.fetchTile(x0 + i, y0 + j, FAR_Z).then((img) => img && this.upload(target, img, i * TILE, j * TILE)));
    }
    await Promise.all(jobs);
    this.finish(target);
    // uv = (tile - x0) / nx
    const [a0, b0, c0, d0] = this.tileMap(FAR_Z, 0);
    satUniforms.uSatFarMap.value.set(a0 / nx, (b0 - x0) / nx, c0 / ny, (d0 - y0) / ny);
    satUniforms.uSatFar.value = tex;
    this.far = target;
  }

  // prio: lower goes first (moving windows: distance from the window centre, in metres)
  fetchTile(x, y, z, still = () => true, prio = 0) {
    return new Promise((resolve) => {
      this.queue.push({ x, y, z, still, resolve, prio });
      this.pump();
    });
  }

  pump() {
    while (this.active < MAX_REQUESTS && this.queue.length) {
      let k = 0;
      for (let i = 1; i < this.queue.length; i++) if (this.queue[i].prio < this.queue[k].prio) k = i;
      const job = this.queue.splice(k, 1)[0];
      if (!job.still()) { job.resolve(null); continue; }
      this.active++;
      fetch(this.urlFor(job.x, job.y, job.z))
        .then((r) => (r.ok && r.headers.get('x-ve-tile-info') !== 'no-tile' ? r.blob() : null))
        .then((b) => (b ? createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }) : null))
        .then((img) => { this.stats.loaded += img ? 1 : 0; job.resolve(img); })
        .catch(() => { this.stats.failed++; job.resolve(null); })
        .finally(() => { this.active--; this.pump(); });
    }
  }

  // Copy one tile image into a texture, through three's state tracker so its texture cache stays right.
  upload(target, img, ox, oy) {
    const gl = this.gl, glTex = this.renderer.properties.get(target.tex).__webglTexture;
    this.renderer.state.bindTexture(gl.TEXTURE_2D, glTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, ox, oy, gl.RGBA, gl.UNSIGNED_BYTE, img);
    img.close();
    target.dirty = true;
  }

  finish(target) {
    if (!target.dirty) return;
    const gl = this.gl;
    this.renderer.state.bindTexture(gl.TEXTURE_2D, this.renderer.properties.get(target.tex).__webglTexture);
    gl.generateMipmap(gl.TEXTURE_2D);
    target.dirty = false;
  }

  // Keep the moving windows around the camera, a little ahead along vel (m/s). Cheap when nothing changes.
  update(cam, vel) {
    if (!this.near) return;
    satUniforms.uSatTime.value = performance.now() / 1000 - this.t0;
    for (const w of [this.coarse, this.mid, this.near]) this.updateWindow(w, cam, vel);
  }

  updateWindow(w, cam, vel) {
    const tileM = 40075016 * Math.cos((this.meta.origin.lat * Math.PI) / 180) / 2 ** w.z; // tile size, metres
    const sp = vel ? Math.hypot(vel.x, vel.z) : 0;
    const ahead = sp > 1 ? Math.min(sp * AHEAD_S, AHEAD_MAX * tileM) / sp : 0;
    const [lat, lon] = this.latLon(cam.x + (vel?.x || 0) * ahead, cam.z + (vel?.z || 0) * ahead);
    const [tx, ty] = tileXY(lat, lon, w.z);
    w.ctr.set(tx - w.bx, ty - w.by);
    const cx = Math.floor(tx), cy = Math.floor(ty);
    if (cx !== w.cx || cy !== w.cy) {
      w.cx = cx; w.cy = cy;
      const [a, b, c, d] = this.tileMap(w.z, cam.z);
      w.map.set(a, b - w.bx, c, d - w.by);
      const want = new Map();
      for (let j = -WIN / 2; j < WIN / 2; j++) for (let i = -WIN / 2; i < WIN / 2; i++) {
        const x = cx + i, y = cy + j;
        want.set(`${x},${y}`, [x, y]);
      }
      // nearest tiles first
      const fresh = [...want.values()].filter(([x, y]) => !w.want.has(`${x},${y}`))
        .sort((p, q) => Math.hypot(p[0] - tx, p[1] - ty) - Math.hypot(q[0] - tx, q[1] - ty));
      w.want = want;
      for (const [x, y] of fresh) {
        const key = `${x},${y}`;
        const prio = Math.hypot(x + 0.5 - tx, y + 0.5 - ty) * tileM;
        this.fetchTile(x, y, w.z, () => w.want.has(key), prio).then((img) => {
          if (!img) return;
          if (!w.want.has(key)) { img.close(); return; }
          const sx = ((x % WIN) + WIN) % WIN, sy = ((y % WIN) + WIN) % WIN;
          this.upload(w, img, sx * TILE, sy * TILE);
          w.slots.image.data.set([x - w.bx, y - w.by, performance.now() / 1000 - this.t0, 0], (sy * WIN + sx) * 4);
        });
      }
    }
    if (w.dirty) {
      // at most one mipmap rebuild per window per frame, however many tiles arrived
      this.finish(w);
      w.slots.needsUpdate = true;
    }
  }
}

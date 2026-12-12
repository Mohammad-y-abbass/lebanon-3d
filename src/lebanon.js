import * as THREE from 'three';
import './style.css';
import { CountryWorld } from './country/world.js';
import { Airports } from './country/airports.js';
import { CountryStreets } from './country/streets.js';
import { loadKit } from './kit.js';
import { createEnvironment } from './sky.js';
import { Atmosphere, atmos } from './atmosphere.js';
import { seaUniforms } from './sea.js';
import { Boats } from './boats.js';
import { Landmarks } from './landmarks.js';
import { Fireworks } from './fireworks.js';
import { Birds } from './birds.js';
import { createPost } from './post.js';
import { Lod } from './lod.js';
import { Satellite, HAS_SATELLITE } from './satellite.js';
import { Plane } from './plane.js';
import { makeProjection } from './geo.js';
import { Minimap } from './minimap.js';
import { Loader } from './loader.js';
import { createControls } from './controls.js';

// Lebanon 3D: the whole country streamed in tiles (src/country/world.js), flown in the Cessna 172 (src/plane.js),
// mini map in src/minimap.js. Data: `pnpm data` (see README.md).

const params = new URLSearchParams(location.search);
const QUALITY = params.get('quality') || 'high';
const POST = QUALITY !== 'low' && params.get('post') !== '0';
const loader = new Loader(); // blank screen with the Lebanon loading icon until the area around the plane is in
loader.progress(null);

// Start points: lat, lon, height above ground (m), heading (deg)
const STARTS = {
  dahye: [33.851, 35.505, 150, 330],
  beirut: [33.885, 35.49, 250, 60],
  jounieh: [33.97, 35.6, 350, 30],
  byblos: [34.12, 35.63, 300, 20],
  qadisha: [34.255, 35.9, 600, 100],
  baalbek: [34.0, 36.2, 400, 20],
  saida: [33.56, 35.37, 300, 20],
  tyre: [33.27, 35.2, 300, 30],
  tripoli: [34.44, 35.83, 350, 200],
  bikfaya: [33.915, 35.665, 110, 60],
};

async function main() {
  const renderer = new THREE.WebGLRenderer({ antialias: !POST, powerPreference: 'high-performance', logarithmicDepthBuffer: true });
  // One rendered pixel per CSS pixel: a scaled desktop (1.25x) otherwise costs ~1.5x the pixels, and SMAA
  // already smooths the edges. ?dpr=1.5 to trade speed for sharpness.
  renderer.setPixelRatio(Math.min(devicePixelRatio, Number(params.get('dpr') ?? 1)));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.info.autoReset = false;
  renderer.shadowMap.enabled = QUALITY !== 'low';
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.getElementById('app').appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.2, 45000);
  const lod = new Lod();
  let sat = null;
  if (HAS_SATELLITE) {
    // roofs and ground near the camera get the sharp z18/z19 windows; the far level covers just the origin
    sat = await new Satellite({ origin: { lat: 33.8453, lon: 35.5071 }, areaXZ: { minX: -10, minZ: -10, maxX: 10, maxZ: 10 } }, renderer)
      .init().catch((e) => { console.warn('imagery unavailable:', e.message); return null; });
  }
  const world = await new CountryWorld(scene, sat, lod).init().catch((e) => {
    throw new Error(`no country data (run pnpm lb:build): ${e.message}`);
  });

  const env = createEnvironment(renderer, scene);
  scene.fog = new THREE.FogExp2(0xc9cfd2, 0.00006); // ~50% visibility at 14 km: Lebanese summer haze
  const atmosphere = new Atmosphere({ scene, renderer, env, camera, hemi: env.hemi }); // clock, sun, weather

  const plane = new Plane(scene, camera, (x, z) => world.heightAt(x, z));
  await plane.ready;
  plane.hitAt = (x, y, z) => world.hitAt(x, y, z) || landmarks?.hitAt(x, y, z); // buildings, lamp posts, landmarks
  plane.paved = (x, z) => airports.blocks(x, z); // runways, taxiways, aprons: where landing fast is fine
  // weather the plane's lights, sounds and shake react to
  plane.env = () => ({ night: atmos.uNight.value, wet: atmos.uWet.value, rain: atmosphere.cur.rain, cover: atmosphere.cur.cover, flash: atmosphere.flash });
  const proj = makeProjection(world.meta.origin);
  const kitData = await loadKit();
  const streets = kitData?.meta.pieces.street_lamp ? new CountryStreets(kitData) : null;
  if (streets) { scene.add(streets.group); world.streets = streets; }
  const airports = await new Airports(scene, world).init();
  world.airports = airports;
  world.renderer = renderer;
  const minimap = new Minimap(world, airports);
  let rwyIdx = -1;
  // Loading screen after a start or jump: the plane waits until the area around it is in (world.readiness)
  let holding = 0; // performance.now() when the hold began, 0 = flying
  const holdStart = () => { holding = performance.now(); loader.show(); world.budget = 30; };
  const toast = document.createElement('div');
  toast.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);padding:6px 14px;border-radius:10px;background:rgba(10,14,20,.6);color:#fff;font:14px system-ui,sans-serif;z-index:20;pointer-events:none;transition:opacity .6s;opacity:0'; // hidden until it has a message
  document.body.appendChild(toast);
  const say = (t) => { toast.textContent = t; toast.style.opacity = 1; clearTimeout(say.t); say.t = setTimeout(() => { toast.style.opacity = 0; }, 4000); };
  // on a runway, engine idling: Shift for full power, rotate at ~55 kt with a little back pressure
  const startRunway = (i) => {
    const r = airports.runwayStart(i);
    if (!r) return false;
    rwyIdx = i;
    // the levelled 20 m terrain under the runway must be in before the wheels can sit on it
    const key = `${Math.floor(r.x / world.T)}_${Math.floor(r.z / world.T)}`;
    if (!world.heights.has(key)) { world.loadHeights(key).then(() => startRunway(i)); }
    camera.position.set(r.x, world.heightAt(r.x, r.z) + 3, r.z);
    plane.startOnGround(r.x, r.z, r.heading);
    holdStart();
    say(`${r.name} · Shift: full power, ↓ at 55 kt to lift off`);
    return true;
  };
  const start = (name) => {
    if (name && /^[a-z]{4}$/.test(name) && !STARTS[name]) {
      const i = airports.runways.flatMap((r) => [r, r]).findIndex((r) => (r.icao || '').toLowerCase() === name);
      if (i >= 0 && startRunway(i)) return;
    }
    const [lat, lon, agl, hdg] = STARTS[name] || STARTS.dahye;
    const [x, z] = proj.toXZ(lat, lon);
    camera.position.set(x, world.heightAt(x, z) + agl, z);
    camera.rotation.set(0, -hdg * Math.PI / 180, 0, 'YXZ');
    plane.start(camera.position);
    holdStart();
  };
  start(params.get('start') || 'dahye');
  addEventListener('keydown', (e) => {
    const n = Number(e.key);
    if (e.code.startsWith('Digit') && n >= 1 && n <= Object.keys(STARTS).length) start(Object.keys(STARTS)[n - 1]);
    if (e.code === 'Digit0') startRunway(rwyIdx + 1); // next runway end, all of Lebanon's airports in turn
  });

  const post = POST ? createPost(renderer, scene, camera, { ao: false }) : null;
  if (post) atmosphere.volumetric = post.clouds; // 3D clouds (src/clouds.js) instead of the flat layer
  const boats = new Boats(scene, world); // ships, fishing boats and yachts
  const landmarks = new Landmarks(scene, world); // Raouché rocks, Beirut lighthouse
  const fireworks = new Fireworks(scene, world, plane.audio); // weddings, New Year, Independence Day
  const birds = new Birds(scene, world); // gulls on the coast, eagles over Qadisha
  let whenCache = null, whenAt = 0;
  const beirutWhen = () => { if (whenCache && performance.now() - whenAt < 2000) return whenCache; whenAt = performance.now(); const d = new Date(atmosphere.time), o = { timeZone: 'Asia/Beirut' }; const part = (k) => Number(d.toLocaleString('en-GB', { ...o, [k]: 'numeric' })); return (whenCache = { month: part('month'), day: part('day'), hour: atmosphere.localHour(), weekday: ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(d.toLocaleString('en-US', { ...o, weekday: 'short' })) }); };
  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight); post?.setSize(innerWidth, innerHeight);
  });

  const NAMES = { dahye: 'Dahye', beirut: 'Beirut', jounieh: 'Jounieh', byblos: 'Byblos', qadisha: 'Qadisha', baalbek: 'Baalbek', saida: 'Saida', tyre: 'Tyre', tripoli: 'Tripoli', bikfaya: 'Bikfaya' };
  createControls({
    places: Object.keys(STARTS).map((k) => [k, NAMES[k] || k]),
    fly: start, nextRunway: () => startRunway(rwyIdx + 1), toggleMap: () => minimap.toggleBig(), plane,
  });
  // frame rate, always shown next to the Controls button; ?debug adds what is loaded
  const info = document.body.appendChild(document.createElement('div'));
  info.style.cssText = 'position:fixed;left:200px;top:12px;padding:5px 9px;border-radius:9px;background:rgba(10,14,20,.58);color:#fff;font:600 12px system-ui,sans-serif;font-variant-numeric:tabular-nums;pointer-events:none;z-index:20';
  const attrib = document.createElement('div');
  attrib.style.cssText = 'position:fixed;right:8px;bottom:4px;color:#fff;opacity:.75;font:10px system-ui;text-shadow:0 0 3px #000;z-index:20';
  attrib.textContent = [sat?.attribution, ...world.meta.attribution, 'Cessna 172P model: FlightGear (GPL-2.0)'].filter(Boolean).join(' · ');
  document.body.appendChild(attrib);

  const timer = new THREE.Timer();
  timer.connect(document);
  const shadowCenter = new THREE.Vector3(), camDir = new THREE.Vector3();
  let fpsT = 0, fpsN = 0, fps = 0;
  renderer.setAnimationLoop((t) => {
    timer.update(t);
    const dt = timer.getDelta();
    if (holding) {
      const r = world.readiness(camera.position);
      loader.progress(r.done / Math.max(1, r.total));
      // done, or give up after 30 s (a slow network shouldn't keep the plane on hold for ever)
      if ((r.total > 0 && r.done >= r.total && performance.now() - holding > 800) || performance.now() - holding > 30000) {
        holding = 0; loader.hide(); world.budget = 0;
      }
    } else plane.update(dt);
    world.vel.copy(holding ? camDir.set(0, 0, 0) : plane.flight.vel);
    const cp = camera.position;
    world.update(cp);
    lod.update(cp);
    streets?.update(cp);
    sat?.update(cp, world.vel); // sharp photo windows, shifted ahead along the flight
    const f = plane.flight.pos;
    shadowCenter.set(f.x, world.heightAt(f.x, f.z), f.z);
    atmosphere.update(dt, cp);
    seaUniforms.uTime.value += dt; // waves
    boats.update(dt, cp, { night: atmos.uNight.value, day: atmos.uDay.value, seaState: seaUniforms.uSeaState.value });
    landmarks.update(dt, cp, { night: atmos.uNight.value, haze: Math.min(1, atmosphere.cur.cover + atmosphere.cur.rain) });
    fireworks.update(dt, cp, { night: atmos.uNight.value * (1 - atmosphere.cur.rain), when: beirutWhen() });
    birds.update(dt, cp, { day: (1 - atmos.uNight.value) * (1 - atmosphere.cur.rain) });
    seaUniforms.uSeaState.value += (Math.min(1, 0.25 + atmosphere.cur.cover * 0.35 + atmosphere.cur.rain * 0.55 + atmosphere.cur.snow * 0.3) - seaUniforms.uSeaState.value) * Math.min(1, dt * 0.2);
    env.follow(shadowCenter);
    env.sky.position.copy(cp); // the sky dome is 20 km across: keep the camera inside it
    env.tick(timer.getElapsed());
    const fl = plane.flight;
    camera.getWorldDirection(camDir);
    if (fpsN % 10 === 0) minimap.loaded = world.readiness(fl.pos).radius;
    minimap.update(t, { x: fl.pos.x, z: fl.pos.z, heading: fl.attitude().heading, speed: fl.airspeed, agl: fl.agl },
      (Math.atan2(camDir.x, -camDir.z) * 180) / Math.PI);
    renderer.info.reset();
    if (post) post.render(); else renderer.render(scene, camera);
    fpsT += dt; fpsN++;
    if (fpsT > 0.5) {
      fps = Math.round(fpsN / fpsT); fpsT = 0; fpsN = 0;
      info.textContent = `${fps} fps`;
      if (params.has('debug')) info.textContent += ` · ${renderer.info.render.calls} draw calls · ${world.stats.terrain} terrain · ${world.stats.city} city · ${[...world.far.values()].filter((f) => f.mesh).length} far tiles`;
      info.style.color = fps >= 45 ? '#9be59b' : fps >= 25 ? '#f0d36a' : '#ff8a80';
    }
  });
  window.lebanon = { post, boats, landmarks, fireworks, birds, minimap, streets, scene, camera, renderer, world, plane, sat, lod, start, atmosphere };
}

main().catch((err) => {
  console.error(err);
  loader.error(`Error: ${err.message}`);
});

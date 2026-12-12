import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

// Sun, sky dome, image-based lighting from the sky, haze, and a shadow box that follows the player.

// elevation: degrees above the horizon. bearing: compass degrees (0 north, 90 east, 180 south).
// Default: Beirut mid-afternoon, sun in the west-south-west.
export function createEnvironment(renderer, scene, { elevation = 38, bearing = 240 } = {}) {
  const sky = new Sky();
  sky.scale.setScalar(20000);
  const u = sky.material.uniforms;
  u.turbidity.value = 6; // Beirut haze
  u.rayleigh.value = 1.6;
  u.mieCoefficient.value = 0.006;
  u.mieDirectionalG.value = 0.85;
  if (u.cloudCoverage) u.cloudCoverage.value = 0; // clouds are their own layer now (src/atmosphere.js)

  // Twilight and grey skies (src/atmosphere.js): three's sky model goes black once the sun is ~2° down, but
  // the real sky stays deep blue, orange towards the sunset, for another hour. Under rain or snow cloud the
  // whole dome turns grey.
  u.uTwilight = { value: 0 };
  u.uGrey = { value: 0 };
  u.uGreyGain = { value: 1 };
  u.uCityGlow = { value: 0 };
  sky.material.fragmentShader = sky.material.fragmentShader
    .replace('uniform float time;', 'uniform float time;\nuniform float uTwilight, uGrey, uGreyGain, uCityGlow;')
    .replace('gl_FragColor = vec4( texColor, 1.0 );', `
      {
        float hh = max(direction.y, 0.0);
        vec2 sd = normalize(vSunDirection.xz + 1e-5);
        float toward = pow(dot(normalize(direction.xz + 1e-5), sd) * 0.5 + 0.5, 3.0);
        vec3 hor = mix(vec3(0.030, 0.034, 0.060), vec3(0.11, 0.045, 0.018), toward * (1.0 - smoothstep(0.0, 0.35, hh)));
        vec3 twi = mix(hor, vec3(0.006, 0.011, 0.032), pow(smoothstep(0.0, 0.6, hh), 0.6));
        texColor += twi * uTwilight + vec3(0.0004, 0.0006, 0.0013);
        // light pollution: an orange glow low over the land (east; the sea to the west is darker)
        float land = 0.35 + 0.65 * smoothstep(-0.6, 0.6, normalize(direction.xz + 1e-5).x);
        texColor += vec3(0.020, 0.010, 0.004) * uCityGlow * land * exp(-hh * 9.0);
        float l = dot(texColor, vec3(0.3, 0.55, 0.15));
        texColor = mix(texColor, vec3(l) * vec3(0.93, 0.96, 1.0) * uGreyGain, uGrey);
      }
      gl_FragColor = vec4( texColor, 1.0 );`);
  sky.material.needsUpdate = true;

  const sunDir = new THREE.Vector3().setFromSphericalCoords(
    1,
    THREE.MathUtils.degToRad(90 - elevation),
    THREE.MathUtils.degToRad(180 - bearing), // three's spherical theta is measured from +z (south) towards +x (east)
  );
  u.sunPosition.value.copy(sunDir);
  scene.add(sky);

  // Environment map from the sky for reflections and ambient light; refresh() re-renders it after the sun or
  // the weather has moved on (src/atmosphere.js). The copy shares the sky's material.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.material = sky.material;
  envSky.scale.setScalar(20000);
  envScene.add(envSky);
  let envRT = pmrem.fromScene(envScene, 0, 1, 30000);
  scene.environment = envRT.texture;
  const refresh = () => {
    const old = envRT;
    envRT = pmrem.fromScene(envScene, 0, 1, 30000);
    scene.environment = envRT.texture;
    old.dispose();
  };
  // Lighting balance (tuned 2026-12-08). Direct sun dominates; sky light is kept low because the
  // shaders' canyon occlusion only removes it where buildings block the sky (see LIGHT_GLSL).
  scene.environmentIntensity = 0.3;

  const sun = new THREE.DirectionalLight(0xffe7c8, 3.0); // late-afternoon, slightly warm
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const S = 110; // half-size of the shadow box around the player, metres
  Object.assign(sun.shadow.camera, { left: -S, right: S, top: S, bottom: -S, near: 1, far: 800 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.4;
  scene.add(sun, sun.target);

  // Sky (cool) from above, sun-warmed dust and plaster bounce from below.
  const hemi = new THREE.HemisphereLight(0xc9d5de, 0xa88d6c, 0.55);
  scene.add(hemi);

  // Haze: ~60% visibility at 1 km, gone by ~3 km (matches the buildings' draw range).
  scene.fog = new THREE.FogExp2(0xd3d1c9, 0.0007); // warm grey dust haze

  return {
    sky,
    sun,
    hemi,
    skyUniforms: u,
    refresh,
    setLightDir(d) { sunDir.copy(d); },
    tick(seconds) {
      if (u.time) u.time.value = seconds;
    },
    // Keep the shadow box centred on the player, snapped to texels to avoid shimmering.
    follow(target) {
      const texel = (2 * S) / sun.shadow.mapSize.x;
      const cx = Math.round(target.x / texel) * texel;
      const cz = Math.round(target.z / texel) * texel;
      sun.target.position.set(cx, target.y, cz);
      sun.position.set(cx + sunDir.x * 400, target.y + sunDir.y * 400, cz + sunDir.z * 400);
    },
  };
}

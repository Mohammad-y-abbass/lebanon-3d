import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { CloudPass } from './clouds.js';

// The "camera" look: scene in HDR -> optional screen-space AO (contact shadows) -> tone mapping (renderer.toneMapping, applied by OutputPass) -> colour grade -> SMAA.
// Cost matters on the Intel iGPU: AO runs at half resolution and is opt-in (off in lebanon.js).

const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uContrast: { value: 0.18 },   // S-curve amount
    uSaturation: { value: 1.06 },
    uLift: { value: new THREE.Vector3(0.012, 0.010, 0.008) }, // warm, dusty blacks (Beirut haze)
    uVignette: { value: 0.22 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uContrast, uSaturation, uVignette;
    uniform vec3 uLift;
    varying vec2 vUv;
    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      vec3 c = tex.rgb; // display-referred (after tone mapping + sRGB)
      c = mix(c, c * c * (3.0 - 2.0 * c), uContrast);
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, uSaturation);
      c = uLift + c * (1.0 - uLift);
      vec2 d = vUv - 0.5;
      c *= 1.0 - uVignette * dot(d, d) * 2.0;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), tex.a);
    }`,
};

export function createPost(renderer, scene, camera, { ao = true } = {}) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType });
  target.depthTexture = new THREE.DepthTexture(size.x, size.y); // the volumetric clouds need the scene's depth
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const clouds = new CloudPass(renderer, camera);
  composer.addPass(clouds);

  let gtao = null;
  if (ao) {
    gtao = new GTAOPass(scene, camera, Math.round(size.x / 2), Math.round(size.y / 2));
    gtao.output = GTAOPass.OUTPUT.Default;
    gtao.blendIntensity = 0.8;
    gtao.updateGtaoMaterial({ radius: 1.2, distanceExponent: 1.5, thickness: 1.0, scale: 1.0, samples: 8 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 8 });
    composer.addPass(gtao);
  }
  composer.addPass(new OutputPass());
  const grade = new ShaderPass(GradeShader);
  composer.addPass(grade);
  composer.addPass(new SMAAPass(size.x, size.y));

  return {
    composer,
    clouds,
    grade,
    gtao,
    render() { composer.render(); },
    setSize(w, h) {
      composer.setSize(w, h);
      if (gtao) gtao.setSize(Math.round((w * renderer.getPixelRatio()) / 2), Math.round((h * renderer.getPixelRatio()) / 2));
    },
  };
}

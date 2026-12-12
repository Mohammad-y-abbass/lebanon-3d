import * as THREE from 'three';
import { NOISE_GLSL, patchMaterial } from './shaders.js';
import { SAT_GLSL, satUniforms } from './satellite.js';

// Land-use patches (parks, parking, pitches...) draped on the terrain.

const KIND_CODE = { park: 0, grass: 1, trees: 2, cemetery: 3, pitch: 4, parking: 5, campus: 6, sand: 7, dirt: 8, water: 9 };

export function createAreas(areas, terrain) {
  const pos = [], kind = [];
  for (const a of areas) {
    const contour = a.outer.map(([x, z]) => new THREE.Vector2(x, z));
    const holes = (a.holes || []).map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
    const all = [...a.outer, ...(a.holes || []).flat()];
    const code = KIND_CODE[a.kind] ?? 8;
    const lift = a.kind === 'parking' ? 0.1 : 0.06;
    for (const t of THREE.ShapeUtils.triangulateShape(contour, holes)) {
      let [p, q, r] = t.map((i) => all[i]);
      const cross = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
      if (cross > 0) [q, r] = [r, q];
      for (const [x, z] of [p, q, r]) { pos.push(x, terrain.heightAt(x, z) + lift, z); kind.push(code); }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  geo.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ roughness: 0.95, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  patchMaterial(m, {
    key: 'areas-v2',
    uniforms: satUniforms,
    vertex: {
      decl: 'attribute float aKind; varying float vK; varying vec3 vWPos;',
      replace: { '#include <begin_vertex>': '#include <begin_vertex>\nvK = aKind; vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;' },
    },
    fragment: {
      decl: 'varying float vK; varying vec3 vWPos;\n' + NOISE_GLSL + SAT_GLSL,
      replace: {
        '#include <color_fragment>': /* glsl */ `
          #include <color_fragment>
          vec2 wp = vWPos.xz;
          float n = fbm(wp * 0.3), f = vnoise(wp * 8.0);
          int k = int(vK + 0.5);
          vec3 col;
          float rough = 0.95;
          if (k <= 2) { col = mix(vec3(0.30, 0.36, 0.17), vec3(0.47, 0.45, 0.28), n); }        // dry Mediterranean grass
          else if (k == 3) { col = mix(vec3(0.6, 0.58, 0.52), vec3(0.36, 0.4, 0.24), n); }     // cemetery
          else if (k == 4) { col = vec3(0.22, 0.42, 0.2) * (0.9 + 0.1 * step(0.5, fract(wp.x / 5.0))); } // pitch
          else if (k == 5) { col = vec3(0.27, 0.27, 0.27) * (0.85 + 0.3 * n); }                 // parking
          else if (k == 6) { col = vec3(0.66, 0.64, 0.6) * (0.85 + 0.25 * n); }                 // campus paving
          else if (k == 7) { col = vec3(0.78, 0.71, 0.56); }                                     // sand
          else if (k == 9) { col = vec3(0.12, 0.25, 0.32); rough = 0.05; }                       // water
          else { col = vec3(0.52, 0.45, 0.36) * (0.85 + 0.3 * n); }                             // dirt / lots
          col *= 0.9 + 0.2 * f;
          diffuseColor.rgb = srgb(col);
          float sd = length(wp - cameraPosition.xz);
          vec4 sat = satColor(wp, sd);
          diffuseColor.rgb = mix(diffuseColor.rgb, satAlbedo(sat.rgb) * mix(1.0, 0.9 + 0.2 * f, 1.0 - smoothstep(25.0, 90.0, sd)), sat.a * 0.9);
        `,
      },
    },
  });
  const mesh = new THREE.Mesh(geo, m);
  mesh.receiveShadow = true;
  mesh.name = 'areas';
  return mesh;
}


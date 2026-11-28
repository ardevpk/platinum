import * as THREE from 'three';
import type { ProductSlug } from '../products';
import { Rig } from './instrument';
import { sandboxes, volumes } from './cartridges';
import { inference, runners } from './transport';
import { browsers } from './terminal';

const models = { sandboxes, volumes, runners, inference, browsers };
// Each instrument has a fixed three-quarter view that exposes its working surface.
const framing = {
  sandboxes: { azimuth: .46, elevation: .49, centerY: 1.03, span: 7.82 },
  volumes:   { azimuth: .64, elevation: .45, centerY: 1.19, span: 7.95 },
  runners:   { azimuth: .41, elevation: .44, centerY: 1.00, span: 7.58 },
  inference: { azimuth: .41, elevation: .43, centerY: 1.12, span: 7.48 },
  browsers:  { azimuth: .48, elevation: .45, centerY: 1.18, span: 7.95 },
} as const;

export function buildInstrument(slug: ProductSlug) {
  const rig = new Rig();
  models[slug](rig);
  rig.batch();
  return rig;
}

// A long overhead strip, a side softbox and a narrow backlight produce legible reflections
// on the curved parts as they turn. The studio stays outside the camera's field of view.
function studioLighting(renderer: THREE.WebGLRenderer) {
  const room = new THREE.Scene();
  room.background = new THREE.Color(0x32343a);
  const lights = [
    { position: [-2, 6, 2], width: 8, height: 3, power: 4.1 },
    { position: [5, 2, 1], width: 2, height: 7, power: 2.2 },
    { position: [-3, 2, -4], width: 7, height: 1.5, power: 4.8 },
  ];
  for (const light of lights) {
    const material = new THREE.MeshBasicMaterial({ color: new THREE.Color().setScalar(light.power) });
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(light.width, light.height), material);
    panel.position.fromArray(light.position);
    panel.lookAt(0, 0, 0);
    room.add(panel);
  }
  const generator = new THREE.PMREMGenerator(renderer);
  const environment = generator.fromScene(room, .035, .1, 20, { size: 128 });
  generator.dispose();
  for (const object of room.children) {
    if (object instanceof THREE.Mesh) {
      object.geometry.dispose();
      object.material.dispose();
    }
  }
  return environment;
}

export function createStage(canvas: HTMLCanvasElement, slug: ProductSlug) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 40);
  const rig = buildInstrument(slug);
  scene.add(rig.root);

  const studio = studioLighting(renderer);
  scene.environment = studio.texture;
  scene.environmentIntensity = .88;
  scene.add(new THREE.HemisphereLight(0xfcfdff, 0x79757c, .95));
  const key = new THREE.DirectionalLight(0xfffdfb, 2.3);
  key.position.set(-4, 7, 4);
  key.castShadow = true;
  Object.assign(key.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5, near: .1, far: 18 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.mapSize.set(1536, 1536);
  key.shadow.intensity = .64;
  key.shadow.normalBias = .015;
  key.shadow.bias = -.0003;
  scene.add(key);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const view = framing[slug];
  const { azimuth, elevation, centerY } = view;
  camera.position.set(Math.sin(azimuth) * Math.cos(elevation) * 14,
    centerY + Math.sin(elevation) * 14, Math.cos(azimuth) * Math.cos(elevation) * 14);
  camera.lookAt(0, centerY, 0);

  return {
    rig,
    resize(width: number, height: number, pixelRatio: number) {
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(width, height, false);
      const scale = Math.min(width, height * 906 / 636) / view.span;
      camera.left = -width / (2 * scale);
      camera.right = -camera.left;
      camera.top = height / (2 * scale);
      camera.bottom = -camera.top;
      camera.updateProjectionMatrix();
    },
    render() {
      renderer.render(scene, camera);
    },
    dispose() {
      const materials = new Set<THREE.Material>();
      scene.traverse(object => {
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments) {
          object.geometry.dispose();
          const all = Array.isArray(object.material) ? object.material : [object.material];
          all.forEach(material => materials.add(material));
        }
      });
      for (const material of materials) {
        if ('map' in material && material.map instanceof THREE.Texture) material.map.dispose();
        material.dispose();
      }
      studio.dispose();
      key.shadow.dispose();
      renderer.dispose();
    },
  };
}

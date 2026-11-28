// Dimensions are in instrument space. +Y is up and +Z faces the reader.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Spring } from './kit';

export type Point = readonly [number, number, number];
export type Metal = 'body' | 'base' | 'panel' | 'recess' | 'trim' | 'signal' | 'alloy' | 'ceramic';
export type MotionPose = Partial<Record<'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz', number>> & { delay?: number };
type Axis = 'x' | 'y' | 'z';

const palette: Record<Metal, number> = {
  body: 0x35383e, base: 0x25272b, panel: 0x51545a, recess: 0x17191c,
  trim: 0x7d8189, signal: 0xae92ec, alloy: 0xb0b4bc, ceramic: 0xc4c4c0,
};
// Roughness and metalness distinguish bead-blasted housings, bright machined lands and paper stock.
const polished: Record<Metal, readonly [number, number]> = {
  body: [.46, .55], base: [.57, .38], panel: [.40, .54], recess: [.84, .03],
  trim: [.32, .77], signal: [.43, .18], alloy: [.27, .81], ceramic: [.88, .015],
};
const channels = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const;

export class Rig {
  root = new THREE.Group();
  private stepEffects: Array<(step: number) => void> = [];
  private followers: Array<() => void> = [];
  private previousStep: number | null = null;
  private solids = new Map<Metal, THREE.MeshStandardMaterial>();
  private seams = new Map<Metal, THREE.LineBasicMaterial>();
  private joints = new Map<THREE.Group, { poses: MotionPose[]; entry: MotionPose; at: Point; delay: number; springs: Spring[] }>();

  private metal(tone: Metal) {
    let material = this.solids.get(tone);
    if (!material) {
      material = new THREE.MeshStandardMaterial({ color: palette[tone], roughness: polished[tone][0], metalness: polished[tone][1],
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
      this.solids.set(tone, material);
    }
    return material;
  }

  private outline(group: THREE.Group, points: THREE.Vector3[], tone: Metal) {
    let seam = this.seams.get(tone);
    if (!seam) {
      seam = new THREE.LineBasicMaterial({ color: tone === 'signal' ? 0xd9c6ff : 0xa1a6b0,
        transparent: true, opacity: tone === 'recess' ? .20 : .46, depthWrite: false });
      this.seams.set(tone, seam);
    }
    const segments = points.flatMap((p, i) => [p, points[(i + 1) % points.length]]);
    group.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(segments), seam));
  }

  // Extrude the broad face so even a thin sheet can have a generous corner radius.
  slab(parent: THREE.Object3D, at: Point, [w, h, d]: Point, tone: Metal = 'body', radius = .07) {
    let width = w, height = h, depth = d;
    let axis: Axis = 'z';
    if (h <= d && h <= w) {
      height = d; depth = h; axis = 'y';
    } else if (w < d && w < h) {
      width = d; depth = w; axis = 'x';
    }
    const r = Math.max(.0001, Math.min(radius, width * .48, height * .48));
    const x = width / 2, y = height / 2;
    const shape = new THREE.Shape();
    shape.moveTo(x - r, y);
    shape.lineTo(-x + r, y);
    shape.absarc(-x + r, y - r, r, Math.PI / 2, Math.PI, false);
    shape.lineTo(-x, -y + r);
    shape.absarc(-x + r, -y + r, r, Math.PI, Math.PI * 1.5, false);
    shape.lineTo(x - r, -y);
    shape.absarc(x - r, -y + r, r, -Math.PI / 2, 0, false);
    shape.lineTo(x, y - r);
    shape.absarc(x - r, y - r, r, 0, Math.PI / 2, false);
    const bevel = Math.min(r * .18, depth * .16, .022);
    return this.profile(parent, at, shape, depth, axis, tone, bevel, 6);
  }

  profile(parent: THREE.Object3D, at: Point, shape: THREE.Shape, thickness: number, axis: Axis,
    tone: Metal, bevel = .018, segments = 12) {
    const group = new THREE.Group();
    group.position.set(...at);
    parent.add(group);
    const face = new THREE.Group();
    if (axis === 'x') face.rotation.y = Math.PI / 2;
    if (axis === 'y') face.rotation.x = -Math.PI / 2;
    group.add(face);

    const edge = Math.min(bevel, thickness * .18);
    const geom = new THREE.ExtrudeGeometry(shape, { depth: thickness - 2 * edge, bevelEnabled: edge > 0,
      bevelThickness: edge, bevelSize: edge, bevelSegments: 2, curveSegments: segments });
    geom.translate(0, 0, -thickness / 2 + edge);
    const mesh = new THREE.Mesh(geom, this.metal(tone));
    mesh.castShadow = mesh.receiveShadow = true;
    face.add(mesh);
    const points = shape.extractPoints(segments);
    const bounds = new THREE.Box2().setFromPoints(points.shape);
    const extent = bounds.getSize(new THREE.Vector2());
    if (Math.max(extent.x, extent.y, thickness) > .28 && Math.min(extent.x, extent.y) > .09) {
      for (const contour of [points.shape, ...points.holes]) {
        for (const z of [-thickness / 2, thickness / 2]) {
          this.outline(face, contour.map(p => new THREE.Vector3(p.x, p.y, z)), tone);
        }
      }
    }
    return group;
  }

  cylinder(parent: THREE.Object3D, at: Point, radius: number, length: number, axis: Axis, tone: Metal = 'body') {
    const group = new THREE.Group();
    group.position.set(...at);
    parent.add(group);
    const body = new THREE.Group();
    if (axis === 'x') body.rotation.z = Math.PI / 2;
    if (axis === 'z') body.rotation.x = Math.PI / 2;
    group.add(body);
    const divisions = radius > .18 ? 40 : 20;
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, divisions), this.metal(tone));
    body.add(mesh);
    mesh.castShadow = mesh.receiveShadow = true;
    for (const end of [-length / 2, length / 2]) {
      this.outline(body, Array.from({ length: divisions }, (_, i) => {
        const a = i / divisions * Math.PI * 2;
        return new THREE.Vector3(radius * Math.cos(a), end, radius * Math.sin(a));
      }), tone);
    }
    return group;
  }

  label(parent: THREE.Object3D, text: string, at: Point, width: number, height: number, face: 'front' | 'top', accent = false, darkInk = false) {
    const canvas = document.createElement('canvas');
    canvas.height = 144;
    canvas.width = Math.min(2048, Math.max(64, Math.ceil(144 * width / height)));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = darkInk ? '#212128' : accent ? '#d0b7ff' : '#e1e4e8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '600 110px Menlo, Consolas, monospace';
    ctx.fillText(text, canvas.width / 2, 75, canvas.width * .96);
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    const ink = new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), ink);
    mesh.position.set(...at);
    if (face === 'top') mesh.rotation.x = -Math.PI / 2;
    parent.add(mesh);
    return mesh;
  }

  joint(parent: THREE.Object3D, at: Point, poses: MotionPose[], entry: MotionPose = poses[0] ?? {}) {
    const group = new THREE.Group();
    group.position.set(...at);
    this.joints.set(group, { poses, entry, at, delay: 0, springs: channels.map(() => new Spring(0)) });
    parent.add(group);
    return group;
  }

  deck(width: number, depth: number) {
    const deck = new THREE.Group();
    this.root.add(deck);
    const pad = document.createElement('canvas');
    pad.width = 384;
    pad.height = 256;
    const ctx = pad.getContext('2d')!;
    ctx.filter = 'blur(14px)';
    ctx.fillStyle = '#000';
    ctx.fillRect(40, 33, 304, 190);
    const map = new THREE.CanvasTexture(pad);
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(width * 1.26, depth * 1.35),
      new THREE.MeshBasicMaterial({ map, transparent: true, opacity: .65, depthWrite: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.set(.06, -.34, .015);
    shadow.renderOrder = -1;
    deck.add(shadow);
    this.slab(deck, [0, -.23, 0], [width - .18, .2, depth - .18], 'recess', .19);
    this.slab(deck, [0, -.12, 0], [width, .21, depth], 'base', .22);
    this.slab(deck, [0, -.025, 0], [width - .10, .05, depth - .10], 'base', .18);
    for (const side of [-1, 1]) for (const end of [-1, 1]) {
      const x = side * (width / 2 - .21), z = end * (depth / 2 - .21);
      this.cylinder(deck, [x, .003, z], .073, .013, 'y', 'recess');
      this.cylinder(deck, [x, .010, z], .048, .009, 'y', 'panel');
      const slot = this.slab(deck, [x, .017, z], [.062, .004, .013], 'recess', .002);
      slot.rotation.y = -.55;
    }
    return deck;
  }

  onStep(update: (step: number) => void) {
    this.stepEffects.push(update);
  }

  afterPose(update: () => void) {
    this.followers.push(update);
  }

  pose(step: number, dt: number, instant: boolean) {
    if (step !== this.previousStep) this.stepEffects.forEach(update => update(step));
    let moving = false;
    for (const [group, joint] of this.joints) {
      const { poses, entry, at, springs } = joint;
      const pose = step < 0 ? entry : (poses[step] ?? {});
      if (step !== this.previousStep) joint.delay = pose.delay ?? 0;
      joint.delay = instant ? 0 : Math.max(0, joint.delay - dt);
      moving ||= joint.delay > 0;
      channels.forEach((key, i) => {
        if (joint.delay === 0) springs[i].target = pose[key] ?? 0;
        moving = springs[i].step(dt, instant) || moving;
      });
      group.position.set(at[0] + springs[0].value, at[1] + springs[1].value, at[2] + springs[2].value);
      group.rotation.set(springs[3].value, springs[4].value, springs[5].value);
    }
    this.followers.forEach(update => update());
    this.previousStep = step;
    return moving;
  }

  // Batch rigid parts within each linkage. Each drum, hinge and carriage still moves independently.
  batch() {
    this.root.updateMatrixWorld(true);
    const batchable = new Set<THREE.Material>([...this.solids.values(), ...this.seams.values()]);
    for (const anchor of [this.root, ...this.joints.keys()]) {
      const batches = new Map<THREE.Material, THREE.BufferGeometry[]>();
      const inverse = anchor.matrixWorld.clone().invert();
      const visit = (object: THREE.Object3D) => {
        if (this.joints.has(object as THREE.Group)) return;
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments) {
          const material = object.material;
          if (!batchable.has(material)) return;
          const source = object.geometry as THREE.BufferGeometry;
          const geometry = source.index ? source.toNonIndexed() : source.clone();
          geometry.applyMatrix4(inverse.clone().multiply(object.matrixWorld));
          geometry.clearGroups();
          const list = batches.get(material) ?? [];
          list.push(geometry);
          batches.set(material, list);
          object.removeFromParent();
          source.dispose();
        } else {
          [...object.children].forEach(visit);
        }
      };
      [...anchor.children].forEach(visit);
      for (const [material, geometries] of batches) {
        const merged = mergeGeometries(geometries)!;
        geometries.forEach(geom => geom.dispose());
        if (material instanceof THREE.LineBasicMaterial) anchor.add(new THREE.LineSegments(merged, material));
        else {
          const solid = new THREE.Mesh(merged, material);
          solid.castShadow = solid.receiveShadow = true;
          anchor.add(solid);
        }
      }
    }
  }
}

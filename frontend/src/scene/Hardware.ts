import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

type Axis = "x" | "y" | "z";
type Point = [number, number, number];

export function part(
  parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material,
  x: number, y: number, z: number
): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

export function group(parent: THREE.Object3D, name: string, x = 0, y = 0, z = 0): THREE.Group {
  const assembly = new THREE.Group();
  assembly.name = name;
  assembly.position.set(x, y, z);
  parent.add(assembly);
  return assembly;
}

// Four 6 mm T-slots, diagonal webs, enclosed corner reliefs and a tapping bore.
// Extruding this section keeps the slots open even when looking down a rail.
function profile2020(length: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-8.6, 10);
  for (let face = 0; face < 4; face++) {
    const angle = -face * Math.PI / 2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const rotate = (x: number, y: number): [number, number] => [x * c - y * s, y * c + x * s];
    for (const [x, y] of [
      [-3.4, 10], [-3, 9.6], [-3, 8], [-5.7, 8], [-5.7, 7.1], [-2.65, 4.05],
      [2.65, 4.05], [5.7, 7.1], [5.7, 8], [3, 8], [3, 9.6], [3.4, 10], [8.6, 10],
    ]) shape.lineTo(...rotate(x, y));
    shape.quadraticCurveTo(...rotate(10, 10), ...rotate(10, 8.6));
    const pocket = new THREE.Path();
    pocket.moveTo(...rotate(7, 7));
    pocket.lineTo(...rotate(8.85, 7));
    pocket.lineTo(...rotate(8.85, 8.85));
    pocket.lineTo(...rotate(7, 8.85));
    shape.holes.push(pocket);
  }
  shape.holes.push(new THREE.Path().absarc(0, 0, 2.5, 0, Math.PI * 2, false));
  const geo = new THREE.ExtrudeGeometry(shape, { depth: length, bevelEnabled: false, curveSegments: 8 });
  geo.translate(0, 0, -length / 2);
  const { position, normal } = geo.attributes;
  const colors = new Float32Array(position.count * 3);
  // Recessed metal receives substantially less skylight inside the channel.
  for (let i = 0; i < position.count; i++) {
    const depth = 10 - Math.max(Math.abs(position.getX(i)), Math.abs(position.getY(i)));
    const occlusion = Math.abs(normal.getZ(i)) > 0.9 ? 1 :
      THREE.MathUtils.lerp(1, 0.12, THREE.MathUtils.smoothstep(depth, 0.3, 4.9));
    colors.fill(occlusion, 3 * i, 3 * i + 3);
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geo;
}

function finish(color: number, metalness: number, roughness: number) {
  return new THREE.MeshStandardMaterial({ color, metalness, roughness });
}

function treeRoot(node: THREE.Object3D) {
  while (node.parent) node = node.parent;
  return node;
}

// Kept per machine, so replacing a rack never disposes another rack's materials.
export class Hardware {
  readonly alloy = finish(0xc4cad4, 0.66, 0.32);
  readonly extrusion = new THREE.MeshStandardMaterial({
    color: 0xc4cad4, metalness: 0.58, roughness: 0.34, vertexColors: true,
  });
  readonly steel = finish(0xa7b5c4, 0.78, 0.27);
  readonly graphite = finish(0x475569, 0.55, 0.36);
  readonly black = finish(0x222d39, 0.38, 0.39);
  readonly rubber = finish(0x18232e, 0.06, 0.72);
  readonly socket = finish(0x101622, 0.22, 0.68);
  // Frame, boom and carriage are batched before they share a scene tree.
  private readonly shapes = new WeakMap<THREE.Object3D, Map<string, THREE.BufferGeometry>>();

  private shape(parent: THREE.Object3D, key: string, create: () => THREE.BufferGeometry) {
    const root = treeRoot(parent);
    let cache = this.shapes.get(root);
    if (!cache) {
      cache = new Map();
      this.shapes.set(root, cache);
    }
    const existing = cache.get(key);
    if (existing) return existing;
    const geometry = create();
    cache.set(key, geometry);
    const evict = () => {
      cache.delete(key);
      geometry.removeEventListener("dispose", evict);
    };
    geometry.addEventListener("dispose", evict);
    return geometry;
  }

  beam(parent: THREE.Object3D, axis: Axis, length: number, ...p: Point): void {
    const geo = this.shape(parent, `beam:${length}`, () => profile2020(length));
    const rail = part(parent, geo, this.extrusion, ...p);
    if (axis === "x") rail.rotation.y = Math.PI / 2;
    if (axis === "y") rail.rotation.x = -Math.PI / 2;
  }

  block(parent: THREE.Object3D, mat: THREE.Material, size: Point, pos: Point, fillet = 0.65) {
    const geometry = fillet ? new RoundedBoxGeometry(...size, 1, fillet) : new THREE.BoxGeometry(...size);
    return part(parent, geometry, mat, ...pos);
  }

  round(parent: THREE.Object3D, mat: THREE.Material, radius: number, length: number,
        pos: Point, axis: Axis = "y", sides = 24) {
    const geometry = this.shape(parent, `round:${sides}`, () => new THREE.CylinderGeometry(1, 1, 1, sides));
    const mesh = part(parent, geometry, mat, ...pos);
    mesh.scale.set(radius, length, radius);
    if (axis === "x") mesh.rotation.z = -Math.PI / 2;
    if (axis === "z") mesh.rotation.x = Math.PI / 2;
    return mesh;
  }

  screw(parent: THREE.Object3D, pos: Point, axis: Axis = "y", sign = 1, r = 2.8): void {
    const at = (offset: number): Point => [
      pos[0] + (axis === "x" ? sign * offset : 0),
      pos[1] + (axis === "y" ? sign * offset : 0),
      pos[2] + (axis === "z" ? sign * offset : 0),
    ];
    this.round(parent, this.black, r * 1.16, 0.55, at(0.27), axis, 16);
    this.round(parent, this.steel, r, 1.65, at(1.35), axis, 16);
    this.round(parent, this.socket, r * 0.53, 0.08, at(2.19), axis, 6);
  }
}

function mergeMeshes(meshes: THREE.Mesh[], inverse: THREE.Matrix4, keepUV: boolean) {
  const geometries: THREE.BufferGeometry[] = [];
  try {
    for (const mesh of meshes) {
      const geo = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
      geometries.push(geo);
      if (!keepUV) geo.deleteAttribute("uv");
      geo.applyMatrix4(inverse.clone().multiply(mesh.matrixWorld));
    }
    return mergeGeometries(geometries);
  } finally {
    for (const geometry of geometries) geometry.dispose();
  }
}

/** Bake only siblings with the same motion, keeping all actuator pivots intact. */
export function batchAssembly(root: THREE.Group, moving: Set<THREE.Object3D>): void {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const batches = new Map<THREE.MeshStandardMaterial, THREE.Mesh[]>();
  function collect(object: THREE.Object3D) {
    if (moving.has(object)) return;
    if (object instanceof THREE.Mesh) {
      const mat = object.material;
      if (!Array.isArray(mat) && !mat.transparent && mat instanceof THREE.MeshStandardMaterial) {
        object.castShadow = object.receiveShadow = true;
        if (!(object instanceof THREE.InstancedMesh) && object.layers.mask === 1) {
          if (!batches.has(mat)) batches.set(mat, []);
          batches.get(mat)!.push(object);
        }
      }
    }
    object.children.forEach(collect);
  }
  root.children.forEach(collect);
  const retired = new Set<THREE.BufferGeometry>();
  try {
    for (const [mat, meshes] of batches) {
      if (meshes.length < 2) continue;
      const merged = mergeMeshes(meshes, inverse, !!mat.map);
      if (!merged) continue;
      for (const mesh of meshes) {
        for (const child of [...mesh.children]) root.attach(child);
        mesh.removeFromParent();
        retired.add(mesh.geometry);
      }
      const batch = new THREE.Mesh(merged, mat);
      batch.castShadow = batch.receiveShadow = true;
      root.add(batch);
    }
  } finally {
    // A moving pivot, a sibling assembly or a failed batch may still use a source.
    if (retired.size) {
      treeRoot(root).traverse(node => {
        if (node instanceof THREE.Mesh || node instanceof THREE.Line || node instanceof THREE.Points) {
          retired.delete(node.geometry);
        }
      });
      for (const geometry of retired) geometry.dispose();
    }
  }
}

export function disposeAssembly(root: THREE.Group): void {
  const resources = new Set<{ dispose(): void }>();
  root.traverse(obj => {
    if (obj instanceof THREE.InstancedMesh) resources.add(obj);
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
      resources.add(obj.geometry);
      for (const mat of [obj.material].flat()) {
        resources.add(mat);
        if (mat.map) resources.add(mat.map);
      }
    }
  });
  resources.forEach(resource => resource.dispose());
  root.clear();
}

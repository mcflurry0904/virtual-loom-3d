import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { SlotState, WorkArea } from "../types/protocol";
import { batchAssembly, group, Hardware, part } from "./Hardware";

const TAU = 2 * Math.PI;
const THICKNESS = 6;
const BORE_RADIUS = 3.6;
const SEGMENTS = 16;
const RAIL_WIDTH = 10;

function roundedRect(w: number, d: number, r: number): THREE.Shape {
  const x = w / 2 - r;
  const z = d / 2 - r;
  const path = new THREE.Shape();
  path.absarc(x, z, r, 0, Math.PI / 2);
  path.absarc(-x, z, r, Math.PI / 2, Math.PI);
  path.absarc(-x, -z, r, Math.PI, Math.PI * 1.5);
  path.absarc(x, -z, r, Math.PI * 1.5, TAU);
  path.closePath();
  return path;
}

// Shapes are drawn in XY and then laid flat with local +Y facing the rear of the rack.
function drill(shape: THREE.Shape, x: number, z: number, radius: number): void {
  const circle = new THREE.Path();
  circle.absarc(x, -z, radius, 0, TAU);
  shape.holes.push(circle);
}

// Leave half a 10 mm grid interval between each bore centre and the nearest etched line.
function boreCentres(length: number): number[] {
  const coords = [];
  for (let p = 5; p <= length - 5; p += 20) coords.push(p - length / 2);
  return coords;
}

function buildTray(
  tray: THREE.Group, width: number, depth: number, hardware: Hardware, railZ: number[]
): void {
  const silver = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.46, roughness: 0.43 });
  const face = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.09, roughness: 0.75 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x8996a5, metalness: 0.7, roughness: 0.31 });

  const rim = roundedRect(width + 58, depth + 54, 9);
  const flange = roundedRect(width + 48, depth + 44, 4);
  rim.holes.push(flange);
  const edge = new THREE.ExtrudeGeometry(rim, {
    depth: THICKNESS - 2, bevelThickness: 1, bevelSize: 1, bevelSegments: 2, curveSegments: SEGMENTS / 2,
  }).rotateX(-Math.PI / 2);
  part(tray, edge, silver, 0, 1 - THICKNESS, 0);

  const xs = boreCentres(width);
  const zs = boreCentres(depth);
  const holes: THREE.Vector3[] = [];
  function vent(shape: THREE.Shape, x: number, z: number): void {
    // On non-standard work areas a support can fall under a row of holes.
    if (railZ.some(rail => Math.abs(rail - z) < RAIL_WIDTH / 2 + BORE_RADIUS)) return;
    drill(shape, x, z, BORE_RADIUS);
    holes.push(new THREE.Vector3(x, 0, z));
  }

  // Triangulate short rows separately so a larger work area doesn't make the polygon
  // triangulator search across hundreds of unrelated holes at startup.
  const left = -width / 2;
  const back = -depth / 2;
  function strip(z0: number, z1: number): THREE.Shape {
    return new THREE.Shape([
      new THREE.Vector2(left, -z0), new THREE.Vector2(-left, -z0),
      new THREE.Vector2(-left, -z1), new THREE.Vector2(left, -z1),
    ]);
  }
  const rows = zs.map((z, i) => {
    const row = strip(i === 0 ? back : z - 10, i === zs.length - 1 ? -back : z + 10);
    for (const x of xs) vent(row, x, z);
    return row;
  });
  if (rows.length === 0) rows.push(strip(back, -back));
  flange.holes.push(strip(back, -back));
  // Keep the front row clear of the fan rail located 15 mm past the work area.
  for (const x of xs) {
    vent(flange, x, back - 15);
    vent(flange, x, -back + 5);
  }
  for (const sign of [-1, 1]) {
    for (const z of zs) vent(flange, sign * (width / 2 + 5), z);
    // The six retaining screws sit on the supports, outside the usable area.
    for (const z of [back - 20, 0, -back + 20]) {
      const x = sign * (width / 2 + 20);
      hardware.screw(tray, [x, 0, z], "y", 1, 3.6);
    }
  }

  const underside = silver.clone();
  underside.side = THREE.BackSide;
  function skins(shapes: THREE.Shape[], material: THREE.Material): void {
    const surface = new THREE.ShapeGeometry(shapes, SEGMENTS / 2).rotateX(-Math.PI / 2);
    part(tray, surface, material, 0, 0, 0);
    part(tray, surface, underside, 0, -THICKNESS, 0);
  }
  skins(rows, face);
  skins([flange], silver);

  // A single indexed lathe is shared by all through-bores. The short 45° lead-ins
  // pick up rim highlights, while the open centre lets the fans show through.
  const bore = new THREE.LatheGeometry([
    new THREE.Vector2(BORE_RADIUS, 0),
    new THREE.Vector2(BORE_RADIUS - 0.5, -0.5),
    new THREE.Vector2(BORE_RADIUS - 0.5, 0.5 - THICKNESS),
    new THREE.Vector2(BORE_RADIUS, -THICKNESS),
  ], SEGMENTS);
  const bores = new THREE.InstancedMesh(bore, steel, holes.length);
  const position = new THREE.Matrix4();
  holes.forEach((p, i) => bores.setMatrixAt(i, position.makeTranslation(p.x, p.y, p.z)));
  tray.add(bores);

  const major: number[] = [];
  const minor: number[] = [];
  for (let x = 0; x <= width; x += 10) {
    const tick = x % 50 === 0 ? 5 : 2;
    (tick === 5 ? major : minor).push(left + x, 0.04, back - tick, left + x, 0.04, -back + tick);
  }
  for (let z = 0; z <= depth; z += 10) {
    const tick = z % 50 === 0 ? 5 : 2;
    (tick === 5 ? major : minor).push(left - tick, 0.04, back + z, -left + tick, 0.04, back + z);
  }
  function etch(points: number[], color: number): void {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
    tray.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color })));
  }
  etch(minor, 0xe2e8f0);
  etch(major, 0xcbd5e1);
  etch([left, 0.1, back, left + 35, 0.1, back], 0xdc2626);
  etch([left, 0.1, back, left, 0.1, back + 35], 0x2563eb);
}

// Swept blades with reduced pitch near the tip. Their leading and trailing edges
// are at different heights, so the profile reads from the side as well as below.
function bladeGeometry(): THREE.BufferGeometry {
  const points = [];
  const triangles = [];
  const radial = 9;
  const across = 5;
  for (let i = 0; i <= radial; i++) {
    const t = i / radial;
    for (let j = 0; j <= across; j++) {
      const u = j / across - 0.5;
      const r = 14 + t * (38 - 12 * u * u);
      const angle = t * t * 0.58 + u * (0.82 - 0.32 * t);
      const lift = (9 + t * 2) * u + (1 - 4 * u * u) * 1.9;
      points.push(r * Math.cos(angle), lift, r * Math.sin(angle));
      if (i && j) {
        const a = i * (across + 1) + j;
        const b = a - across - 1;
        triangles.push(b - 1, b, a, b - 1, a, a - 1);
      }
    }
  }
  const blade = new THREE.BufferGeometry();
  blade.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
  blade.setIndex(triangles);
  blade.computeVertexNormals();
  return blade;
}

function fanFlange(): THREE.BufferGeometry {
  const shape = roundedRect(116, 116, 7);
  drill(shape, 0, 0, 54.5);
  for (const x of [-50, 50]) {
    for (const z of [-50, 50]) drill(shape, x, z, 2.7);
  }
  return new THREE.ExtrudeGeometry(shape, {
    depth: 3, bevelThickness: 0.5, bevelSize: 0.5, bevelSegments: 1, curveSegments: 16,
  }).rotateX(-Math.PI / 2).translate(0, -1.5, 0);
}

export function buildTrayCooling(parent: THREE.Group, wa: WorkArea, hardware: Hardware): THREE.Group[] {
  const w = wa.x_max - wa.x_min;
  const d = wa.y_max - wa.y_min;
  const cx = wa.x_min + w / 2;
  const { black: frame, rubber, steel } = hardware;
  const factor = Math.min(1, (w + 30) / 374, (d + 44) / 118);
  const pitch = (w + 30) / 3;
  const front = wa.y_max + 23 - 58 * factor;
  const railZ = [front - 50 * factor, front + 50 * factor];
  const rail = new RoundedBoxGeometry(2 * pitch + 116 * factor, 8, RAIL_WIDTH, 1, 1);
  for (const z of railZ) part(parent, rail, frame, cx, -10, z);

  const tray = group(parent, "Perforated workbed", cx, 0, wa.y_min + d / 2);
  buildTray(tray, w, d, hardware, railZ.map(z => z - tray.position.z));

  const impeller = new THREE.MeshStandardMaterial({
    color: 0x596b7e, roughness: 0.42, metalness: 0.25, side: THREE.DoubleSide,
  });
  const blade = bladeGeometry();
  const flange = fanFlange();
  // Leave the front intake open. The rear and side baffles guide flow upward.
  const shroud = new THREE.LatheGeometry([
    new THREE.Vector2(54.5, 9), new THREE.Vector2(54.5, -9),
    new THREE.Vector2(56, -9), new THREE.Vector2(56, 9),
  ], 36, TAU / 6, TAU * 2 / 3);

  const rotors: THREE.Group[] = [];
  for (const x of [cx - pitch, cx, cx + pitch]) {
    const cage = group(parent, "Fan housing", x, -56, front);
    cage.scale.set(factor, 1, factor);
    part(cage, shroud, frame, 0, 0, 0);
    for (const y of [-11, 11]) part(cage, flange, frame, 0, y, 0);
    for (const sx of [-50, 50]) {
      for (const sz of [-50, 50]) {
        hardware.round(cage, steel, 4, 29, [sx, 27.5, sz], "y", 12);
        hardware.round(cage, rubber, 5.6, 4, [sx, 15, sz], "y", 16);
        hardware.round(cage, frame, 6, 18, [sx, 0, sz], "y", 16);
        hardware.screw(cage, [sx, -13, sz], "y", -1, 4.2);
      }
    }
    for (const a of [-Math.PI / 4, Math.PI / 4]) {
      part(cage, new THREE.BoxGeometry(122, 3, 5), frame, 0, -11, 0).rotation.y = a;
    }
    part(cage, new THREE.CylinderGeometry(18, 17, 5, 32), frame, 0, -11, 0);
    hardware.round(cage, steel, 13, 1, [0, -14, 0], "y", 32);

    const rotor = group(parent, "Axial impeller", x, -56, front);
    rotor.scale.copy(cage.scale);
    part(rotor, new THREE.CylinderGeometry(16, 17, 17, 32), frame, 0, 0, 0);
    part(rotor, new THREE.CylinderGeometry(11, 12, 1, 32), steel, 0, 9, 0);
    hardware.round(rotor, rubber, 5, 1, [0, 10, 0], "y", 6);
    for (let i = 0; i < 7; i++) {
      part(rotor, blade, impeller, 0, 0, 0).rotation.y = (TAU * i) / 7;
    }
    rotors.push(rotor);
  }
  return rotors;
}

// The adjustable stops stay at the calibrated corners when a phone is dragged.
// Leave the stops off for irregular layouts without a phone in a given corner.
export function buildStops(parent: THREE.Group, hw: Hardware) {
  const stock = new THREE.Shape();
  stock.moveTo(-5, 22);
  stock.lineTo(-5, 6);
  stock.quadraticCurveTo(-5, -5, 6, -5);
  stock.lineTo(22, -5);
  stock.lineTo(23, -4);
  stock.lineTo(23, -1);
  stock.lineTo(8, -1);
  stock.quadraticCurveTo(-1, -1, -1, 8);
  stock.lineTo(-1, 23);
  stock.lineTo(-4, 23);
  stock.closePath();
  const bracket = new THREE.Group();
  const profile = new THREE.ExtrudeGeometry(stock, {
    depth: 8.5, bevelThickness: 0.4, bevelSize: 0.35, bevelSegments: 2, curveSegments: 8,
  });
  part(bracket, profile.rotateX(Math.PI / 2), hw.alloy, 0, 8.9, 0);
  hw.block(bracket, hw.rubber, [14, 6, 1], [15, 4.5, -0.65], 0.3);
  hw.block(bracket, hw.rubber, [1, 6, 14], [-0.65, 4.5, 15], 0.3);
  hw.block(bracket, hw.steel, [10, 2, 12], [-10, 1, 14], 0.7);
  hw.screw(bracket, [-10, 2, 14], "y", 1, 2.4);
  batchAssembly(bracket, new Set());

  const stops: THREE.InstancedMesh[] = [];
  bracket.traverse(obj => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.updateMatrix();
    const geometry = obj.geometry.clone().applyMatrix4(obj.matrix);
    const instances = new THREE.InstancedMesh(geometry, obj.material, 4);
    instances.name = "Tray corner stops";
    instances.castShadow = instances.receiveShadow = true;
    instances.count = 0;
    parent.add(instances);
    stops.push(instances);
  });
  const transform = new THREE.Matrix4();
  return (slots: SlotState[]) => {
    const corners = slots.flatMap(s => s.calibration_points.physical_mm);
    const xs = corners.map(p => p[0]), zs = corners.map(p => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
    let count = 0;
    for (let i = 0; i < 4; i++) {
      const x = i === 0 || i === 3 ? x0 : x1;
      const z = i < 2 ? z0 : z1;
      if (!corners.some(([px, pz]) => Math.abs(x - px) < 0.01 && Math.abs(z - pz) < 0.01)) continue;
      transform.makeRotationY(-i * Math.PI / 2).setPosition(x, 0, z);
      for (const stop of stops) stop.setMatrixAt(count, transform);
      count++;
    }
    for (const stop of stops) {
      stop.count = count;
      stop.instanceMatrix.needsUpdate = true;
      stop.computeBoundingSphere();
    }
  };
}

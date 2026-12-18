import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { group, Hardware, part } from "./Hardware";

type Point = [number, number, number];

// Millimetres in the carriage frame. The tip axis is X = Z = 0.
const seatY = 66;
const springRestLength = 19;
const lowerSeatY = seatY - springRestLength;
export const TIP_REST_HEIGHT = 13.2;

class ReturnSpring extends THREE.Curve<THREE.Vector3> {
  constructor() {
    super();
  }

  getPoint(t: number, point = new THREE.Vector3()): THREE.Vector3 {
    const phase = t * 6.5 * Math.PI * 2;
    return point.set(7.5 * Math.cos(phase), -springRestLength * t, 7.5 * Math.sin(phase));
  }
}

// A milled plate with clipped corners and a light-catching edge break.
function plate(w: number, h: number, thickness: number, cut: number): THREE.ExtrudeGeometry {
  const x = w / 2 - 0.4;
  const y = h / 2 - 0.4;
  const shape = new THREE.Shape();
  shape.moveTo(x - cut, y);
  shape.lineTo(-x + cut, y);
  shape.lineTo(-x, y - cut);
  shape.lineTo(-x, -y + cut);
  shape.lineTo(-x + cut, -y);
  shape.lineTo(x - cut, -y);
  shape.lineTo(x, -y + cut);
  shape.lineTo(x, y - cut);
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, {
    depth: thickness - 0.8, bevelSegments: 1, bevelSize: 0.4, bevelThickness: 0.4,
  }).translate(0, 0, 0.4 - thickness / 2);
}

// Machine-space offsets are [X, Y, height]. The optical axis points along
// local +Z. All glass and retaining rings stay behind the capture origin.
function handCamera(carriage: THREE.Group, offset: Point, hardware: Hardware): void {
  const { alloy, graphite, steel, black } = hardware;
  const camera = group(carriage, "Eye-in-hand optics", offset[0], offset[2], offset[1]);
  const aim = camera.position.clone().negate().normalize();
  camera.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), aim);

  part(camera, plate(22, 22, 11.5, 2), graphite, 0, 0, -14.25);
  part(camera, plate(22.5, 22.5, 1.6, 2), alloy, 0, 0, -9);
  const glass = new THREE.MeshStandardMaterial({ color: 0x244462, roughness: 0.12, metalness: 0.48 });
  function barrel(material: THREE.Material, radius: number, z: number, length: number): void {
    hardware.round(camera, material, radius, length, [0, 0, z], "z", 32);
  }
  barrel(black, 8.7, -7.2, 2);
  barrel(steel, 8, -4.7, 3);
  for (const z of [-5.8, -4.8, -3.8]) barrel(black, 8.15, z, 0.45);
  barrel(black, 7.1, -2.1, 2.2);
  barrel(glass, 5.6, -0.8, 0.4);
  part(camera, new THREE.TorusGeometry(6.4, 0.35, 6, 32), steel, 0, 0, -0.98);

  // Twin pivot arms join the tilted housing to the back of the X plate.
  for (const side of [-1, 1]) {
    const pivot = new THREE.Vector3(side * 13, 0, -14.5)
      .applyQuaternion(camera.quaternion).add(camera.position);
    const anchor = new THREE.Vector3(side * 13, 114, -11);
    const mid = pivot.clone().lerp(anchor, 0.5);
    const bracket = hardware.block(carriage, alloy, [4, 9, anchor.distanceTo(pivot)], [mid.x, mid.y, mid.z]);
    bracket.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), anchor.sub(pivot).normalize());
    hardware.round(camera, alloy, 4.5, 4, [side * 13, 0, -14.5], "x");
    hardware.screw(camera, [side * 15, 0, -14.5], "x", side, 2.6);
  }
}

export function buildToolhead(carriage: THREE.Group, handOffset: Point, hardware = new Hardware()) {
  const { alloy, graphite, steel, black } = hardware;
  const tipMaterial = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75 });

  function shaft(
    parent: THREE.Group, material: THREE.Material, bottom: number, top: number,
    radius: number, topRadius = radius, sides = 32
  ): void {
    const center: Point = [0, (top + bottom) / 2, 0];
    if (topRadius === radius) {
      hardware.round(parent, material, radius, top - bottom, center, "y", sides);
    } else {
      part(parent, new THREE.CylinderGeometry(topRadius, radius, top - bottom, sides), material, ...center);
    }
  }

  function screw(x: number, y: number, z: number): void {
    hardware.screw(carriage, [x, y, z], "z", 1, 2.4);
  }

  // Bearing shoe bears against the rail at Z = -15. The two belt clamps
  // extend one millimetre farther back to engage both runs at Z = -16.
  part(carriage, plate(45, 12, 3, 1.4), steel, 0, 146, -13.5);
  for (const y of [135, 157]) part(carriage, plate(56, 8, 4, 1.2), black, 0, y, -14);
  part(carriage, plate(60, 78, 4, 5), graphite, 0, 135, -10);
  for (const side of [-1, 1]) {
    for (const y of [103, 135, 157, 168]) screw(side * 26, y, -8);
    // The split mounting flanges are through-bolted to the carriage.
    part(carriage, plate(10, 35, 6, 2), alloy, side * 18, 115, -5);
    for (const y of [103, 127]) screw(side * 18, y, -2);
  }
  handCamera(carriage, handOffset, hardware);

  // Coil jacket, end plates and cable gland. The winding is enclosed.
  part(carriage, new RoundedBoxGeometry(29, 50, 23, 2, 1.6), alloy, 0, 107, 3.5);
  for (const y of [79, 135]) {
    part(carriage, plate(30, 6, 23, 1), graphite, 0, y, 3.5);
    for (const x of [-10, 10]) screw(x, y, 15);
  }
  part(carriage, plate(17, 33, 1.4, 2), graphite, 0, 107, 15.7);
  for (const y of [99, 103, 107, 111, 115]) {
    hardware.block(carriage, black, [12, 1.6, 1], [0, y, 16.6], 0.4);
  }
  part(carriage, plate(11, 9, 6, 1.2), black, 15, 167, -5);
  const lead = new THREE.CatmullRomCurve3([
    new THREE.Vector3(11, 137, 6), new THREE.Vector3(12, 151, 6),
    new THREE.Vector3(16, 158, 3), new THREE.Vector3(16, 164, -4),
  ]);
  part(carriage, new THREE.TubeGeometry(lead, 16, 1.45, 8, false), black, 0, 0, 0);
  shaft(carriage, steel, 138, 141, 9, 8.5);
  shaft(carriage, graphite, 70, 76, 10, 11);
  shaft(carriage, steel, seatY, 70, 9, 10);

  // The coil stays bolted to the plate. Only the core, stop and stylus
  // translate. Stretch the spring about its fixed seat to follow the stop.
  const spring = group(carriage, "Z return spring", 0, seatY);
  const wire = new THREE.TubeGeometry(new ReturnSpring(), 144, 0.93, 8, false);
  part(spring, wire, steel, 0, 0, 0);

  const plunger = group(carriage, "Z plunger");
  shaft(plunger, steel, 138, 183, 7.2);
  part(plunger, plate(19, 7, 18, 1.6), alloy, 0, 186.5, 0);
  hardware.screw(plunger, [0, 190, 0]);
  shaft(plunger, graphite, lowerSeatY, 73, 5.4);
  shaft(plunger, steel, 43, lowerSeatY, 8.5, 9);
  shaft(plunger, graphite, 39, 43, 7.5, 7.5, 6);
  shaft(plunger, alloy, 20, 39, 3.4, 5);
  shaft(plunger, steel, 18, 20, 3.6);
  shaft(plunger, tipMaterial, TIP_REST_HEIGHT + 1.8, 18, 1.8, 3.5);
  const nib = new THREE.SphereGeometry(1.8, 24, 10, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
  part(plunger, nib, tipMaterial, 0, TIP_REST_HEIGHT + 1.8, 0);
  return { plunger, tipMaterial, spring, springRestLength };
}

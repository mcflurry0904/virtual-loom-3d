import * as THREE from "three";
import { group, Hardware, part } from "./Hardware";

type Point = [number, number, number];

// Millimetres in the carriage frame. The tip axis is X = Z = 0.
// Retracted clearance over the thickest supported 10.5 mm body on the 4.5 mm seat.
export const TIP_REST_HEIGHT = 18;

class ReturnSpring extends THREE.Curve<THREE.Vector3> {
  constructor(private readonly height: number, private readonly radius: number) {
    super();
  }

  getPoint(t: number, point = new THREE.Vector3()): THREE.Vector3 {
    const phase = t * 6.5 * Math.PI * 2;
    return point.set(this.radius * Math.cos(phase), -this.height * t, this.radius * Math.sin(phase));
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
function handCamera(
  carriage: THREE.Group, offset: Point, hardware: Hardware, targetHeight: number, face: THREE.Vector3
) {
  const { graphite, steel, black } = hardware;
  const camera = group(carriage, "Eye-in-hand optics", offset[0], offset[2], offset[1]);
  const aim = new THREE.Vector3(0, targetHeight, 0).sub(camera.position).normalize();
  camera.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), aim);

  // Board top = the printed underside. Its horizontal seating plane and
  // the inclined optical axis are independent datums in the v2 export.
  const pcb = group(carriage, "Hand camera PCB", face.x, face.y, face.z);
  const board = new THREE.MeshStandardMaterial({ color: 0x315953, roughness: 0.66 });
  const pcbThickness = 1.6;
  part(pcb, plate(40, 40, pcbThickness, 2), board, 0, -pcbThickness / 2, 0).rotation.x = -Math.PI / 2;
  for (const dx of [-17, 17]) {
    for (const dz of [-17, 17]) {
      hardware.screw(pcb, [dx, -pcbThickness, dz], "y", -1, 2.4);
      hardware.screw(pcb, [dx, 4, dz], "y", 1, 2.4);
    }
    for (const dz of [-8, -3, 2, 7]) {
      hardware.block(pcb, graphite, [2.6, 1.2, 3], [dx, -pcbThickness - 0.6, dz], 0.18);
    }
  }
  // Extrude a wedge from the lens barrel's rear face up to the board.
  const base = camera.position.clone().addScaledVector(aim, -8.2);
  const side = new THREE.Vector3(0, aim.z, -aim.y);
  const profile = new THREE.Shape();
  for (const sign of [-1, 1]) {
    const p = base.clone().addScaledVector(side, sign * 10);
    if (sign < 0) profile.moveTo(-p.z, p.y);
    else profile.lineTo(-p.z, p.y);
  }
  profile.lineTo(-face.z - 16, face.y - pcbThickness);
  profile.lineTo(-face.z + 13, face.y - pcbThickness);
  profile.closePath();
  const housing = new THREE.ExtrudeGeometry(profile, { depth: 24, bevelEnabled: false });
  part(carriage, housing, graphite, face.x - 12, 0, 0).rotation.y = Math.PI / 2;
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

  return pcb;
}

function stylusTip(plunger: THREE.Group, hw: Hardware) {
  const material = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75 });
  hw.round(plunger, hw.steel, 3.6, 2, [0, TIP_REST_HEIGHT + 5.8, 0], "y", 32);
  const centre = TIP_REST_HEIGHT + 1.8;
  const taper = new THREE.CylinderGeometry(3.5, 1.8, 3, 32);
  part(plunger, taper, material, 0, centre + 1.5, 0);
  const nib = new THREE.SphereGeometry(1.8, 24, 10, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
  part(plunger, nib, material, 0, centre, 0);
  return material;
}

// All mounting faces are local to the moving XY carriage.
export function buildFittedToolhead(
  carriage: THREE.Group, hw: Hardware, handOffset: Point, targetHeight: number,
  backplate: THREE.Box3, mount: THREE.Box3, cameraFace: THREE.Vector3, guideY: number
) {
  const { alloy, graphite, steel, black } = hw;
  const { y: bottom, z: back } = mount.min;
  const { y: top, z: face } = mount.max;
  const mid = (top + bottom) / 2;
  const depth = -2 * face;
  part(carriage, plate(45, 12, 3, 1.4), steel, 0, guideY, backplate.min.z - 1.5);
  for (const x of [-10, 10]) {
    for (const y of [guideY - 10, guideY + 10]) hw.screw(carriage, [x, y, back], "z");
    hw.screw(carriage, [x, guideY + 34, face], "z");
  }
  // Two belt rows and the vertical tab of the camera bracket on the Z plate.
  for (const sign of [-1, 1]) {
    for (const dy of [-22, 22]) hw.screw(carriage, [sign * 17, guideY + dy, back], "z");
    hw.screw(carriage, [sign * 12, guideY - 31, face], "z");
  }
  const pcb = handCamera(carriage, handOffset, hw, targetHeight, cameraFace);

  hw.block(carriage, alloy, [24, top - bottom - 6, depth], [0, mid, 0], 1.2);
  for (const y of [bottom + 1.5, top - 1.5]) {
    part(carriage, plate(24, 3, depth, 0.8), graphite, 0, y, 0);
  }
  for (const x of [-17, 17]) {
    hw.block(carriage, steel, [10, top - bottom - 6, 3], [x, mid, face + 1.5]);
    for (const y of [mid - 10, mid + 10]) hw.screw(carriage, [x, y, face + 3], "z");
  }
  for (const dy of [-6, -2, 2, 6]) hw.block(carriage, black, [12, 1.5, 1], [0, mid + dy, -face]);

  const lowerSeat = 32;
  const length = bottom - lowerSeat;
  const spring = group(carriage, "Z return spring", 0, bottom);
  part(spring, new THREE.TubeGeometry(new ReturnSpring(length, 5), 144, 0.7, 8), steel, 0, 0, 0);
  const plunger = group(carriage, "Z plunger");
  hw.round(plunger, steel, 3.8, top + 8 - lowerSeat, [0, (top + 8 + lowerSeat) / 2, 0]);
  hw.round(plunger, graphite, 6, 3, [0, top + 9.5, 0]);
  hw.round(plunger, steel, 6.5, 3, [0, lowerSeat - 1.5, 0]);
  const tipTop = TIP_REST_HEIGHT + 6.8;
  hw.round(plunger, graphite, 4, lowerSeat - 3 - tipTop, [0, (lowerSeat - 3 + tipTop) / 2, 0], "y", 6);
  return { pcb, plunger, tipMaterial: stylusTip(plunger, hw), spring, springRestLength: length };
}

import * as THREE from "three";
import { group, Hardware, part } from "./Hardware";

type Point = [number, number, number];

// Millimetres in the carriage frame. The tip axis is X = Z = 0.
// Retracted clearance over the thickest supported 10.5 mm body on the 4.5 mm seat.
export const TIP_REST_HEIGHT = 21.9;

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
  carriage: THREE.Group, offset: Point, hardware: Hardware, target: Point | number, face: THREE.Vector3,
  standoff: number, trayTop: number,
) {
  const { graphite, steel, black } = hardware;
  const camera = group(carriage, "Eye-in-hand optics", offset[0], offset[2], offset[1]);
  const t: Point = typeof target === "number" ? [0, 0, target] : target;
  const aim = new THREE.Vector3(t[0], t[2], t[1]).sub(camera.position).normalize();
  camera.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), aim);

  // The 38 mm UVC module hangs from a 34 mm square M3 mounting pattern.
  const pcb = group(carriage, "Hand camera PCB", face.x, face.y - standoff, face.z);
  const board = new THREE.MeshStandardMaterial({ color: 0x315953, roughness: 0.66 });
  const pcbThickness = 1.6;
  const outline = new THREE.Shape();
  outline.moveTo(-19, -19).lineTo(19, -19).lineTo(19, 19).lineTo(-19, 19).closePath();
  const posts = standoff > 0 ? new THREE.InstancedMesh(
    new THREE.LatheGeometry([[1.6, 0], [2.5, 0], [2.5, standoff], [1.6, standoff], [1.6, 0]]
      .map(([r, y]) => new THREE.Vector2(r, y)), 32),
    new THREE.MeshStandardMaterial({ color: 0xe9e7dc, roughness: 0.76 }), 4,
  ) : undefined;
  if (posts) {
    posts.name = "M3 camera standoffs";
    pcb.add(posts);
  }
  let index = 0;
  const top = trayTop - pcb.position.y;
  for (const dx of [-17, 17]) {
    for (const dz of [-17, 17]) {
      outline.holes.push(new THREE.Path().absarc(dx, -dz, 1.6, 0, 2 * Math.PI, false));
      posts?.setMatrixAt(index++, new THREE.Matrix4().makeTranslation(dx, 0, dz));
      hardware.round(pcb, steel, 1.5, top + pcbThickness, [dx, (top - pcbThickness) / 2, dz]);
      hardware.screw(pcb, [dx, -pcbThickness, dz], "y", -1, 2.4);
      hardware.round(pcb, steel, 5.5 / Math.sqrt(3), 2.5, [dx, top + 1.25, dz], "y", 6);
    }
    for (const dz of [-8, -3, 2, 7]) {
      hardware.block(pcb, graphite, [2.6, 1.2, 3], [dx, -pcbThickness - 0.6, dz], 0.18);
    }
  }
  part(pcb, new THREE.ExtrudeGeometry(outline, { depth: pcbThickness, bevelEnabled: false }),
    board, 0, -pcbThickness, 0).rotation.x = -Math.PI / 2;
  // Extrude a wedge from the lens barrel's rear face up to the board.
  const base = camera.position.clone().addScaledVector(aim, -8.2);
  const side = new THREE.Vector3(0, aim.z, -aim.y);
  const profile = new THREE.Shape();
  for (const sign of [-1, 1]) {
    const p = base.clone().addScaledVector(side, sign * 10);
    if (sign < 0) profile.moveTo(-p.z, p.y);
    else profile.lineTo(-p.z, p.y);
  }
  profile.lineTo(-face.z - 16, pcb.position.y - pcbThickness);
  profile.lineTo(-face.z + 13, pcb.position.y - pcbThickness);
  profile.closePath();
  const housing = new THREE.ExtrudeGeometry(profile, { depth: 24, bevelEnabled: false });
  part(carriage, housing, graphite, face.x - 12, 0, 0).rotation.y = Math.PI / 2;
  const glass = new THREE.MeshStandardMaterial({ color: 0x244462, roughness: 0.12, metalness: 0.48 });
  function barrel(material: THREE.Material, radius: number, z: number, length: number): void {
    hardware.round(camera, material, radius, length, [0, 0, z], "z", 32);
  }
  barrel(black, 8, -7.2, 2);
  barrel(steel, 7.8, -4.7, 3);
  for (const z of [-5.8, -4.8, -3.8]) barrel(black, 8, z, 0.45);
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
  carriage: THREE.Group, hw: Hardware, handOffset: Point, target: Point | number,
  backplate: THREE.Box3, mount: THREE.Box3, cameraFace: THREE.Vector3, guideY: number,
  standoff: number, bracket: THREE.Box3,
) {
  const { alloy, graphite, steel, black } = hw;
  const back = mount.min.z, face = mount.max.z;
  const mid = (mount.max.y + mount.min.y) / 2;
  // The mount has 2 mm of margin above and below the 20 × 16 × 30 actuator.
  const bottom = mid - 15, top = mid + 15;
  for (const x of [-10, 10]) {
    for (const y of [guideY - 10, guideY + 10]) hw.screw(carriage, [x, y, back], "z");
  }
  // Two belt rows and the vertical tab of the camera bracket on the Z plate.
  for (const sign of [-1, 1]) {
    for (const dy of [-22, 22]) hw.screw(carriage, [sign * 17, guideY + dy, back], "z");
    // Two M3×18 through-bolts join the turned-down flange, plate and rear clamp.
    const x = sign * 13, y = guideY - 52, z = bracket.min.z + 4;
    hw.round(carriage, steel, 3.5, 0.5, [x, y, z + 0.25], "z");
    hw.round(carriage, steel, 1.5, 18, [x, y, z + 0.5 - 9], "z");
    hw.round(carriage, steel, 2.9, 3.2, [x, y, z + 2.1], "z");
    hw.round(carriage, hw.socket, 1.45, 0.08, [x, y, z + 3.7], "z", 6);
    hw.round(carriage, steel, 5.5 / Math.sqrt(3), 2.5, [x, y, backplate.min.z - 5.25], "z", 6);
  }
  const pcb = handCamera(carriage, handOffset, hw, target, cameraFace, standoff, bracket.max.y);

  hw.block(carriage, alloy, [20, top - bottom - 6, 16], [0, mid, face + 8], 1.2);
  for (const y of [bottom + 1.5, top - 1.5]) {
    part(carriage, plate(20, 3, 16, 0.8), graphite, 0, y, face + 8);
  }
  for (const sign of [-1, 1]) {
    // Two slotted M3 fixings face the plate's access window.
    hw.screw(carriage, [sign * 6, mid, back], "z", -1);
    for (const y of [mid - 10, mid + 10]) hw.screw(carriage, [sign * 17, y, face], "z");
  }
  for (const dy of [-6, -2, 2, 6]) hw.block(carriage, black, [12, 1.5, 1], [0, mid + dy, -face]);

  const lowerSeat = 32;
  const length = bottom - lowerSeat;
  const spring = group(carriage, "Z return spring", 0, bottom);
  part(spring, new THREE.TubeGeometry(new ReturnSpring(length, 5), 144, 0.7, 8), steel, 0, 0, 0);
  const plunger = group(carriage, "Z plunger");
  hw.round(plunger, steel, 3, top + 8 - lowerSeat, [0, (top + 8 + lowerSeat) / 2, 0]);
  hw.round(plunger, graphite, 6, 3, [0, top + 9.5, 0]);
  hw.round(plunger, steel, 6.5, 3, [0, lowerSeat - 1.5, 0]);
  const tipTop = TIP_REST_HEIGHT + 6.8;
  hw.round(plunger, graphite, 4, lowerSeat - 3 - tipTop, [0, (lowerSeat - 3 + tipTop) / 2, 0], "y", 6);
  return { pcb, plunger, tipMaterial: stylusTip(plunger, hw), spring, springRestLength: length };
}

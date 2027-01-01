import * as THREE from "three";
import type { WorkArea } from "../types/protocol";
import { frameDimensions } from "./Frame";
import { batchAssembly, group, Hardware, part } from "./Hardware";

type Point = [number, number, number];
interface WheelSpec { teeth: number; count: number; bore_mm: number }
export interface Drivetrain {
  motor: string;
  motors: { mount_id: string; socket_axis: "-X" | "+X"; cable_id: string; shaft_mm: Point }[];
  guides: { model: string; count: number; length_mm: number };
  belt: { model: string; planes_y_mm: [number, number]; stock_length_mm: number };
  pulleys: WheelSpec;
  idlers: WheelSpec & { front: number; bridge: number };
}

const PITCH = 2; // 2GT tooth pitch, mm
const TEETH = 20;
const R = TEETH * PITCH / (2 * Math.PI);
const GUIDE_R = 5;
const HALF_BELT = 0.7;
const FLANGE = 6;
const HALF_WHEEL = 8.5 / 2;
const RAIL_HEIGHT = 8;
const SHOE_HEIGHT = 10;

// Washers, sleeves and hubs share the shaft's outer surface, not its volume.
function collar(parent: THREE.Group, mat: THREE.Material, outer: number, a: number, b: number) {
  const profile = [[2.5, a], [outer, a], [outer, b], [2.5, b], [2.5, a]];
  part(parent, new THREE.LatheGeometry(profile.map(([r, h]) => new THREE.Vector2(r, h)), 32), mat, 0, 0, 0);
}

function nut(acrossFlats: number, bore: number, depth: number) {
  const radius = acrossFlats / Math.sqrt(3);
  const shape = new THREE.Shape(Array.from({ length: 6 }, (_, i) =>
    new THREE.Vector2(radius * Math.sin(i * Math.PI / 3), radius * Math.cos(i * Math.PI / 3))));
  shape.holes.push(new THREE.Path().absarc(0, 0, bore / 2, 0, Math.PI * 2, false));
  return new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false }).translate(0, 0, -depth / 2);
}

// Revolve the grooved pulley section around a 5 mm shaft. The belt's inner
// face bears on the drum. Both flanges clear the 6 mm band by 0.2 mm.
function pulley(hw: Hardware, parent: THREE.Group, r: number) {
  const lip = 9;
  const root = r - HALF_BELT - 0.62;
  const section = [
    [2.5, -HALF_WHEEL], [lip, -HALF_WHEEL], [lip, -3.2], [root, -3.2],
    [root, 3.2], [lip, 3.2], [lip, HALF_WHEEL], [2.5, HALF_WHEEL], [2.5, -HALF_WHEEL],
  ];
  const profile = section.map(([x, y]) => new THREE.Vector2(x, y));
  part(parent, new THREE.LatheGeometry(profile, 48), hw.steel, 0, 0, 0);
  const centers = r - HALF_BELT - 0.42;
  for (let i = 0; i < TEETH; ++i) {
    const phase = i * 2 * Math.PI / TEETH;
    hw.round(parent, hw.alloy, 0.42, 6.4, [centers * Math.cos(phase), 0, centers * Math.sin(phase)], "y", 10);
  }
}

// MGN12-style rail with a recessed bearing track and counterbored mounting screws.
function guide(hw: Hardware, parent: THREE.Group, span: number) {
  hw.block(parent, hw.steel, [span, RAIL_HEIGHT, 12], [0, RAIL_HEIGHT / 2, 0]);
  for (const z of [-6, 6]) hw.block(parent, hw.graphite, [span, 1.3, 0.28], [0, 4, z], 0);
  const count = Math.floor((span - 18) / 25);
  for (let i = 0; i <= count; i++) {
    const x = (i - count / 2) * 25;
    hw.round(parent, hw.black, 2.9, 0.04, [x, RAIL_HEIGHT, 0], "y", 16);
    hw.round(parent, hw.steel, 2.3, 0.04, [x, RAIL_HEIGHT + 0.02, 0], "y", 16);
    hw.round(parent, hw.socket, 1.2, 0.04, [x, RAIL_HEIGHT + 0.04, 0], "y", 6);
  }
}

function motor(hw: Hardware, parent: THREE.Group, axis: THREE.Vector3, level: number) {
  const { x, y: face, z } = axis;
  const body = group(parent, "NEMA 17", x, face - 40, z);
  // Chamfered lamination stack between the two die cast end bells.
  const half = 42.3 / 2 - 0.4; // ExtrudeGeometry adds the bevel to both sides.
  const section = new THREE.Shape();
  section.moveTo(-16, -half);
  for (const [u, v] of [[16, -half], [half, -16], [half, 16], [16, half], [-16, half], [-half, 16], [-half, -16]]) {
    section.lineTo(u, v);
  }
  for (const [bottom, height, mat] of [
    [0, 7, hw.graphite], [7, 25, hw.black], [32, 8, hw.alloy],
  ] as const) {
    const slab = new THREE.ExtrudeGeometry(section, {
      depth: height - 0.8, bevelThickness: 0.4, bevelSize: 0.4, bevelSegments: 1,
    });
    part(body, slab, mat, 0, bottom + 0.4, 0).rotation.x = -Math.PI / 2;
  }
  for (const dx of [-15.5, 15.5]) {
    for (const dz of [-15.5, 15.5]) {
      hw.round(parent, hw.steel, 1.5, FLANGE, [x + dx, face + FLANGE / 2, z + dz]);
      hw.round(parent, hw.steel, 2.9, 3.2, [x + dx, face + FLANGE + 1.6, z + dz]);
      hw.round(parent, hw.socket, 1.4, 0.04, [x + dx, face + FLANGE + 3.2, z + dz], "y", 6);
    }
  }
  collar(body, hw.steel, 11, 40, 42);
  hw.round(parent, hw.steel, 2.5, 24, [x, face + 12, z]);
  const rotor = group(parent, "Drive pulley", x, level, z);
  pulley(hw, rotor, R);
  // 16 mm installed height with the belt centre 7 mm above the base.
  collar(rotor, hw.alloy, 6, -7, -HALF_WHEEL);
  collar(rotor, hw.alloy, 6, HALF_WHEEL, 9);
  return rotor;
}

export interface DriveMounts {
  clearance: number;
  spec: Drivetrain;
  motors: { axis: THREE.Vector3; socket?: Point; side: number }[];
  idlers: THREE.Vector3[];
}

// Both front slots carry both belt layers on one through-bolt. Only the
// inner races touch the washer, base spacer, inter-bearing sleeve and shim.
function tensioner(hw: Hardware, frame: THREE.Group, seat: THREE.Vector3, low: number, high: number) {
  const { x, y, z } = seat;
  const axle = group(frame, "M5 tension axle", x, y, z);
  const top = high - y + HALF_WHEEL;
  hw.round(axle, hw.steel, 4.4, 5.2, [0, -2.6, 0]);
  hw.round(axle, hw.socket, 2.3, 0.04, [0, -5.2, 0], "y", 6);
  hw.round(axle, hw.steel, 2.5, 70, [0, 35, 0]);
  // Neutral position of the ±4 mm slot. Opposed M3×25 flat points touch
  // the M5 head. Each captive nut sits in its 12.8–15.45 mm GLB pocket.
  const captive = nut(5.5, 3, 2.5);
  for (const sign of [-1, 1]) {
    const adjuster = group(axle, "M3 tension screw", 0, -2.6, sign * (4.4 + 12.5));
    hw.round(adjuster, hw.steel, 1.5, 25, [0, 0, 0], "z");
    hw.round(adjuster, hw.socket, 0.86, 0.04, [0, 0, sign * 12.5], "z", 6);
    part(axle, captive, hw.graphite, 0, -2.6, sign * (12.8 + 15.45) / 2);
  }
  collar(axle, hw.steel, 6, FLANGE, FLANGE + 1);
  collar(axle, hw.graphite, 3.5, FLANGE + 1, low - y - HALF_WHEEL);
  collar(axle, hw.graphite, 3.5, low - y + HALF_WHEEL, high - y - HALF_WHEEL);
  collar(axle, hw.graphite, 3.5, top, top + 1);
  part(axle, nut(8, 5, 4.2), hw.steel, 0, top + 1 + 2.1, 0).rotation.x = -Math.PI / 2;
  for (const level of [low, high]) pulley(hw, group(frame, "Tension pulley", x, level, z), R);
}

// Angles in the XZ plane, counted in quadrants from +X towards +Z.
// Annular sectors end exactly at the tangency planes of the straight runs.
function wrap(hw: Hardware, parent: THREE.Group, x: number, level: number, z: number,
  start: number, turns = 1, radius = R) {
  const a = start * Math.PI / 2;
  const b = a + turns * Math.PI / 2;
  const band = new THREE.Shape();
  band.absarc(0, 0, radius + HALF_BELT, a, b, false);
  band.absarc(0, 0, radius - HALF_BELT, b, a, true);
  band.closePath();
  const geo = new THREE.ExtrudeGeometry(band, { depth: 6, bevelEnabled: false, curveSegments: 12 });
  part(parent, geo, hw.rubber, x, level + 3, z).rotation.x = Math.PI / 2;
}

function movingTurn(hw: Hardware, beam: THREE.Group, x: number, level: number, z: number,
  quadrant: number) {
  const wheel = group(beam, "Beam pulley", x, level, z);
  pulley(hw, wheel, R);
  collar(wheel, hw.graphite, 3.5, HALF_WHEEL, 5);
  hw.round(wheel, hw.steel, 2.5, 10 + HALF_WHEEL, [0, (10 - HALF_WHEEL) / 2, 0]);
  hw.round(wheel, hw.graphite, 3.8, 1.5, [0, -HALF_WHEEL - 0.75, 0], "y", 6);
  hw.screw(wheel, [0, 10, 0], "y", 1, 3.5);
  wrap(hw, beam, x, level, z, quadrant);
}

// The export specifies two toothed bridge idlers. Model the back-side
// returns as radiused lands on the moving arms, without additional pulleys.
function returnGuide(hw: Hardware, beam: THREE.Group, x: number, level: number, z: number,
  quadrant: number, radius: number) {
  const a = quadrant * Math.PI / 2;
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.absarc(0, 0, radius - HALF_BELT, a, a + Math.PI / 2, false);
  shape.closePath();
  const pad = new THREE.ExtrudeGeometry(shape, { depth: 9, bevelEnabled: false });
  part(beam, pad, hw.graphite, x, level + 5, z).rotation.x = Math.PI / 2;
  wrap(hw, beam, x, level, z, quadrant, 1, radius);
}

// A single plate cantilevered from the moving bearing carries each set of
// turns. Outline points are (outward distance from the Y rail, local Z).
function arm(hw: Hardware, beam: THREE.Group, railX: number, side: number, level: number,
  outline: number[][]) {
  const profile = new THREE.Shape(outline.map(([u, z]) => new THREE.Vector2(side * u, -z)));
  const geo = new THREE.ExtrudeGeometry(profile, { depth: 5, bevelEnabled: false });
  part(beam, geo, hw.alloy, railX, level + 5, 0).rotation.x = -Math.PI / 2;
}

interface Drive {
  side: number;
  spindle: THREE.Group;
  rear: THREE.Mesh;
  front: THREE.Mesh;
  frontOffset: number;
  frontZ: number;
  teeth: THREE.InstancedMesh;
  teethX: number;
}

export function buildCoreXY(root: THREE.Group, yBeam: THREE.Group, carriage: THREE.Group,
  wa: WorkArea, mounts: DriveMounts, backZ: number) {
  const hw = new Hardware();
  const frame = group(root, "Fixed drive");
  const beam = group(yBeam, "Moving drive");
  const clamps = group(carriage, "GT2 clamps");
  const { left, right, back, front, cx } = frameDimensions(wa);
  const { motor: model, pulleys, idlers, belt, guides } = mounts.spec;
  const [low, high] = belt.planes_y_mm;
  if (model !== "17HS4401" || mounts.motors.length !== 2 || mounts.idlers.length !== 2 ||
      pulleys.count !== 2 || idlers.front !== 4 || idlers.bridge !== 2 || idlers.count !== 6 ||
      [pulleys, idlers].some(wheel => wheel.teeth !== TEETH || wheel.bore_mm !== 5) ||
      belt.model !== "2GT-6mm" || guides.model !== "MGN12H" || guides.count !== 3) {
    throw new Error("Unsupported V1 drive assembly");
  }
  const connector = new THREE.MeshStandardMaterial({ color: 0xeeeae1, roughness: 0.72 });
  const drives: Drive[] = [];

  // Crossbar ends butt against the two uprights on the Y bearings.
  const span = right - left - 20;
  const guideY = (low + high) / 2;
  const railZ = backZ - SHOE_HEIGHT - RAIL_HEIGHT;
  const beamZ = railZ - 10;
  const beltZ = backZ - 8;
  const rearOffset = beltZ - R;
  const crossbar = group(beam, "X extrusion and guide");
  hw.beam(crossbar, "x", span, cx, guideY, beamZ);
  const xRail = group(crossbar, "X guide", cx, guideY, railZ);
  xRail.rotation.x = Math.PI / 2;
  guide(hw, xRail, guides.length_mm);
  const slide = group(clamps, "X linear bearing", 0, guideY, backZ - SHOE_HEIGHT / 2);
  hw.block(slide, hw.graphite, [38, 27, SHOE_HEIGHT], [0, 0, 0]);
  for (const sign of [-1, 1]) hw.block(slide, hw.black, [3.7, 27, SHOE_HEIGHT], [sign * 20.85, 0, 0]);

  for (const [i, side] of [-1, 1].entries()) {
    const railX = side < 0 ? left : right;
    const rail = group(frame, "Y guide", railX, 76, (back + front) / 2);
    rail.rotation.y = Math.PI / 2;
    guide(hw, rail, guides.length_mm);
    const shoe = group(beam, "Y linear bearing", railX, 76 + RAIL_HEIGHT, beamZ);
    hw.block(shoe, hw.graphite, [27, SHOE_HEIGHT, 38], [0, SHOE_HEIGHT / 2, 0]);
    for (const sign of [-1, 1]) {
      hw.block(shoe, hw.black, [27, SHOE_HEIGHT, 3.7], [0, SHOE_HEIGHT / 2, 20.85 * sign]);
    }
    const width = Math.min(30, 2 * (mounts.clearance - 1));
    hw.block(shoe, hw.alloy, [width, 8, 45], [0, SHOE_HEIGHT + 4, 0]);
    for (const [a, b] of [[102, low + 5], [low + 10, high + 5]]) {
      hw.block(beam, hw.graphite, [20, b - a, 20], [railX, (a + b) / 2, beamZ], 1);
    }
    for (const dz of [-5, 5]) hw.screw(beam, [railX, high + 10, beamZ + dz], "y", 1, 3.8);

    const { axis, socket, side: facing } = mounts.motors[i];
    if (socket) {
      const [sx, sy, sz] = socket;
      hw.block(frame, connector, [4.5, 8, 16], [sx + facing * 2.25, sy, sz]);
      hw.block(frame, hw.rubber, [4, 5, 7], [sx + facing * 6.5, sy, sz]);
    }
    const own = mounts.idlers[i];
    const opposite = mounts.idlers[1 - i];
    const level = belt.planes_y_mm[i];
    const spindle = motor(hw, frame, axis, level);
    tensioner(hw, frame, own, low, high);

    // Each belt runs from its clamp to the rear motor, round BOTH front
    // idlers, then back to the clamp via the other end of the X beam.
    const horizontal = (parent: THREE.Group, a: number, b: number, z: number) =>
      hw.block(parent, hw.rubber, [Math.abs(b - a), 6, 2 * HALF_BELT], [(a + b) / 2, level, z], 0);
    wrap(hw, frame, axis.x, level, axis.z, 2, 2);
    hw.block(frame, hw.rubber, [2 * HALF_BELT, 6, own.z - axis.z],
      [axis.x + side * R, level, (axis.z + own.z) / 2], 0);
    wrap(hw, frame, own.x, level, own.z, side < 0 ? 1 : 0);
    horizontal(frame, own.x, opposite.x, own.z + R);
    wrap(hw, frame, opposite.x, level, opposite.z, side < 0 ? 0 : 1);

    const rearX = axis.x - side * 2 * R;
    const reach = Math.abs(rearX - railX);
    arm(hw, beam, railX, side, level, [
      [-10, beamZ - 10], [reach + 4, beamZ - 10], [reach + 7, beamZ - 7],
      [reach + 7, rearOffset + 4], [reach + 4, rearOffset + 7], [-10, beamZ + 10],
    ]);
    movingTurn(hw, beam, rearX, level, rearOffset, side < 0 ? 1 : 0);

    const otherRail = side < 0 ? right : left;
    const frontX = opposite.x - side * R;
    let frontOffset = beltZ + R;
    let endX = opposite.x;
    if (side < 0) {
      // The tall right motor flange ends at Z=-9. Step the lower return
      // forward to -7 before crossing the flange at home.
      const bypassZ = beltZ + 17;
      const first = otherRail - 12;
      const second = first + 2 * GUIDE_R;
      const last = frontX - GUIDE_R;
      const a = beltZ + GUIDE_R, b = bypassZ - GUIDE_R;
      frontOffset = bypassZ + GUIDE_R;
      endX = first;
      arm(hw, beam, otherRail, 1, level, [
        [-10, beamZ - 10], [10, beamZ - 10], [10, bypassZ - 1],
        [last - otherRail + 4, bypassZ - 1], [last - otherRail + 6, frontOffset - 4],
        [last - otherRail + 6, frontOffset + 4], [last - otherRail + 4, frontOffset + 6],
        [-6, frontOffset + 6], [-18, b], [-18, a - 5], [-10, beamZ + 8],
      ]);
      returnGuide(hw, beam, first, level, a, 3, GUIDE_R);
      hw.block(beam, hw.rubber, [2 * HALF_BELT, 6, b - a],
        [first + GUIDE_R, level, (a + b) / 2], 0);
      returnGuide(hw, beam, second, level, b, 1, GUIDE_R);
      horizontal(beam, second, last, bypassZ);
      returnGuide(hw, beam, last, level, frontOffset, 3, GUIDE_R);
    } else {
      const out = Math.abs(endX - otherRail);
      arm(hw, beam, otherRail, -1, level, [
        [-10, beamZ - 10], [10, beamZ - 10], [out + 7, frontOffset - 7],
        [out + 7, frontOffset + 4], [out + 4, frontOffset + 7], [-10, beamZ + 10],
      ]);
      returnGuide(hw, beam, endX, level, frontOffset, 2, R);
    }

    // Two clamp jaws capture the horizontal run at the carriage plate.
    horizontal(beam, rearX, endX, beltZ);
    hw.block(clamps, hw.graphite, [42, 10, 6.6], [0, level, backZ - 3.3]);
    hw.block(clamps, hw.steel, [42, 10, 2], [0, level, beltZ - HALF_BELT - 1]);
    for (const dy of [-4, 4]) hw.block(clamps, hw.steel, [42, 2, 2.1], [0, level + dy, beltZ + 0.35], 0);
    const teeth = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.95, 5.6, 0.7), hw.black, Math.floor((Math.abs(endX - rearX) - 4) / 2)
    );
    const matrix = new THREE.Matrix4();
    for (let j = 0; j < teeth.count; j++) {
      teeth.setMatrixAt(j, matrix.makeTranslation(2 * j - teeth.count + 1, level, beltZ + 1.05));
    }
    beam.add(teeth);

    // These are the only two variable lengths. Their sum is independent of
    // both axes, so motion needs no path rebuilding or vertex allocation.
    const run = (x: number, name: string) => {
      const mesh = hw.block(frame, hw.rubber, [2 * HALF_BELT, 6, 1], [x, level, 0], 0);
      mesh.name = name;
      return mesh;
    };
    drives.push({
      side, spindle, teeth, teethX: (rearX + endX) / 2, frontOffset, frontZ: opposite.z,
      rear: run(axis.x - side * R, "Motor tangent"), front: run(frontX, "Return tangent"),
    });
  }

  function strand(mesh: THREE.Mesh, start: number, end: number) {
    mesh.scale.z = Math.max(0.01, Math.abs(end - start));
    mesh.position.z = (start + end) / 2;
  }

  const pivots = new Set([crossbar, ...drives.flatMap(d => [d.spindle, d.rear, d.front])]);
  for (const obj of [frame, beam, clamps, ...pivots]) {
    if (obj instanceof THREE.Group) batchAssembly(obj, pivots);
    else obj.castShadow = obj.receiveShadow = true;
  }
  return {
    update(x: number, y: number) {
      for (const drive of drives) {
        const travel = (x - wa.x_min) - drive.side * (y - wa.y_min);
        drive.spindle.rotation.y = -travel / R;
        drive.teeth.position.x = drive.teethX + (x % PITCH);
        strand(drive.rear, drive.spindle.position.z, y + rearOffset);
        strand(drive.front, y + drive.frontOffset, drive.frontZ);
      }
    },
  };
}

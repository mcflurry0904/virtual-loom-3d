import * as THREE from "three";
import type { WorkArea } from "../types/protocol";
import { frameDimensions } from "./Frame";
import { group, Hardware, part } from "./Hardware";

const R = 8; // belt pitch radius
const FRONT_STRAND = -17; // relative to probe
const REAR_IDLER = FRONT_STRAND - R;
const FRONT_IDLER = FRONT_STRAND + R;

function pulley(hw: Hardware, parent: THREE.Group, x: number, y: number, z: number) {
  hw.round(parent, hw.black, R + 0.7, 6, [x, y, z], "y", 32);
  for (const offset of [-3.8, 3.8]) {
    hw.round(parent, hw.steel, R + 1.4, 1.5, [x, y + offset, z], "y", 32);
  }
}

// MGN12-style rail with a recessed bearing track and counterbored mounting screws.
function guide(hw: Hardware, parent: THREE.Group, span: number) {
  hw.block(parent, hw.steel, [span, 7, 12], [0, 3.5, 0]);
  for (const z of [-6, 6]) hw.block(parent, hw.graphite, [span, 1.3, 0.28], [0, 4, z], 0);
  const count = Math.floor((span - 18) / 25);
  for (let i = 0; i <= count; i++) {
    const x = (i - count / 2) * 25;
    hw.round(parent, hw.black, 2.9, 0.14, [x, 7, 0], "y", 16);
    hw.round(parent, hw.steel, 2.3, 0.15, [x, 7.1, 0], "y", 16);
    hw.round(parent, hw.socket, 1.2, 0.1, [x, 7.2, 0], "y", 6);
  }
}

function motor(hw: Hardware, parent: THREE.Group, x: number, z: number, level: number) {
  const body = group(parent, "NEMA 17", x, 81, z);
  // Chamfered lamination stack between the two die cast end bells.
  const section = new THREE.Shape();
  section.moveTo(-16, -21);
  for (const [u, v] of [[16, -21], [21, -16], [21, 16], [16, 21], [-16, 21], [-21, 16], [-21, -16]]) {
    section.lineTo(u, v);
  }
  for (const [bottom, height, mat] of [
    [0, 7, hw.graphite], [7, 26, hw.black], [33, 8, hw.alloy],
  ] as const) {
    const slab = new THREE.ExtrudeGeometry(section, {
      depth: height - 0.8, bevelThickness: 0.4, bevelSize: 0.4, bevelSegments: 1,
    });
    part(body, slab, mat, 0, bottom + 0.4, 0).rotation.x = -Math.PI / 2;
  }
  for (const dx of [-15.5, 15.5]) {
    for (const dz of [-15.5, 15.5]) hw.screw(body, [dx, 41, dz], "y", 1, 2.2);
  }
  hw.round(body, hw.steel, 11, 2, [0, 42, 0]);
  hw.round(body, hw.graphite, 5.5, 2, [0, 44, 0]);
  hw.round(parent, hw.steel, 3, level - 122, [x, (level + 130) / 2, z]);
  const rotor = group(parent, "Drive pulley", x, level, z);
  pulley(hw, rotor, 0, 0, 0);
  hw.round(rotor, hw.alloy, 6, 5, [0, 6.5, 0]);
  hw.round(rotor, hw.graphite, 2.5, 0.3, [0, 9, 0]);
  hw.round(rotor, hw.socket, 1.1, 0.3, [4, 9, 0], "y", 6);
  return rotor;
}

interface Drive {
  side: number;
  spindle: THREE.Group;
  rear: THREE.Mesh;
  front: THREE.Mesh;
  teeth: THREE.InstancedMesh;
}

export function buildCoreXY(frame: THREE.Group, beam: THREE.Group, wa: WorkArea, hw: Hardware) {
  const { left, right, back, front, cx } = frameDimensions(wa);
  const motorZ = back - 15;
  const returnZ = front - 11;
  const span = right - left - 12;
  const guideStart = back + 10;
  const guideEnd = front - 29;
  const drives: Drive[] = [];

  hw.beam(beam, "x", span - 20, cx, 146, -32);
  const xRail = group(beam, "X guide", cx, 146, -22);
  xRail.rotation.x = Math.PI / 2;
  guide(hw, xRail, span - 24);

  for (const side of [-1, 1]) {
    const railX = side < 0 ? left : right;
    const x = railX - side * 6;
    const outX = x + side * (2 * R);
    const driveLevel = side < 0 ? 157 : 135;
    const returnLevel = side < 0 ? 135 : 157;

    const guideRail = group(frame, "Y guide", railX, 76, (guideStart + guideEnd) / 2);
    guideRail.rotation.y = Math.PI / 2;
    guide(hw, guideRail, guideEnd - guideStart);
    const shoe = group(beam, "Y linear bearing", railX, 83, -32);
    hw.block(shoe, hw.graphite, [28, 13, 40], [0, 6.5, 0]);
    for (const sign of [-1, 1]) {
      hw.block(shoe, hw.black, [26, 12, 4], [0, 6, 22 * sign]);
      hw.block(shoe, hw.steel, [3, 8, 38], [13 * sign, 8, 0]);
    }

    // Y slider cheek plates, bridging the two idler levels.
    hw.block(shoe, hw.alloy, [36, 6, 54], [0, 16, 3], 1.2);
    hw.block(shoe, hw.graphite, [23, 19.5, 36], [0, 28.75, 0], 2);
    for (const level of [124, 166]) {
      hw.block(beam, hw.alloy, [30, 5, 52], [x, level, -25], 1.2);
      const outward = level === 166 ? 1 : -1;
      for (const dz of [-44, REAR_IDLER, FRONT_IDLER]) {
        hw.screw(beam, [x, level + outward * 2.5, dz], "y", outward);
      }
    }
    hw.block(beam, hw.graphite, [5, 37, 12], [x - side * 7.5, 145, -41], 1);
    for (const dz of [-44, REAR_IDLER, FRONT_IDLER]) {
      hw.round(beam, hw.steel, 3.2, 37, [x, 145, dz]);
    }
    pulley(hw, beam, x, driveLevel, REAR_IDLER);
    pulley(hw, beam, x, returnLevel, FRONT_IDLER);
    hw.block(beam, hw.black, [14, 29, 6], [x - side * 17, 145, -45], 1.4);

    // Fixed rear stepper, opposite belt return and adjustable front tensioner.
    hw.block(frame, hw.alloy, [54, 5, 48], [railX, 78.5, motorZ], 1.6);
    const spindle = motor(hw, frame, x, motorZ, driveLevel);
    hw.round(frame, hw.steel, 3, returnLevel - 116, [outX, (returnLevel + 128) / 2, motorZ]);
    pulley(hw, frame, outX, returnLevel, motorZ);
    hw.screw(frame, [outX, returnLevel + 4.6, motorZ], "y");
    hw.block(frame, hw.alloy, [39, 6, 34], [railX + side * 6, 79, returnZ], 1.8);
    hw.round(frame, hw.graphite, 6, returnLevel - 87, [outX, (returnLevel + 77) / 2, returnZ]);
    pulley(hw, frame, outX, returnLevel, returnZ);
    hw.round(frame, hw.steel, 3, 10, [outX, returnLevel, returnZ]);
    hw.screw(frame, [outX, returnLevel + 5, returnZ]);
    for (const dz of [-11, 11]) hw.screw(frame, [railX - side * 6, 82, returnZ + dz]);

    // Each loop leaves one side of the carriage, turns towards the rear motor,
    // crosses behind the mast, returns via the front idler on the other side
    // and terminates at the other carriage clamp. The second loop is mirrored.
    hw.block(beam, hw.rubber, [span, 6, 1.4], [cx, driveLevel, FRONT_STRAND], 0);
    hw.block(frame, hw.rubber, [span + 2 * R, 6, 1.4], [cx - side * R, driveLevel, motorZ - R], 0);
    hw.block(frame, hw.rubber, [1.4, 6, returnZ - motorZ],
      [outX + side * R, returnLevel, (motorZ + returnZ) / 2], 0);

    // Pitched teeth move along the cross beam. Only the two straight side
    // strands change length, so there is no per-tick geometry allocation.
    const teeth = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.95, 5.6, 0.75), hw.black, Math.floor((span - 4) / 2)
    );
    const m = new THREE.Matrix4();
    for (let i = 0; i < teeth.count; i++) {
      teeth.setMatrixAt(i, m.makeTranslation(2 * i - teeth.count + 1, driveLevel, FRONT_STRAND - 1));
    }
    beam.add(teeth);
    const rear = hw.block(frame, hw.rubber, [1.4, 6, 1], [x + side * R, driveLevel, motorZ], 0);
    const forward = hw.block(frame, hw.rubber, [1.4, 6, 1], [x + side * R, returnLevel, returnZ], 0);
    drives.push({ side, spindle, rear, front: forward, teeth });
  }

  function strand(mesh: THREE.Mesh, start: number, end: number) {
    mesh.scale.z = Math.max(0.01, Math.abs(end - start));
    mesh.position.z = (start + end) / 2;
  }

  return {
    pivots: drives.flatMap(d => [d.spindle, d.rear, d.front]),
    update(x: number, y: number) {
      for (const drive of drives) {
        const travel = (x - wa.x_min) - drive.side * (y - wa.y_min);
        drive.spindle.rotation.y = -travel / R;
        drive.teeth.position.x = cx + (x % 2);
        strand(drive.rear, motorZ, y + REAR_IDLER);
        strand(drive.front, y + FRONT_IDLER, returnZ);
      }
    },
  };
}

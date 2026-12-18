import * as THREE from "three";
import type { CameraConfig, WorkArea } from "../types/protocol";
import { group, Hardware, part } from "./Hardware";

export function frameDimensions(wa: WorkArea) {
  return {
    left: wa.x_min - 50, right: wa.x_max + 50,
    back: wa.y_min - 66, front: wa.y_max + 50,
    cx: (wa.x_min + wa.x_max) / 2, cz: (wa.y_min + wa.y_max) / 2,
  };
}

// All camera coordinates are in machine [X, Y, elevation] millimetres.
type MachinePoint = [number, number, number];
export interface CameraMounts {
  position: MachinePoint;
  target: MachinePoint;
  handOffset: MachinePoint;
}

export function cameraMounts(wa: WorkArea, cameras?: Record<string, CameraConfig>): CameraMounts {
  const { cx, cz } = frameDimensions(wa);
  return {
    position: cameras?.sentry?.position_mm ?? [cx, cz, 460],
    target: cameras?.sentry?.look_at_mm ?? [cx, cz, 0],
    handOffset: cameras?.hand?.offset_from_head_mm ?? [0, -35, 110],
  };
}

function gusset(parent: THREE.Object3D, hw: Hardware, leg: number, width: number) {
  const outline = new THREE.Shape();
  outline.moveTo(0, 0);
  outline.lineTo(leg, 0);
  outline.lineTo(leg, 3);
  outline.lineTo(3, leg);
  outline.lineTo(0, leg);
  const plate = new THREE.ExtrudeGeometry(outline, {
    depth: 2, bevelThickness: 0.25, bevelSize: 0.25, bevelSegments: 1,
  });
  for (const sign of [-1, 1]) {
    part(parent, plate, hw.alloy, 0, 0, sign * (width / 2 - 1) - 1);
  }
  hw.block(parent, hw.alloy, [leg, 3, width], [leg / 2, 1.5, 0]);
  hw.block(parent, hw.alloy, [3, leg, width], [1.5, leg / 2, 0]);
  hw.screw(parent, [leg * 0.64, 3, 0]);
  hw.screw(parent, [3, leg * 0.64, 0], "x");
}

export function buildFrame(parent: THREE.Group, wa: WorkArea, hw: Hardware) {
  const { left, right, back, front, cx } = frameDimensions(wa);
  const frame = group(parent, "2020 chassis");
  const center = (back + front) / 2;
  const span = right - left - 20;
  // Open front at tray level for loading phones and exposing the fan intake.
  for (const z of [back, front]) hw.beam(frame, "x", span, cx, -94, z);
  hw.beam(frame, "x", span, cx, 66, back);

  for (const x of [left, right]) {
    const side = x === left ? -1 : 1;
    for (const z of [back, front]) {
      hw.beam(frame, "y", 160, x, -24, z);
      hw.round(frame, hw.steel, 7, 4, [x, -106, z]);
      hw.round(frame, hw.black, 13, 4, [x, -110, z]);
      hw.round(frame, hw.rubber, 12.5, 8, [x, -116, z]);
      const corner = group(frame, "Corner gusset", x - side * 10, -84, z);
      if (side > 0) corner.rotation.y = Math.PI;
      gusset(corner, hw, 24, 16);
      for (const y of [-94, -16, 40]) hw.screw(frame, [x + side * 10, y, z], "x", side);
      if (z === front) {
        for (const y of [-94, 44]) hw.screw(frame, [x, y, z + 10], "z");
      }
    }
    for (const y of [-94, -16]) hw.beam(frame, "z", front - back - 20, x, y, center);
    hw.beam(frame, "z", front - back + 20, x, 66, center);
    // Tray ledges connect the perforated plate to the two mid rails.
    for (const z of [wa.y_min - 20, (wa.y_min + wa.y_max) / 2, wa.y_max + 20]) {
      hw.block(frame, hw.alloy, [32, 5, 20], [x - side * 26, -8.5, z]);
      hw.block(frame, hw.alloy, [4, 15, 20], [x - side * 12, -18.5, z]);
      hw.screw(frame, [x - side * 14, -17, z], "x", -side);
      hw.round(frame, hw.steel, 4.4, 4, [x - side * 30, -13, z], "y", 6);
    }
  }
}

export function buildSentry(
  parent: THREE.Group, wa: WorkArea, hw: Hardware, mounts: CameraMounts
) {
  const { back } = frameDimensions(wa);
  const [x, z, height] = mounts.position;
  const [tx, tz, ty] = mounts.target;
  const rig = group(parent, "Sentry boom");
  const top = height + 53;
  hw.beam(rig, "y", top - 86, x, (top - 10 + 76) / 2, back);
  hw.beam(rig, "z", z - back + 30, x, top, (z + back + 10) / 2);
  const arm = group(rig, "Cantilever gusset", x, top - 10, back + 10);
  arm.rotation.set(Math.PI, -Math.PI / 2, 0, "YXZ");
  gusset(arm, hw, 52, 18);
  for (const sign of [-1, 1]) {
    const foot = group(rig, "Mast bracket", x + sign * 10, 76, back);
    if (sign < 0) foot.rotation.y = Math.PI;
    gusset(foot, hw, 32, 17);
  }
  hw.block(rig, hw.graphite, [38, 4, 44], [x, top - 12, z - 2], 1);
  for (const dz of [-16, 14]) hw.screw(rig, [x, top + 10, z + dz]);
  // Local -Y is the optical axis. No glass or bezel enters the capture frustum.
  const lens = group(rig, "Sentry optics", x, height, z);
  lens.quaternion.setFromUnitVectors(
    new THREE.Vector3(0, -1, 0), new THREE.Vector3(tx - x, ty - height, tz - z).normalize()
  );
  hw.block(lens, hw.alloy, [36, 15, 36], [0, 31.5, 0], 2.4);
  hw.block(lens, hw.black, [35, 2, 35], [0, 24, 0], 0.8);
  for (const dx of [-14, 14]) {
    hw.screw(lens, [dx, 31.5, 18], "z", 1, 1.7);
    for (const dz of [-14, 14]) hw.screw(lens, [dx, 23, dz], "y", -1, 1.5);
  }
  for (const [r, y, h, mat] of [
    [15.8, 21, 4, hw.alloy], [14, 18, 2, hw.black],
    [14.7, 14.5, 5, hw.graphite], [13.7, 11, 2, hw.steel],
    [13.7, 6.5, 7, hw.black], [13.2, 2, 2, hw.graphite], [11, 1, 1, hw.socket],
  ] as const) hw.round(lens, mat, r, h, [0, y, 0], "y", 48);
  for (let i = 0; i < 48; i++) {
    const a = i * Math.PI / 24;
    hw.round(lens, hw.graphite, 0.5, 6.8, [13.8 * Math.sin(a), 6.5, 13.8 * Math.cos(a)], "y", 6);
  }
  const glass = new THREE.MeshStandardMaterial({
    color: 0x164474, metalness: 0.52, roughness: 0.14, transparent: true, opacity: 0.52,
  });
  hw.round(lens, hw.graphite, 8.7, 0.12, [0, 0.45, 0], "y", 48);
  hw.round(lens, hw.black, 7.5, 0.08, [0, 0.37, 0], "y", 48);
  hw.round(lens, hw.socket, 4.1, 0.06, [0, 0.32, 0], "y", 9);
  const element = new THREE.SphereGeometry(8.65, 48, 12, 0, 2 * Math.PI, Math.PI / 2, Math.PI / 2);
  part(lens, element, glass, 0, 0.27, 0).scale.y = 0.03;
  return rig;
}

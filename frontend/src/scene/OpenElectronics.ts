import * as THREE from "three";
import { batchAssembly, group, Hardware, part } from "./Hardware";
import type { Wiring } from "./CableHarnessManager";

// All dimensions below are in the printed shelf's local frame. Its web is
// 4 mm thick and the four mounting ears are 6 mm thick, flush under the rails.
export function buildOpenElectronics(rack: THREE.Group, hw: Hardware, wiring: Wiring) {
  const tray = group(rack, "Open electronics");
  const green = new THREE.MeshStandardMaterial({ color: 0x246652, roughness: 0.67 });
  const greenBlock = new THREE.MeshStandardMaterial({ color: 0x438672, roughness: 0.61 });
  const gold = new THREE.MeshStandardMaterial({ color: 0xc89d55, metalness: 0.62 });
  const white = new THREE.MeshStandardMaterial({ color: 0xe4e5df });
  const { black, socket, alloy, steel, graphite } = hw;
  const seat = 4;
  const upper = 47;
  const pcb = 1.6;
  // Flush inserts go up into the rails. Nothing protrudes below the rack.
  for (const [x, z] of [[110, 40], [110, -40], [60, 85], [-60, 85]]) {
    hw.round(tray, steel, 2.5, 6, [x, 3, z]);
    hw.round(tray, socket, 1.5, 0.1, [x, 0.05, z], "y", 6);
  }
  for (const x of [-75, -45, 39, 75]) for (const z of [-55, 55]) {
    hw.round(tray, gold, 3, upper - seat, [x, (upper + seat) / 2, z], "y", 6);
    hw.screw(tray, [x, upper + pcb, z]);
  }

  const supply = group(tray, "12 V switching supply", 0, seat, -21);
  hw.block(supply, steel, [134, 1, 54], [0, 0.5, 0]);
  hw.block(supply, green, [130, 2, 50], [0, 2, 0]);
  // Perforations run down both sides as well as across the cover.
  const wall = new THREE.Shape();
  wall.moveTo(-67, 0);
  wall.lineTo(67, 0);
  wall.lineTo(67, 29);
  wall.lineTo(-67, 29);
  wall.closePath();
  for (let x = -60; x <= 60; x += 6) for (let y = 5; y <= 24; y += 6) {
    const hole = new THREE.Path();
    hole.absarc(x, y, 2, 0, 2 * Math.PI, false);
    wall.holes.push(hole);
  }
  const sideWall = new THREE.ExtrudeGeometry(wall, { depth: 1, bevelEnabled: false, curveSegments: 4 });
  for (const side of [-1, 1]) {
    part(supply, sideWall, alloy, 0, 1, side * 26.5 - 0.5);
    hw.block(supply, alloy, [1, 29, 52], [side * 66.5, 15.5, 0]);
  }
  hw.block(supply, graphite, [38, 22, 36], [9, 14, 0]);
  for (const x of [-29, -48]) for (const z of [-11, 11]) {
    hw.round(supply, black, 8, 24, [x, 15, z]);
    hw.round(supply, steel, 7, 0.5, [x, 27, z]);
  }
  // A punched cover with real openings and sidewalls, visible from either side.
  const cover = new THREE.Shape();
  cover.moveTo(-67, -27);
  cover.lineTo(67, -27);
  cover.lineTo(67, 27);
  cover.lineTo(-67, 27);
  cover.closePath();
  for (let row = -3; row <= 3; row++) for (let col = -9; col <= 8; col++) {
    const hole = new THREE.Path();
    hole.absarc(col * 7 + (row % 2 ? 5 : 2), row * 6.5, 2.55, 0, Math.PI * 2, false);
    cover.holes.push(hole);
  }
  part(supply, new THREE.ExtrudeGeometry(cover, {
    depth: 1, bevelEnabled: false, curveSegments: 5,
  }), alloy, 0, 30, 0).rotation.x = -Math.PI / 2;
  const buck = group(tray, "5 V potted converter", -29, seat, 31);
  hw.block(buck, black, [77, 25, 40], [0, 12.5, 0], 1.3);
  for (let x = -32; x <= 32; x += 4) {
    hw.block(buck, graphite, [1.7, 5, 38], [x, 27.5, 0], 0.3);
  }
  hw.block(buck, greenBlock, [10, 10, 32], [43.5, 11, 0]);
  for (const z of [-12, -4, 4, 12]) hw.screw(buck, [48.5, 11, z], "x", 1, 2);

  function board(name: string, material: THREE.Material, x: number, z: number, w: number, d: number, chipZ = 0) {
    const base = group(tray, name, x, upper, z);
    hw.block(base, material, [w, pcb, d], [0, pcb / 2, 0], 0.45);
    const y = pcb + 1.4;
    const chip = group(base, "IC", 0, 0, chipZ);
    hw.block(chip, socket, [14, 2.8, 14], [0, y, 0]);
    for (let n = -5; n <= 5; n++) for (const sign of [-1, 1]) {
      hw.block(chip, steel, [0.6, 1, 2], [n * 1.2, pcb + 0.5, sign * 8], 0);
      hw.block(chip, steel, [2, 1, 0.6], [sign * 8, pcb + 0.5, n * 1.2], 0);
    }
    for (let n = -8; n <= 8; n++) {
      hw.block(base, gold, [1.1, 3.2, 1.1], [n * 2.54, pcb + 1.6, d / 2 - 9], 0);
    }
    return base;
  }
  const grbl = board("GRBL", green, -40, 0, 80, 118);
  for (const x of [-17, 17]) {
    hw.block(grbl, black, [20, 4, 23], [x, pcb + 2, 21]);
    for (let i = -3; i <= 3; i++) {
      hw.block(grbl, alloy, [1.3, 8, 18], [x + 2.5 * i, pcb + 8, 21], 0.2);
    }
    hw.block(grbl, greenBlock, [21, 10, 10], [x, pcb + 5, 43]);
    for (const dx of [-7, 0, 7]) hw.screw(grbl, [x + dx, pcb + 10, 43], "y", 1, 2);
  }
  const gateway = board("Edge gateway", graphite, 41, -31, 78, 56);
  for (const z of [-13, 11]) {
    hw.block(gateway, alloy, [16, 12, 15], [-28, pcb + 6, z]);
    hw.block(gateway, socket, [0.2, 8, 12], [-36, pcb + 6, z], 0.2);
  }
  board("loom-spark", green, 41, 29, 78, 60, -3);

  // Header locations come from the actual harness ends, including the two
  // staggered banks of charging leads. Never route a cable through a PCB.
  const end = (points: number[][]) => rack.worldToLocal(new THREE.Vector3().fromArray(points.at(-1)!));
  for (const cable of wiring.charging_cables) {
    const { x, y, z } = end(cable.points_mm);
    const height = y - upper - pcb;
    hw.block(tray, black, [11, height, 7], [x, y - height / 2, z]);
    hw.block(tray, steel, [11.2, 4, 7.2], [x, y - 5, z]);
    hw.round(tray, socket, 2.3, 2, [x, y, z]);
  }
  for (const cable of [...wiring.motor_cables, wiring.sentry_cable]) {
    const { x, y, z } = end(cable.points_mm);
    const h = y + 4 - upper - pcb;
    hw.block(tray, white, [10, h, 14], [x - Math.sign(x) * 5, upper + pcb + h / 2, z]);
  }
  batchAssembly(tray, new Set());
}

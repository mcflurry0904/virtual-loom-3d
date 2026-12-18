import * as THREE from "three";
import type { WorkArea } from "../types/protocol";
import { group, part, type Hardware } from "./Hardware";

function roundedRect(w: number, h: number, r: number, x = 0, y = 0): THREE.Shape {
  const left = x - w / 2, right = x + w / 2, bottom = y - h / 2, top = y + h / 2;
  const profile = new THREE.Shape();
  profile.moveTo(left + r, bottom);
  profile.lineTo(right - r, bottom);
  profile.quadraticCurveTo(right, bottom, right, bottom + r);
  profile.lineTo(right, top - r);
  profile.quadraticCurveTo(right, top, right - r, top);
  profile.lineTo(left + r, top);
  profile.quadraticCurveTo(left, top, left, top - r);
  profile.lineTo(left, bottom + r);
  profile.quadraticCurveTo(left, bottom, left + r, bottom);
  return profile;
}

// Local XY is a drawing of the PCB as seen from the machine's right side.
// Local +Z is out from the mounting rails, and the I/O panel faces local -X.
export function buildController(parent: THREE.Group, wa: WorkArea, hw: Hardware): void {
  const housing = group(parent, "Power controller", wa.x_max + 60, -47, wa.y_max - 130);
  housing.rotation.y = Math.PI / 2;

  const finish = (color: number, metalness = 0.1, roughness = 0.55) =>
    new THREE.MeshStandardMaterial({ color, metalness, roughness });
  const { alloy, steel, black: insulation, socket: black } = hw;
  const board = finish(0x247761);
  const traces = finish(0x56a38a, 0.24);
  const nickel = finish(0xe0e4e7, 0.55, 0.34);
  const gold = finish(0xdab475, 0.58, 0.3);
  const ceramic = finish(0xece9d9);
  const terminal = finish(0x356f82);
  const cover = new THREE.MeshStandardMaterial({
    color: 0xc4ddef, transparent: true, opacity: 0.13, depthWrite: false,
    roughness: 0.17, metalness: 0.2,
  });

  function block(
    material: THREE.Material, x: number, y: number, z: number,
    w: number, h: number, depth: number, group = housing
  ): THREE.Mesh {
    return hw.block(group, material, [w, h, depth], [x, y, z], 0);
  }

  // Sheets start at z=0. The bevel rests inside the stated thickness.
  function sheet(profile: THREE.Shape, thickness: number, bevel = 0): THREE.BufferGeometry {
    const geo = new THREE.ExtrudeGeometry(profile, {
      depth: thickness - 2 * bevel, bevelEnabled: bevel > 0,
      bevelSize: bevel, bevelThickness: bevel, bevelSegments: 1, curveSegments: 4,
    });
    return geo.translate(0, 0, bevel);
  }

  function boss(
    material: THREE.Material, x: number, y: number, z: number,
    radius: number, depth: number, sides = 16, target = housing
  ): void {
    hw.round(target, material, radius, depth, [x, y, z + depth / 2], "z", sides);
  }

  function bolt(x: number, y: number, z: number, r: number, group = housing): void {
    hw.screw(group, [x, y, z], "z", 1, r);
  }

  // Rear flange fastens to the tray rail and lower 2020 rail. The roof slots
  // are open all the way through the sheet above the voltage regulators.
  part(housing, sheet(roundedRect(177, 116, 4), 3, 0.45), alloy, 0, 0, 0);
  for (const x of [-84, 84]) {
    for (const y of [31, -47]) bolt(x, y, 3, 3);
  }
  const roof = roundedRect(153, 43, 1);
  for (let i = 0; i < 12; i++) roof.holes.push(roundedRect(3, 24, 1.5, 5 + 5.6 * i));
  part(housing, sheet(roof, 3, 0.25), alloy, 0, 56, 24.5).rotation.x = -Math.PI / 2;
  part(housing, sheet(roundedRect(153, 43, 1), 3, 0.25), alloy, 0, -56, 24.5).rotation.x = Math.PI / 2;
  part(housing, sheet(roundedRect(43, 117, 3), 3, 0.35), alloy, 77, 0, 24.5).rotation.y = Math.PI / 2;
  const bezel = roundedRect(159, 117, 4);
  bezel.holes.push(roundedRect(146, 104, 4));
  part(housing, sheet(bezel, 3.5, 0.5), alloy, 0, 0, 46);
  part(housing, sheet(roundedRect(149, 107, 4), 1.6), cover, 0, 0, 44.4);
  for (const x of [-75, 75]) {
    for (const y of [-54, 54]) bolt(x, y, 49.5, 2.5);
  }

  // The port bezels have open mouths and recessed contacts. Front panel local
  // coordinates run across the short edge of the enclosure and up.
  const io = group(housing, "I/O", -80, 0, 24.5);
  io.rotation.y = -Math.PI / 2;
  const panel = roundedRect(43, 117, 3);
  for (const x of [-16, 16]) {
    for (const y of [-52, 52]) bolt(x, y, 0, 2.3, io);
  }
  function socket(y: number, w: number, h: number, depth: number, material: THREE.Material): void {
    panel.holes.push(roundedRect(w + 1, h + 1, 1.5, 0, y));
    block(insulation, 0, y, -depth / 2, w, h, depth - 5, io);
    block(black, 0, y, -2.3, w, h, 0.4, io);
    const rim = roundedRect(w + 2, h + 2, 1.6);
    rim.holes.push(roundedRect(w - 2, h - 2, 0.7));
    part(io, sheet(rim, 3.6, 0.2), material, 0, y, -2.1);
  }

  socket(31, 16, 14, 24, nickel);
  block(insulation, 0, 26.5, 0, 6, 3, 2, io);
  for (let i = 0; i < 8; i++) block(gold, i * 1.2 - 4.2, 34.5, -0.5, 0.6, 2, 3, io);
  socket(7, 16, 16, 20, nickel);
  block(nickel, 0, 7, -0.3, 14, 1.2, 3.6, io);
  for (const y of [3, 11]) block(terminal, 0, y, -0.5, 12, 2, 3.2, io);
  boss(steel, 0, -9, 0, 3.5, 1.3, 20, io);
  boss(black, 0, -9, 1.3, 2.3, 0.8, 20, io);
  socket(-32, 28, 22, 24, black);
  for (const x of [-7, 0, 7]) block(nickel, x, x === 0 ? -28 : -35, -0.6, 2, 4, 3, io);
  part(io, sheet(panel, 3, 0.35), alloy, 0, 0, -3);

  // FR-4, brass standoffs, edge connectors and two independent header banks.
  const face = 26.6;
  // Leave a relief in the lower left for the full-depth mains inlet.
  const pcb = new THREE.Shape();
  pcb.moveTo(-68, -15);
  pcb.lineTo(-68, 42);
  pcb.quadraticCurveTo(-68, 45, -65, 45);
  pcb.lineTo(67, 45);
  pcb.quadraticCurveTo(70, 45, 70, 42);
  pcb.lineTo(70, -42);
  pcb.quadraticCurveTo(70, -45, 67, -45);
  pcb.lineTo(-52, -45);
  pcb.quadraticCurveTo(-55, -45, -55, -42);
  pcb.lineTo(-55, -21);
  pcb.quadraticCurveTo(-55, -18, -58, -18);
  pcb.lineTo(-65, -18);
  pcb.quadraticCurveTo(-68, -18, -68, -15);
  part(housing, sheet(pcb, 1.6), board, 0, 0, face - 1.6);
  for (const x of [-49, 64]) {
    for (const y of [-39, 39]) {
      boss(gold, x, y, 3, 3.5, face - 4.6, 6);
      bolt(x, y, face, 2.8);
    }
  }
  for (const cx of [-24, 20]) {
    block(black, cx, 37, face + 1.5, 40.64, 5.08, 3);
    for (let i = 0; i < 16; i++) {
      for (const dy of [-1.27, 1.27]) {
        block(gold, cx + (i - 7.5) * 2.54, 37 + dy, face + 5, 0.8, 0.8, 4);
      }
    }
  }
  for (const y of [-14, 5, 24]) {
    const shroud = roundedRect(11, 14, 0.8);
    shroud.holes.push(roundedRect(8, 11, 0.5));
    part(housing, sheet(shroud, 9), ceramic, 56, y, face);
    block(insulation, 56, y, face + 1, 8, 11, 2);
    for (let i = 0; i < 4; i++) block(gold, 56, y + (i - 1.5) * 2.54, face + 5, 1, 1, 6);
  }

  // Parallel copper runs and the gull-wing leads of the controller IC.
  for (let i = 0; i < 10; i++) {
    const dx = i * 1.6 - 7.2;
    block(traces, -20 + dx, 21, face + 0.04, 0.52, 25, 0.08);
    block(traces, -20 + dx, -18, face + 0.04, 0.52, 22, 0.08);
    for (const sign of [-1, 1]) {
      block(nickel, -20 + dx, 3 + sign * 10, face + 0.52, 0.8, 3, 0.8);
      block(nickel, -20 + sign * 10, 3 + dx, face + 0.52, 3, 0.8, 0.8);
    }
  }
  part(housing, sheet(roundedRect(18, 18, 1), 2.8, 0.35), black, -20, 3, face + 0.3);
  boss(steel, -26, 9, face + 3.1, 0.9, 0.15);
  for (const y of [-6, 6, 18]) {
    boss(insulation, -45, y, face, 4.8, 10);
    boss(nickel, -45, y, face + 10, 4.25, 0.6);
    block(steel, -45, y, face + 10.65, 0.5, 6, 0.1);
  }
  for (let i = 0; i < 8; i++) {
    const y = -8 + 3.5 * i;
    block(nickel, -36, y, face + 0.25, 4.2, 1.6, 0.5);
    block(i % 2 ? ceramic : insulation, -36, y, face + 0.78, 2.5, 1.6, 0.9);
  }
  for (const [x, headerIndex] of [[6, 2], [30, 10]]) {
    block(black, x, 12, face + 2, 19, 22, 4);
    block(steel, x, 12, face + 5, 18, 21, 2);
    for (let i = -3; i <= 3; i++) block(alloy, x + i * 2.6, 12, face + 10, 1.25, 21, 8);
    for (let i = -2; i <= 2; i++) {
      // Fan out the signal traces between the regulator and the pin header.
      const pin = 20 + (headerIndex + i - 7.5) * 2.54 + 4;
      block(traces, pin, 25, face + 0.04, 0.5, 5, 0.08);
      block(traces, pin - 2, 29.5, face + 0.04, 0.5, 6, 0.08).rotation.z = Math.PI / 4;
      block(traces, pin - 4, 33.5, face + 0.04, 0.5, 4.5, 0.08);
      block(black, x + i * 4, -12, face + 1.5, 3.2, 8, 3);
      for (const y of [-17, -7]) block(nickel, x + i * 4, y, face + 0.7, 2.2, 2, 1.4);
    }
  }

  // Eight two-pole output terminals, each with slotted screws and wire entries.
  for (let i = 0; i < 8; i++) {
    const cx = (i - 3.5) * 10.16;
    block(terminal, cx, -34, face + 5.5, 9.9, 13, 11);
    for (const x of [cx - 2.54, cx + 2.54]) {
      boss(black, x, -32, face + 11, 2.1, 0.2, 12);
      boss(nickel, x, -32, face + 11.2, 1.7, 0.3, 12);
      block(black, x, -32, face + 11.55, 2.5, 0.45, 0.1).rotation.z = Math.PI / 4;
      block(black, x, -38, face + 11.1, 3.4, 2.5, 0.2);
    }
  }

  block(ceramic, -47, -19, face + 4, 11, 8, 8);
  for (const side of [-1, 1]) {
    const path = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-59, -31, 24 + side * 2),
      new THREE.Vector3(-53, -30, 35 + side * 2),
      new THREE.Vector3(-48 + side * 2, -25, 38),
      new THREE.Vector3(-47 + side * 2, -19, 37),
      new THREE.Vector3(-47 + side * 2, -19, face + 8),
    ]);
    part(housing, new THREE.TubeGeometry(path, 20, 1.25, 8), side < 0 ? black : terminal, 0, 0, 0);
  }
}

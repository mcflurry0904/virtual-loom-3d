import * as THREE from "three";
import { group, Hardware, part } from "./Hardware";
import type { Wiring } from "./CableHarnessManager";

// V1 COTS envelopes, in rack-local mm. The third dimension in cots.yaml is
// installed height, including the board's insulating feet and components.
const postHeight = 39;
const perfThickness = 1.5;
const pcb = 1.6;
const foot = 3;

function powerSupply(tray: THREE.Group, hw: Hardware, seat: number) {
  const supply = group(tray, "Mean Well 12 V", -18.5, seat, 0);
  // 129 × 97 × 30 folded enclosure. The open terminal end faces the switch.
  hw.block(supply, hw.steel, [129, 1, 97], [0, 0.5, 0]);
  hw.block(supply, hw.graphite, [125, 1.6, 93], [0, 1.8, 0]);
  hw.block(supply, hw.alloy, [1, 28, 95], [-64, 15, 0]);
  const punched = (height: number) => {
    const face = new THREE.Shape();
    face.moveTo(-64.5, 0);
    face.lineTo(64.5, 0);
    face.lineTo(64.5, height);
    face.lineTo(-64.5, height);
    face.closePath();
    for (let y = 5; y <= height - 4; y += 6) {
      for (let x = -59; x <= 58; x += 7) {
        face.holes.push(new THREE.Path().absarc(x, y, 2.4, 0, 2 * Math.PI, false));
      }
    }
    return new THREE.ExtrudeGeometry(face, { depth: 1, bevelEnabled: false, curveSegments: 4 });
  };
  const side = punched(28);
  for (const z of [-48.5, 47.5]) part(supply, side, hw.alloy, 0, 1, z);
  part(supply, punched(97), hw.alloy, 0, 29, 48.5).rotation.x = -Math.PI / 2;
  hw.block(supply, hw.black, [38, 22, 36], [8, 13.6, 0]);
  for (const x of [-28, -48]) for (const z of [-16, 16]) {
    hw.round(supply, hw.black, 8, 24, [x, 14.6, z]);
    hw.round(supply, hw.steel, 7.5, 0.5, [x, 26.85, z]);
  }
  hw.block(supply, hw.black, [14, 16, 78], [55, 10.6, 0]);
  for (let i = -3; i <= 3; ++i) hw.screw(supply, [62, 11, i * 11], "x", 1, 3);
}

function mainSwitch(tray: THREE.Group, hw: Hardware, seat: number) {
  const base = group(tray, "Rocker switch", 75, seat, 0);
  hw.block(base, hw.black, [11, 23, 26], [-2.5, 11.5, 0]);
  hw.block(base, hw.socket, [1.5, 25, 28], [3.75, 12.5, 0]);
  // The rocker and its printed markings stay within the 16 × 28 × 25 envelope.
  const rocker = new THREE.Shape();
  rocker.moveTo(4.5, 3);
  rocker.lineTo(8, 3);
  rocker.lineTo(6, 22);
  rocker.lineTo(4.5, 22);
  rocker.closePath();
  part(base, new THREE.ExtrudeGeometry(rocker, { depth: 21, bevelEnabled: false }),
    new THREE.MeshStandardMaterial({ color: 0xac3532, roughness: 0.58 }), 0, 0, -10.5);
  const marks = group(base, "I/O", 7, 12.5, 0);
  marks.rotation.z = Math.atan2(2, 19);
  hw.block(marks, hw.alloy, [0.08, 3.7, 0.7], [0.04, 4.5, 0], 0);
  part(marks, new THREE.RingGeometry(1.6, 2.2, 24), hw.alloy, 0.04, -4.5, 0).rotation.y = Math.PI / 2;
}

// Tile one copper annulus with an open centre instead of tessellating more
// than 3,000 bores. Only the two broad faces are drilled.
function perfboard(tray: THREE.Group, hw: Hardware, bottom: number) {
  const pixels = new Uint8Array(32 * 32 * 4);
  for (let i = 0; i < 1024; i++) {
    const r = Math.hypot(i % 32 - 15.5, (i >> 5) - 15.5);
    pixels.set(r < 6 ? [0, 0, 0, 0] : r < 11 ? [192, 155, 92, 255] : [65, 111, 88, 255], i * 4);
  }
  const map = new THREE.DataTexture(pixels, 32, 32);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(70, 47);
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  const material = new THREE.MeshStandardMaterial({ map, alphaTest: 0.5, roughness: 0.76 });
  const board = hw.block(tray, material, [178, perfThickness, 120], [0, bottom + perfThickness / 2, 0], 0);
  board.name = "Perfboard";
  const { normal, uv } = board.geometry.attributes;
  for (let i = 0; i < normal.count; ++i) if (!normal.getY(i)) uv.setXY(i, 0, 0);
}

export function buildOpenElectronics(rack: THREE.Group, hw: Hardware, wiring?: Wiring) {
  const tray = group(rack, "Open electronics");
  const green = new THREE.MeshStandardMaterial({ color: 0x246652, roughness: 0.67 });
  const terminal = new THREE.MeshStandardMaterial({ color: 0x438672, roughness: 0.61 });
  const copper = new THREE.MeshStandardMaterial({ color: 0xc89d55, metalness: 0.62 });
  const nylon = new THREE.MeshStandardMaterial({ color: 0xe4e5df, roughness: 0.72 });
  const { black, socket, alloy, steel, graphite } = hw;
  const seat = 6; // Both the shelf and its ears are 6 mm thick in the V1 GLB.
  const upper = seat + postHeight + perfThickness;
  const componentY = foot + pcb;
  for (const [x, z] of [[119, 40], [119, -40], [60, 85], [-60, 85]]) {
    hw.round(tray, steel, 2.5, seat, [x, seat / 2, z]);
  }
  powerSupply(tray, hw, seat);
  mainSwitch(tray, hw, seat);
  for (const x of [-83, 83]) for (const z of [-54, 54]) {
    hw.round(tray, steel, 1.5, seat, [x, seat / 2, z]);
    hw.round(tray, nylon, 3, postHeight, [x, seat + postHeight / 2, z], "y", 6).name = "M3 rack standoff";
    hw.screw(tray, [x, upper, z]);
  }
  perfboard(tray, hw, seat + postHeight);

  function board(name: string, x: number, z: number, w: number, d: number, material = green) {
    const base = group(tray, name, x, upper, z);
    for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
      hw.round(base, nylon, 2.5, foot, [dx * (w / 2 - 3), foot / 2, dz * (d / 2 - 3)]);
    }
    hw.block(base, material, [w, pcb, d], [0, foot + pcb / 2, 0], 0.4);
    return base;
  }

  function heatSink(base: THREE.Group, x: number, h: number) {
    hw.block(base, black, [18, 4, 24], [x, componentY + 2, 0]);
    const fins = h - componentY - 4;
    for (let i = -3; i <= 3; i++) {
      hw.block(base, alloy, [1.4, fins, 23], [x + i * 2.6, h - fins / 2, 0], 0.2);
    }
  }

  function terminals(base: THREE.Group, x: number, z: number) {
    hw.block(base, terminal, [21, 10, 10], [x, componentY + 5, z]);
    for (const dx of [-7, 0, 7]) hw.screw(base, [x + dx, componentY + 10, z], "y", 1, 2);
  }

  const grbl = board("GRBL", -41, -26, 70, 55);
  for (const x of [-15, 15]) {
    heatSink(grbl, x, 33);
    terminals(grbl, x, 20);
  }
  for (let n = -10; n <= 10; n++) {
    hw.block(grbl, copper, [1, 6, 1], [n * 2.54, componentY + 3, -21], 0);
  }

  const buck = board("Buck converter", -41, 28, 70, 38);
  heatSink(buck, -20, 22);
  for (const z of [-10, 10]) terminals(buck, 22, z);
  part(buck, new THREE.TorusGeometry(6.5, 3, 12, 28), copper, 0, componentY + 3, 0).rotation.x = Math.PI / 2;

  const gateway = board("Edge gateway", 38, -28, 66, 54, graphite);
  heatSink(gateway, -11, 24);
  for (const z of [-11, 11]) {
    hw.block(gateway, alloy, [19, 14, 16], [23, componentY + 7, z]);
    hw.block(gateway, socket, [0.5, 10, 12], [32.75, componentY + 7, z], 0.2);
  }
  const spark = board("loom-spark", 38, 26, 70, 46);
  hw.block(spark, socket, [14, 2.8, 12], [0, componentY + 1.4, 0]);
  for (const x of [-24, 24]) {
    hw.round(spark, black, 4.5, 14, [x, componentY + 7, 0]);
    hw.round(spark, steel, 4, 0.4, [x, 18.8, 0]);
  }

  // The exported leads terminate in frame coordinates. Invert the rack
  // placement alone, so an offset frame never shifts the sockets twice.
  if (wiring) {
    rack.updateMatrix();
    const toRack = rack.matrix.clone().invert();
    const end = (points: number[][]) => new THREE.Vector3().fromArray(points.at(-1)!).applyMatrix4(toRack);
    for (const cable of wiring.charging_cables) {
      const { x, y, z } = end(cable.points_mm);
      const bottom = upper + componentY;
      const header = group(tray, cable.id + " socket", x, y, z);
      hw.block(header, black, [11, y - bottom - 5, 7], [0, -(y - bottom + 5) / 2, 0]);
      hw.block(header, steel, [11.2, 4, 7.2], [0, -3, 0]);
      hw.round(header, socket, 2.3, 1, [0, -0.5, 0]);
    }
    for (const cable of [...wiring.motor_cables, wiring.sentry_cable]) {
      const { x, y, z } = end(cable.points_mm);
      const height = y + 4 - upper;
      const header = group(tray, cable.id + " socket", x, y, z);
      hw.block(header, nylon, [10, height, 9], [-Math.sign(x) * 5, 4 - height / 2, 0]);
    }
  }
  return tray;
}

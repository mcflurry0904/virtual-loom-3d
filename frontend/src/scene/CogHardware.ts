import * as THREE from "three";
import { buildSentry, frameDimensions, type CameraMounts } from "./Frame";
import type { CarriageFittings, FrameFittings, GantryBuilder } from "./GantryBuilder";
import { batchAssembly, group, Hardware } from "./Hardware";
import { buildFittedToolhead } from "./Toolhead";
import { buildOpenElectronics } from "./OpenElectronics";
import type { Wiring } from "./CableHarnessManager";
import type { Drivetrain } from "./CoreXY";

// The flange extends below the tray and the optical axis passes through a
// window. Accumulate projected triangle area by elevation to find its seat.
function trayUnderside(bracket: THREE.Group) {
  const planes = new Map<number, { area: number; bounds: THREE.Box3 }>();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  bracket.traverse(mesh => {
    if (!(mesh instanceof THREE.Mesh)) return;
    const { index, attributes: { position } } = mesh.geometry;
    const vertex = (v: THREE.Vector3, i: number) =>
      v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
    for (let i = 0; i < (index?.count ?? position.count); i += 3) {
      vertex(a, i);
      vertex(b, i + 1);
      vertex(c, i + 2);
      if (Math.abs(a.y - b.y) > 1e-5 || Math.abs(a.y - c.y) > 1e-5) continue;
      const area = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (area <= 0) continue;
      const key = Math.round(a.y * 1e4);
      const plane = planes.get(key) ?? { area: 0, bounds: new THREE.Box3() };
      plane.area += area;
      plane.bounds.expandByPoint(a).expandByPoint(b).expandByPoint(c);
      planes.set(key, plane);
    }
  });
  return [...planes.values()].sort((a, b) => b.area - a.area)[0]?.bounds;
}

// All boxes are measured before parenting to the moving machine. Their
// coordinates include the manifest anchor and instance transforms exactly once.
export function fitCogHardware(
  gantry: GantryBuilder, parts: Map<string, THREE.Group[]>,
  frame: THREE.Group, boom: THREE.Group, carriage: THREE.Group,
  optics: { sentry: THREE.Vector3; hand: THREE.Vector3; face: THREE.Vector3; standoff: number; guideY: number },
  drivetrain?: Drivetrain, wiring?: Wiring,
) {
  const hw = new Hardware();
  const bounds = (id: string) => {
    const obj = parts.get(id)?.[0];
    return obj && new THREE.Box3().setFromObject(obj);
  };
  const machinePoint = ({ x, y, z }: THREE.Vector3): CameraMounts["position"] => [x, z, y];
  const frameFit: FrameFittings = {};
  const mount = bounds("sentry_cam_mount");
  if (mount) {
    frameFit.sentryPosition = machinePoint(optics.sentry);
    const rig = buildSentry(boom, gantry.wa, hw, {
      ...gantry.mounts, position: frameFit.sentryPosition,
    }, mount);
    // Slot centre lines measured in the local faces of the exported gussets.
    for (const gusset of parts.get("mast_base_gusset") ?? []) {
      const { x, y, z } = gusset.getWorldPosition(new THREE.Vector3());
      for (const dx of [-72, -35, 35, 72]) hw.screw(rig, [x + dx, y, z - 16], "z", -1, 4);
      for (const dy of [32, 86]) hw.screw(rig, [x, y + dy, z - 16], "z", -1, 4);
    }
    for (const brace of parts.get("boom_corner_brace") ?? []) {
      const box = new THREE.Box3().setFromObject(brace);
      const { x, y, z } = brace.getWorldPosition(new THREE.Vector3());
      const side = x < optics.sentry.x ? -1 : 1;
      const face = side < 0 ? box.min.x : box.max.x;
      for (const offset of [26, 64]) {
        hw.screw(rig, [face, y - offset, z], "x", side, 4);
        hw.screw(rig, [face, y, z + offset], "x", side, 4);
      }
    }
    batchAssembly(rig, new Set());
  }

  const supports = group(frame, "Deck and corner supports");
  const { left, right, cx, cz } = frameDimensions(gantry.wa);
  const clearance: number[] = [];
  for (const id of ["nema17_corner_mount", "idler_corner_mount"]) {
    for (const obj of parts.get(id) ?? []) {
      const { x, z } = obj.getWorldPosition(new THREE.Vector3());
      const side = x < cx ? -1 : 1;
      const railX = side < 0 ? left : right;
      const gap = (x - railX) * side;
      if (gap <= 10) continue;
      clearance.push(gap);
      // Bridge the gap between the outer wall of the 2020 rail and the
      // bracket's two slotted fasteners along the upper rail centreline.
      for (const dz of [-20, 20]) {
        hw.round(supports, hw.steel, 6, gap - 10,
          [x - side * (gap - 10) / 2, 66, z + dz], "x");
        hw.screw(supports, [x + side * 6, 66, z + dz], "x", side, 4);
      }
    }
  }
  if (drivetrain && clearance.length === 4) {
    const motors = drivetrain.motors.map(spec => {
      const mount = frame.getObjectByName(spec.mount_id);
      const axis = new THREE.Vector3(...spec.shaft_mm);
      if (!mount || mount.localToWorld(new THREE.Vector3(37, 0, 0)).distanceTo(axis) > 0.001) {
        throw new Error("Shaft outside mount " + spec.mount_id);
      }
      const lead = wiring?.motor_cables.find(c => c.id === spec.cable_id);
      if (lead && lead.socket_axis !== spec.socket_axis) throw new Error("Motor socket faces inward");
      return { axis, socket: lead?.points_mm[0], side: spec.socket_axis === "-X" ? -1 : 1 };
    }).sort((a, b) => a.axis.x - b.axis.x);
    const idlers = (parts.get("idler_corner_mount") ?? [])
      .map(obj => obj.localToWorld(new THREE.Vector3(37, 0, 0))).sort((a, b) => a.x - b.x);
    frameFit.drive = { clearance: Math.min(...clearance), motors, idlers, spec: drivetrain };
  }
  const deck = bounds("deck_plate");
  if (deck) {
    // Seat the 420 mm extrusion at the ledge height. Spacers keep the
    // underside of the slot nuts clear, including with the jaws fully open.
    const seat = -6;
    hw.beam(supports, "x", 420, cx, seat - 10, cz);
    const height = deck.min.y - seat;
    for (const x of [cx - 180, cx, cx + 180]) {
      hw.round(supports, hw.steel, 5, height, [x, seat + height / 2, cz]);
    }
    if (height > 0) {
      for (const x of [left + 30, right - 30]) {
        for (const z of [gantry.wa.y_min - 20, cz, gantry.wa.y_max + 20]) {
          hw.round(supports, hw.steel, 5, height, [x, deck.min.y - height / 2, z]);
        }
      }
    }
  }

  batchAssembly(supports, new Set());
  const racks = parts.get("open_electronics_mount");
  const rack = wiring ? racks?.find(p => p.name === wiring.umbilical_flat.rack_instance) : racks?.[0];
  if (wiring && !rack) throw new Error("Missing electronics mount");
  if (rack) batchAssembly(buildOpenElectronics(rack, hw, wiring), new Set());
  if (wiring) {
    const clip = parts.get("y_rail_harness_clip")?.find(p => p.name === wiring.umbilical_flat.clip_instance);
    if (clip) {
      // The bridge projects 3 mm inboard. Two Ø12 spacers seat the clip.
      const gap = right - 10 - clip.position.x;
      const spacers = gap - 3;
      hw.block(clip, hw.alloy, [3, 16, 34], [gap - 1.5, 0, 0]);
      for (const dz of [-10, 10]) {
        hw.round(clip, hw.steel, 6, spacers, [spacers / 2, 0, dz], "x");
        hw.screw(clip, [-4, 0, dz], "x", -1, 2.6);
      }
      batchAssembly(clip, new Set());
    }
  }

  let carriageFit: CarriageFittings | undefined;
  const plate = bounds("z_carriage_plate");
  const solenoid = bounds("solenoid_mount");
  const bracket = parts.get("hand_cam_bracket")?.[0];
  if (plate && solenoid && bracket) {
    const standard = group(carriage, "Fitted actuator");
    const handOffset = machinePoint(optics.hand);
    const tray = trayUnderside(bracket);
    if (!tray || tray.distanceToPoint(optics.face) > 0.001) {
      throw new Error("Hand camera face does not coincide with the bracket");
    }
    if (!Number.isFinite(optics.standoff) || optics.standoff < 0 ||
        optics.face.y - optics.standoff <= optics.hand.y ||
        Math.hypot(optics.face.x - optics.hand.x, optics.face.z - optics.hand.z) > 0.001) {
      throw new Error("Inconsistent hand camera standoff or optical axis");
    }
    const tool = buildFittedToolhead(standard, hw, handOffset, gantry.mounts.handTarget,
      plate, solenoid, optics.face, optics.guideY, optics.standoff, new THREE.Box3().setFromObject(bracket));
    const pivots = new Set([tool.plunger, tool.spring, tool.pcb]);
    for (const obj of [standard, ...pivots]) batchAssembly(obj, pivots);
    carriageFit = { tool, handOffset, handTargetHeight: gantry.mounts.handTargetHeight, backZ: plate.min.z };
  }
  gantry.install(frameFit, carriageFit);
}

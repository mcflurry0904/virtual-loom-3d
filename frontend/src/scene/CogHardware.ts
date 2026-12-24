import * as THREE from "three";
import { buildSentry, frameDimensions, type CameraMounts } from "./Frame";
import type { CarriageFittings, FrameFittings, GantryBuilder } from "./GantryBuilder";
import { batchAssembly, group, Hardware } from "./Hardware";
import { buildFittedToolhead } from "./Toolhead";
import { buildOpenElectronics } from "./OpenElectronics";
import type { Wiring } from "./CableHarnessManager";
import type { Drivetrain } from "./CoreXY";

// All boxes are measured before parenting to the moving machine. Their
// coordinates include the manifest anchor and instance transforms exactly once.
export function fitCogHardware(
  gantry: GantryBuilder, parts: Map<string, THREE.Group[]>,
  frame: THREE.Group, boom: THREE.Group, carriage: THREE.Group,
  optics: { sentry: THREE.Vector3; hand: THREE.Vector3; face: THREE.Vector3; guideY: number },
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
  if (wiring) {
    const rack = frame.getObjectByName(wiring.umbilical_flat.rack_instance);
    if (!(rack instanceof THREE.Group)) throw new Error("Missing electronics mount");
    buildOpenElectronics(rack, hw, wiring);
    const clip = parts.get("y_rail_harness_clip")?.[0];
    if (clip) {
      // Bridge the printed vertical face to the inboard face of the Y riser.
      const gap = right - 10 - clip.position.x;
      hw.block(clip, hw.alloy, [gap, 16, 30], [gap / 2, 0, 0]);
      for (const dz of [-10, 10]) hw.screw(clip, [-4, 0, dz], "x", -1, 2.6);
    }
  }

  let carriageFit: CarriageFittings | undefined;
  const plate = bounds("z_carriage_plate");
  const solenoid = bounds("solenoid_mount");
  const bracket = bounds("hand_cam_bracket");
  if (plate && solenoid && bracket) {
    const standard = group(carriage, "Fitted actuator");
    const handOffset = machinePoint(optics.hand);
    if (Math.abs(bracket.min.y - optics.face.y) > 0.001) {
      throw new Error("Hand camera face does not coincide with the bracket");
    }
    const tool = buildFittedToolhead(standard, hw, handOffset, gantry.mounts.handTargetHeight,
      plate, solenoid, optics.face, optics.guideY);
    const pivots = new Set([tool.plunger, tool.spring, tool.pcb]);
    for (const obj of [standard, ...pivots]) batchAssembly(obj, pivots);
    carriageFit = { tool, handOffset, handTargetHeight: gantry.mounts.handTargetHeight, backZ: plate.min.z };
  }
  gantry.install(frameFit, carriageFit);
}

import * as THREE from "three";
import { batchAssembly, group, Hardware, part } from "./Hardware";

type Point = [number, number, number];
export type VisePart = "phone_vise_base" | "phone_vise_jaw_x" | "phone_vise_jaw_y";
export type FittingDeltas = Record<string, Point>;
export type Fitting = {
  parent_part_id: VisePart;
  bbox_center_mm: Point;
  bbox_size_mm: Point;
} & ({ name: string } | {
  name: "knob";
  head_center_mm: Point;
  screw_axis?: Point;
  diameter_mm: number;
  head_depth_mm: number;
  shaft_length_mm: number;
  thread?: "M4";
  drive?: "hex_socket";
});

// Nominal M4 and vise_hardware dimensions absent from the exported boxes.
const SHAFT_RADIUS = 2;
const CLEARANCE_RADIUS = 4.3 / 2;
const NECK_WIDTH = 7;
const NECK_HEIGHT = 2.7;

function hex(radius: number) {
  const points = Array.from({ length: 6 }, (_, n) => {
    const angle = n * Math.PI / 3;
    return new THREE.Vector2(radius * Math.cos(angle), radius * Math.sin(angle));
  });
  return new THREE.Shape(points);
}

function ring(outer: THREE.Shape, bore: THREE.Path, height: number) {
  outer.holes.push(bore);
  return new THREE.ExtrudeGeometry(outer, { depth: height, bevelEnabled: false, curveSegments: 16 })
    .rotateX(-Math.PI / 2);
}

function screw(parent: THREE.Group, hw: Hardware, radius: number, depth: number,
               shaft: number, countersunk: boolean) {
  const socket = hex((countersunk ? 2.5 : 3) / Math.sqrt(3));
  const head = ring(new THREE.Shape().absarc(0, 0, radius, 0, 2 * Math.PI), socket, depth);
  if (countersunk) {
    // Taper the outside to the shank at 45°, preserving the hexagonal recess.
    const p = head.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i);
      if (p.getY(i) < 1e-5 && Math.hypot(x, z) > SHAFT_RADIUS) {
        p.setXYZ(i, x * SHAFT_RADIUS / radius, 0, z * SHAFT_RADIUS / radius);
      }
    }
    head.computeVertexNormals();
  }
  part(parent, head, hw.steel, 0, -depth / 2, 0);
  part(parent, new THREE.ShapeGeometry(socket).rotateX(-Math.PI / 2), hw.socket, 0, 0, 0);
  hw.round(parent, hw.steel, SHAFT_RADIUS, shaft, [0, -(depth + shaft) / 2, 0]);
}

function mount(parent: THREE.Group, hw: Hardware, spec: Fitting) {
  const [x, y, z] = spec.bbox_center_mm;
  const [w, h, d] = spec.bbox_size_mm;
  const bottom = y - h / 2;
  const bore = (r: number) => new THREE.Path().absarc(0, 0, r, 0, Math.PI * 2);
  if ("head_center_mm" in spec) {
    // The manifest retains the name "knob" for the V1 socket cap screw.
    const cap = group(parent, "M4 socket cap", ...spec.head_center_mm);
    const axis = new THREE.Vector3(0, -1, 0);
    if (spec.screw_axis) cap.quaternion.setFromUnitVectors(axis, new THREE.Vector3(...spec.screw_axis).normalize());
    screw(cap, hw, spec.diameter_mm / 2, spec.head_depth_mm, spec.shaft_length_mm, false);
  } else if (spec.name.startsWith("pad_")) {
    hw.block(parent, hw.rubber, [w, h, d], [x, y, z], 0.22);
  } else if (spec.name.endsWith("_screw")) {
    const depth = w / 2 - SHAFT_RADIUS;
    const cap = group(parent, "M4 countersunk", x, y + (h - depth) / 2, z);
    screw(cap, hw, w / 2, depth, h - depth, true);
  } else if (spec.name === "washer" || spec.name.endsWith("_washer")) {
    const disk = new THREE.Shape().absarc(0, 0, w / 2, 0, Math.PI * 2);
    part(parent, ring(disk, bore(CLEARANCE_RADIUS), h), hw.steel, x, bottom, z);
  } else if (spec.name.endsWith("_nut")) {
    part(parent, ring(hex(w / 2), bore(SHAFT_RADIUS), h), hw.steel, x, bottom, z);
  } else if (spec.name === "nut") {
    // Only the square neck enters the slot. The wider foot bears on the deck underside.
    const block = (width: number, length: number, height: number, base: number) => {
      const a = width / 2, b = length / 2;
      const rectangle = new THREE.Shape();
      rectangle.moveTo(-a, -b).lineTo(a, -b).lineTo(a, b).lineTo(-a, b).closePath();
      part(parent, ring(rectangle, bore(SHAFT_RADIUS), height), hw.steel, x, base, z);
    };
    block(w, d, h - NECK_HEIGHT, bottom);
    block(NECK_WIDTH, NECK_WIDTH, NECK_HEIGHT, bottom + h - NECK_HEIGHT);
  }
}

export const fittingName = (name: string) => "Vise " + name;

export function addFittings(source: THREE.Group, items: Fitting[], deltas?: FittingDeltas) {
  const hw = new Hardware();
  const fixed = group(source, "Vise pads and fasteners");
  for (const spec of items) {
    const parent = deltas?.[spec.name] ? group(source, fittingName(spec.name)) : fixed;
    mount(parent, hw, spec);
    if (parent !== fixed) batchAssembly(parent, new Set());
  }
  batchAssembly(fixed, new Set());
}

export function syncFittings(instance: THREE.Group, open: boolean, deltas?: FittingDeltas) {
  if (!deltas) return;
  for (const name in deltas) {
    const fitting = instance.getObjectByName(fittingName(name));
    if (!fitting) continue;
    if (open) fitting.position.fromArray(deltas[name]);
    else fitting.position.set(0, 0, 0);
  }
}

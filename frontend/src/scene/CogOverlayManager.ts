import * as THREE from "three";
import { CableHarnessManager, type Wiring } from "./CableHarnessManager";
import type { Drivetrain } from "./CoreXY";
import { fitCogHardware } from "./CogHardware";
import type { GantryBuilder } from "./GantryBuilder";
import { batchAssembly, disposeAssembly, group, Hardware, part } from "./Hardware";
import type { PhoneSlotMesh } from "./PhoneSlotMesh";

type Point = [number, number, number];
type VisePart = "phone_vise_base" | "phone_vise_jaw_x" | "phone_vise_jaw_y";
interface Transform {
  offset_mm: Point;
  coefficients: [Point, Point, Point];
}
interface Fitting {
  parent_part_id: VisePart;
  name: string;
  bbox_center_mm: Point;
  bbox_size_mm: Point;
  head_center_mm: Point;
  diameter_mm: number;
  head_depth_mm: number;
  shaft_length_mm: number;
}
type Kinematics = Record<VisePart | "phone_center", Transform> & {
  fully_open: Record<Exclude<VisePart, "phone_vise_base">, Transform>;
  fully_open_hardware_delta_mm: Record<Exclude<VisePart, "phone_vise_base">, { knob: Point }>;
  hardware_local: Fitting[];
};
interface Placement {
  instance_id: string;
  position_mm: Point;
  rotation_deg: Point;
  slot_id: string;
}
interface CogPart {
  part_id: string;
  glb_path: string;
  anchor: "frame" | "carriage" | "slot";
  instances: Placement[];
  material_hint: { base_color_hex: string; roughness: number; metalness: number };
}
interface CogManifest {
  available: boolean;
  schema_version: string;
  unit: string;
  up_axis: string;
  anchor_bindings: {
    frame: { position_mm: Point };
    carriage: { offset_from_state_tick_mm: Point };
    slot: { phone_lift_mm: number; stations: Placement[]; clamp_kinematics: Kinematics };
  };
  optics: { sentry_frame_mm: Point; hand_carriage_mm: Point; hand_cam_mount_face_carriage_mm: Point };
  parts: CogPart[];
  wiring?: Wiring;
  drivetrain?: Drivetrain;
}

const BOOM = new Set(["mast_base_gusset", "boom_corner_brace", "sentry_cam_mount"]);

export function localPosition(rule: Transform, size: Point): THREE.Vector3 {
  const pos = new THREE.Vector3(...rule.offset_mm);
  rule.coefficients.forEach(([w, h, t], i) => {
    pos.setComponent(i, pos.getComponent(i) + w * size[0] + h * size[1] + t * size[2]);
  });
  return pos;
}

// Alternating crest and root radii give the grip a real serrated silhouette.
function thumbScrew(parent: THREE.Group, hw: Hardware, spec: Fitting) {
  const [x, y, z] = spec.head_center_mm;
  const r = spec.diameter_mm / 2, h = spec.head_depth_mm;
  const rim = new THREE.Shape();
  for (let i = 0; i < 80; ++i) {
    const a = i * Math.PI / 40, radius = i % 2 ? r - 0.32 : r;
    if (!i) rim.moveTo(radius, 0);
    else rim.lineTo(Math.cos(a) * radius, Math.sin(a) * radius);
  }
  rim.closePath();
  const grip = new THREE.ExtrudeGeometry(rim, { depth: h - 0.6, bevelEnabled: false });
  grip.rotateX(-Math.PI / 2);
  part(parent, grip, hw.steel, x, y - h / 2 + 0.3, z);
  hw.round(parent, hw.steel, r - 0.35, h, [x, y, z], "y", 48);
  hw.round(parent, hw.socket, 1.6, 0.05, [x, y + h / 2, z], "y", 6);
  hw.round(parent, hw.steel, 2, spec.shaft_length_mm,
    [x, y - (h + spec.shaft_length_mm) / 2, z]);
}

function addFittings(source: THREE.Group, items: Fitting[]) {
  const hw = new Hardware();
  const fixed = group(source, "Vise pads and fasteners");
  for (const spec of items) {
    const [x, y, z] = spec.bbox_center_mm;
    const [w, h, d] = spec.bbox_size_mm;
    if (spec.name === "knob") {
      const knob = group(source, "M4 thumb screw");
      thumbScrew(knob, hw, spec);
      batchAssembly(knob, new Set());
    } else if (spec.name.startsWith("pad_")) {
      hw.block(fixed, hw.rubber, [w, h, d], [x, y, z], 0.22);
    } else if (spec.name.endsWith("_screw")) {
      hw.round(fixed, hw.steel, 2, h - 2, [x, y - 1, z]);
      hw.screw(fixed, [x, y + h / 2 - 2.23, z], "y", 1, w / 2.32);
    } else if (spec.name.endsWith("_nut")) {
      hw.round(fixed, hw.steel, w / 2, h, [x, y, z], "y", 6).rotation.y = Math.PI / 6;
    } else if (spec.name === "nut") {
      hw.block(fixed, hw.steel, [w, h, d], [x, y, z], 0.6);
    }
  }
  batchAssembly(fixed, new Set());
}

function place(parent: THREE.Group, item: Placement) {
  const obj = group(parent, item.instance_id, ...item.position_mm);
  const [x, y, z] = item.rotation_deg.map(THREE.MathUtils.degToRad);
  obj.rotation.set(x, y, z);
  return obj;
}

class Station {
  private jaws = new Map<VisePart, THREE.Group>();
  constructor(readonly root: THREE.Group, private rules: Kinematics) {}

  mount(id: VisePart, instance: THREE.Group) {
    this.jaws.set(id, instance);
  }

  sync(phone?: PhoneSlotMesh) {
    const size = phone?.slot.physical_size_mm ?? [0, 0, 0];
    for (const [id, node] of this.jaws) {
      // v2 specifies absolute station-local positions, never additive translations.
      const open = !phone && id !== "phone_vise_base";
      node.position.copy(localPosition(open ? this.rules.fully_open[id] : this.rules[id], size));
      const knob = node.getObjectByName("M4 thumb screw");
      if (knob) knob.position.fromArray(open ? this.rules.fully_open_hardware_delta_mm[id].knob : [0, 0, 0]);
    }
    if (!phone) return;
    if (phone.group.parent !== this.root) this.root.add(phone.group);
    const center = localPosition(this.rules.phone_center, size);
    // A gateway pose override can move the body, never the station or jaws.
    const [x, y] = phone.slot.pose.center_mm;
    const actual = this.root.worldToLocal(new THREE.Vector3(x, center.y, y));
    phone.group.position.copy(actual.distanceToSquared(center) < 1e-12 ? center : actual);
  }
}

/** One permanent v2 assembly per machine. The gantry owns mounted resources. */
export class CogOverlayManager {
  private readonly abort = new AbortController();
  private readonly stations = new Map<string, Station>();
  private readonly frame = new THREE.Group();

  constructor(
    private readonly gantry: GantryBuilder,
    private readonly phones: ReadonlyMap<string, PhoneSlotMesh>,
  ) {}

  get frameBounds(): THREE.Box3 | undefined {
    return this.frame.parent ? new THREE.Box3().setFromObject(this.frame) : undefined;
  }

  sync() {
    for (const [id, station] of this.stations) station.sync(this.phones.get(id));
    this.gantry.harness?.sync(this.phones);
  }

  async load(): Promise<"ready" | "degraded"> {
    const { signal } = this.abort;
    const pending = new THREE.Group();
    try {
      const response = await fetch("/api/cog/manifest", { cache: "no-store", signal });
      if (!response.ok) throw new Error("Cog manifest HTTP " + response.status);
      const manifest: CogManifest = await response.json();
      signal.throwIfAborted();
      if (manifest.available === false) return "degraded";
      if (manifest.available !== true || manifest.schema_version !== "2.0.0" ||
          manifest.unit !== "mm" || manifest.up_axis !== "Y" || !manifest.parts?.length) {
        throw new Error("Expected a Cog v2.0.0 Y-up millimetre export");
      }
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const loader = new GLTFLoader();
      const results = await Promise.allSettled(manifest.parts.map(async spec => {
        const url = "/api/cog/assets/" + encodeURIComponent(spec.glb_path);
        const asset = await fetch(url, { cache: "no-store", signal });
        if (!asset.ok) throw new Error(spec.glb_path + " HTTP " + asset.status);
        const { scene } = await loader.parseAsync(await asset.arrayBuffer(), "");
        pending.add(scene);
        if (!scene.getObjectByProperty("isMesh", true) || !spec.instances.length) {
          throw new Error("Empty Cog part " + spec.glb_path);
        }
        return { spec, scene };
      }));
      signal.throwIfAborted();
      // Settle every parser for cleanup, then reject before mounting any partial assembly.
      const loaded = results.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      // The export has already applied cad_to_three. One scene unit is one mm.
      const { frame, carriage, slot } = manifest.anchor_bindings;
      const { optics, wiring, drivetrain } = manifest;
      if (wiring && (wiring.space !== "frame" || wiring.unit !== "mm" || wiring.up_axis !== "Y")) {
        throw new Error("Expected frame-relative Y-up wiring in millimetres");
      }
      if (slot.clamp_kinematics.phone_center.offset_mm[1] !== slot.phone_lift_mm) {
        throw new Error("Inconsistent vise seat and phone centre heights");
      }
      const boom = new THREE.Group(), moving = new THREE.Group();
      const fixed = group(this.frame, "Cog frame", ...frame.position_mm);
      const arm = group(boom, "Cog boom", ...frame.position_mm);
      const head = group(moving, "Cog carriage", ...carriage.offset_from_state_tick_mm);
      for (const item of slot.stations) {
        const root = place(fixed, item);
        root.name = "Station " + item.slot_id;
        this.stations.set(item.slot_id, new Station(root, slot.clamp_kinematics));
      }
      const parts = new Map<string, THREE.Group[]>();
      const edges = new THREE.LineBasicMaterial({
        color: 0x1f2937, transparent: true, opacity: 0.32, depthWrite: false,
      });
      for (const { spec, scene } of loaded) {
        const hint = spec.material_hint;
        scene.traverse(mesh => {
          if (!(mesh instanceof THREE.Mesh)) return;
          mesh.castShadow = mesh.receiveShadow = true;
          for (const mat of [mesh.material].flat()) {
            mat.color.set(hint.base_color_hex);
            mat.roughness = hint.roughness;
            mat.metalness = hint.metalness;
            mat.flatShading = true;
          }
          mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 35), edges));
        });
        if (spec.anchor === "slot") {
          addFittings(scene, slot.clamp_kinematics.hardware_local.filter(f => f.parent_part_id === spec.part_id));
        }
        const instances = spec.instances.map(item => {
          const station = spec.anchor === "slot" ? this.stations.get(item.slot_id) : undefined;
          if (spec.anchor === "slot" && !station) throw new Error("No station for " + item.slot_id);
          const anchor = spec.anchor === "carriage" ? head : BOOM.has(spec.part_id) ? arm : fixed;
          const instance = place(station?.root ?? anchor, item);
          instance.add(scene.clone());
          station?.mount(spec.part_id as VisePart, instance);
          return instance;
        });
        parts.set(spec.part_id, instances);
      }
      // The export places this frame instance at Yref. Its parent translates
      // along Z only, independently of the carriage travelling along X.
      const bridge = new THREE.Group();
      bridge.position.copy(fixed.position);
      if (wiring) {
        const clip = fixed.getObjectByName(wiring.umbilical_flat.clip_instance);
        if (!clip) throw new Error("Missing moving harness clip");
        bridge.add(clip);
        clip.position.z -= wiring.reference_xy_mm[1];
      }
      for (const root of [this.frame, boom, moving, bridge]) root.updateMatrixWorld(true);
      fitCogHardware(this.gantry, parts, this.frame, boom, moving, {
        sentry: fixed.position.clone().add(new THREE.Vector3(...optics.sentry_frame_mm)),
        hand: head.position.clone().add(new THREE.Vector3(...optics.hand_carriage_mm)),
        face: head.position.clone().add(new THREE.Vector3(...optics.hand_cam_mount_face_carriage_mm)),
        guideY: head.position.y,
      }, drivetrain, wiring);
      if (wiring) {
        // Keep the tall sentry lead out of the deck's orthographic fit box.
        const cables = group(this.gantry.root, "Wiring datum", ...frame.position_mm);
        const harness = new CableHarnessManager(cables, wiring);
        harness.update(this.gantry.xCarriage.position.x, this.gantry.yBeam.position.z);
        this.gantry.harness = harness;
      }
      this.gantry.yBeam.add(bridge);
      this.gantry.root.add(this.frame);
      this.gantry.sentry.add(boom);
      this.gantry.xCarriage.add(moving);
      pending.clear(); // clones retain their shared buffers and materials
      this.sync();
      const count = manifest.parts.reduce((n, p) => n + p.instances.length, 0);
      console.info(`Cog ${manifest.schema_version}: ${parts.size} GLBs, ${count} instances`);
      return "ready";
    } finally {
      disposeAssembly(pending);
    }
  }

  dispose() {
    this.abort.abort();
    for (const phone of this.phones.values()) phone.group.removeFromParent();
    this.stations.clear();
  }
}

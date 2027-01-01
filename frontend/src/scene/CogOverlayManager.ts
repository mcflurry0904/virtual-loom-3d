import * as THREE from "three";
import { CableHarnessManager, type Wiring } from "./CableHarnessManager";
import type { Drivetrain } from "./CoreXY";
import { fitCogHardware } from "./CogHardware";
import type { GantryBuilder } from "./GantryBuilder";
import { disposeAssembly, group } from "./Hardware";
import type { PhoneSlotMesh } from "./PhoneSlotMesh";
import { addFittings, syncFittings, type Fitting, type FittingDeltas, type VisePart } from "./ViseHardware";

type Point = [number, number, number];
interface Transform {
  offset_mm: Point;
  coefficients: [Point, Point, Point];
}
type Kinematics = Record<VisePart | "phone_center", Transform> & {
  fully_open: Record<Exclude<VisePart, "phone_vise_base">, Transform>;
  fully_open_hardware_delta_mm?: Partial<Record<VisePart, FittingDeltas>>;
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
  optics: {
    sentry_frame_mm: Point;
    hand_carriage_mm: Point;
    hand_cam_mount_face_carriage_mm: Point;
    hand_cam_standoff_mm?: number;
  };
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
      syncFittings(node, open, this.rules.fully_open_hardware_delta_mm?.[id]);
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

/** Mounted roots share GLB geometry and are retired together. */
export class CogOverlayManager {
  private readonly abort = new AbortController();
  private readonly stations = new Map<string, Station>();
  private readonly frame = new THREE.Group();
  private readonly mounted: THREE.Group[] = [];
  private harness?: CableHarnessManager;
  private clip?: { node: THREE.Group; z: number; referenceY: number };

  constructor(
    private readonly gantry: GantryBuilder,
    private readonly phones: ReadonlyMap<string, PhoneSlotMesh>,
  ) {}

  get frameBounds(): THREE.Box3 | undefined {
    return this.frame.parent ? new THREE.Box3().setFromObject(this.frame) : undefined;
  }

  // A pose tick changes just the clip and the preallocated ribbon. Only a
  // slot-list change (no pose arguments) can rebuild a USB lead or a vise.
  readonly sync = (x?: number, y?: number) => {
    if (x === undefined || y === undefined) {
      for (const [id, station] of this.stations) station.sync(this.phones.get(id));
      this.harness?.sync(this.phones);
      x = this.gantry.xCarriage.position.x;
      y = this.gantry.yBeam.position.z;
    }
    if (this.clip) this.clip.node.position.z = this.clip.z + (y - this.clip.referenceY);
    this.harness?.update(x, y);
  };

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
      // Include procedural hardware in the rollback if assembly validation fails.
      pending.add(this.frame, boom, moving);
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
          const rules = slot.clamp_kinematics;
          const id = spec.part_id as VisePart;
          addFittings(scene, rules.hardware_local.filter(f => f.parent_part_id === id),
            rules.fully_open_hardware_delta_mm?.[id]);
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
      pending.updateMatrixWorld(true);
      if (wiring) {
        const node = parts.get("y_rail_harness_clip")?.find(p => p.name === wiring.umbilical_flat.clip_instance);
        if (!node) throw new Error("Missing moving harness clip");
        this.clip = { node, z: node.position.z, referenceY: wiring.reference_xy_mm[1] };
      }
      fitCogHardware(this.gantry, parts, this.frame, boom, moving, {
        sentry: fixed.position.clone().add(new THREE.Vector3(...optics.sentry_frame_mm)),
        hand: head.position.clone().add(new THREE.Vector3(...optics.hand_carriage_mm)),
        face: head.position.clone().add(new THREE.Vector3(...optics.hand_cam_mount_face_carriage_mm)),
        standoff: optics.hand_cam_standoff_mm ?? 0, // early v2 exports seated the PCB directly
        guideY: head.position.y,
      }, drivetrain, wiring);
      if (wiring) {
        // Keep the tall sentry lead out of the deck's orthographic fit box.
        const cables = group(pending, "Wiring datum", ...frame.position_mm);
        this.harness = new CableHarnessManager(cables, wiring);
        this.gantry.syncWiring = this.sync;
        this.gantry.root.add(cables);
        this.mounted.push(cables);
      }
      this.gantry.root.add(this.frame);
      this.gantry.sentry.add(boom);
      this.gantry.xCarriage.add(moving);
      this.mounted.push(this.frame, boom, moving);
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
    this.gantry.syncWiring = undefined;
    this.harness = undefined;
    this.clip = undefined;
    for (const phone of this.phones.values()) phone.group.removeFromParent();
    this.stations.clear();
    if (this.mounted.length) {
      const retired = new THREE.Group();
      retired.add(...this.mounted);
      disposeAssembly(retired);
      this.mounted.length = 0;
    }
  }
}

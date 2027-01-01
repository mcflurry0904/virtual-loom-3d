import * as THREE from "three";
import type { CameraConfig, WorkArea } from "../types/protocol";
import { buildCoreXY, type DriveMounts } from "./CoreXY";
import { buildFrame, cameraMounts, type CameraMounts } from "./Frame";
import { batchAssembly, disposeAssembly, group, Hardware } from "./Hardware";
import { type buildFittedToolhead, TIP_REST_HEIGHT } from "./Toolhead";

const MAX_TRAIL_POINTS = 500;

export interface FrameFittings {
  drive?: DriveMounts;
  sentryPosition?: CameraMounts["position"];
}

export interface CarriageFittings {
  tool: ReturnType<typeof buildFittedToolhead>;
  handOffset: CameraMounts["handOffset"];
  handTargetHeight: number;
  backZ: number;
}

// Separate segments keep independent touches from drawing a line between phones.
class Trail {
  private readonly geometry = new THREE.BufferGeometry();
  private readonly positions = new THREE.BufferAttribute(new Float32Array(MAX_TRAIL_POINTS * 6), 3);
  private readonly distances = new THREE.BufferAttribute(new Float32Array(MAX_TRAIL_POINTS * 2), 1);
  private count = 0;
  private distance = 0;

  constructor(parent: THREE.Group, material: THREE.LineBasicMaterial) {
    this.geometry.setAttribute("position", this.positions);
    this.geometry.setAttribute("lineDistance", this.distances);
    this.geometry.setDrawRange(0, 0);
    const line = new THREE.LineSegments(this.geometry, material);
    line.frustumCulled = false;
    line.layers.set(1);
    parent.add(line);
  }

  add(x0: number, z0: number, x1: number, z1: number, y: number) {
    const i = 2 * (this.count++ % MAX_TRAIL_POINTS);
    this.positions.setXYZ(i, x0, y, z0);
    this.positions.setXYZ(i + 1, x1, y, z1);
    this.distances.setX(i, this.distance);
    this.distance += Math.hypot(x1 - x0, z1 - z0);
    this.distances.setX(i + 1, this.distance);
    this.positions.needsUpdate = this.distances.needsUpdate = true;
    this.geometry.setDrawRange(0, 2 * Math.min(MAX_TRAIL_POINTS, this.count));
  }

  clear() {
    this.count = this.distance = 0;
    this.geometry.setDrawRange(0, 0);
  }
}

export class GantryBuilder {
  public readonly root = new THREE.Group();
  public readonly mounts: CameraMounts;
  public readonly sentry = group(this.root, "Sentry assembly");
  public readonly yBeam = group(this.root, "Y beam");
  public readonly xCarriage = group(this.yBeam, "X carriage");
  public syncWiring?: (x: number, y: number) => void;
  private tool?: CarriageFittings["tool"];
  private drive?: ReturnType<typeof buildCoreXY>;
  private readonly trails = group(this.root, "Motion trails");
  private readonly rapid = new Trail(this.trails, new THREE.LineDashedMaterial({
    color: 0x94a3b8, dashSize: 4, gapSize: 3,
  }));
  private readonly touch = new Trail(this.trails, new THREE.LineBasicMaterial({ color: 0x2563eb }));

  private lastX = 0;
  private lastY = 0;
  private lastZDown = false;
  private hasPosition = false;

  constructor(public readonly wa: WorkArea, cameras?: Record<string, CameraConfig>) {
    const hw = new Hardware();
    this.mounts = cameraMounts(wa, cameras);
    buildFrame(this.root, wa, hw);
    batchAssembly(this.root, new Set([this.sentry, this.yBeam]));
  }

  public install(frame: FrameFittings, carriage?: CarriageFittings): void {
    if (frame.sentryPosition) this.mounts.position = frame.sentryPosition;
    if (carriage) {
      this.tool = carriage.tool;
      this.mounts.handOffset = carriage.handOffset;
      this.mounts.handTargetHeight = carriage.handTargetHeight;
      if (frame.drive) {
        this.drive = buildCoreXY(this.root, this.yBeam, this.xCarriage, this.wa, frame.drive, carriage.backZ);
        this.drive.update(this.xCarriage.position.x, this.yBeam.position.z);
      }
    }
  }

  public updatePose(x: number, y: number, down: boolean, screenHeight = this.mounts.handTargetHeight): void {
    this.yBeam.position.z = y;
    this.xCarriage.position.x = x;
    this.drive?.update(x, y);
    this.syncWiring?.(x, y);
    if (!this.tool) return;
    const { plunger, spring, springRestLength, tipMaterial } = this.tool;
    plunger.position.y = down ? screenHeight - TIP_REST_HEIGHT : 0;
    spring.scale.y = 1 - plunger.position.y / springRestLength;
    tipMaterial.color.setHex(down ? 0xdc2626 : 0x334155);

    const moved = Math.hypot(x - this.lastX, y - this.lastY) > 0.15;
    if (this.hasPosition && down === this.lastZDown && !moved) return;
    if (this.hasPosition && down === this.lastZDown) {
      const trail = down ? this.touch : this.rapid;
      trail.add(this.lastX, this.lastY, x, y, down ? screenHeight + 0.35 : TIP_REST_HEIGHT + 1);
    }
    this.hasPosition = true;
    this.lastX = x;
    this.lastY = y;
    this.lastZDown = down;
  }

  public clearTrails(): void {
    this.rapid.clear();
    this.touch.clear();
  }

  public dispose(): void {
    disposeAssembly(this.root);
    this.syncWiring = this.tool = this.drive = undefined;
  }
}

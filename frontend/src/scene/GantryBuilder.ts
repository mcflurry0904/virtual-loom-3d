import * as THREE from "three";
import type { CameraConfig, WorkArea } from "../types/protocol";
import { buildController } from "./Controller";
import { buildCoreXY } from "./CoreXY";
import { buildFrame, buildSentry, cameraMounts, type CameraMounts } from "./Frame";
import { batchAssembly, disposeAssembly, group, Hardware } from "./Hardware";
import { buildToolhead, TIP_REST_HEIGHT } from "./Toolhead";
import { buildStops, buildTrayCooling } from "./TrayCooling";

const MAX_TRAIL_POINTS = 500;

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
  public readonly sentry: THREE.Group;
  public readonly syncStops: ReturnType<typeof buildStops>;
  private readonly yBeam = group(this.root, "Y beam");
  private readonly xCarriage = group(this.yBeam, "X carriage");
  private readonly tool: ReturnType<typeof buildToolhead>;
  private readonly drive: ReturnType<typeof buildCoreXY>;
  private readonly fanRotors: THREE.Group[];
  private readonly rapid = new Trail(this.root, new THREE.LineDashedMaterial({
    color: 0x94a3b8, dashSize: 4, gapSize: 3,
  }));
  private readonly touch = new Trail(this.root, new THREE.LineBasicMaterial({ color: 0x2563eb }));

  private lastX = 0;
  private lastY = 0;
  private lastZDown = false;
  private hasPosition = false;
  private fanRpm = 1800;

  constructor(wa: WorkArea, cameras?: Record<string, CameraConfig>) {
    const hw = new Hardware();
    this.mounts = cameraMounts(wa, cameras);
    buildFrame(this.root, wa, hw);
    this.fanRotors = buildTrayCooling(this.root, wa, hw);
    this.fanRotors.forEach((rotor, i) => { rotor.name = `Fan rotor ${i + 1}`; });
    buildController(this.root, wa, hw);
    this.sentry = buildSentry(this.root, wa, hw, this.mounts);
    this.drive = buildCoreXY(this.root, this.yBeam, wa, hw);
    this.tool = buildToolhead(this.xCarriage, this.mounts.handOffset, hw);

    const pivots = new Set<THREE.Object3D>([
      this.sentry, this.yBeam, this.xCarriage, this.tool.plunger, this.tool.spring,
      ...this.fanRotors, ...this.drive.pivots,
    ]);
    for (const obj of [this.root, ...pivots]) {
      if (obj instanceof THREE.Group) batchAssembly(obj, pivots);
      if (obj instanceof THREE.Mesh) obj.castShadow = obj.receiveShadow = true;
    }
    this.syncStops = buildStops(this.root, hw);
    this.updatePose(wa.x_min, wa.y_min, false);
    this.hasPosition = false;
  }

  public setFanRpm(rpm: number): void {
    this.fanRpm = rpm;
  }

  public updateFans(dtSec: number): void {
    const radians = this.fanRpm * (Math.PI * 2 / 60) * dtSec;
    for (const rotor of this.fanRotors) rotor.rotation.y = (rotor.rotation.y + radians) % (Math.PI * 2);
  }

  public updatePose(x: number, y: number, down: boolean, screenHeight = 8.2): void {
    this.yBeam.position.z = y;
    this.xCarriage.position.x = x;
    this.drive.update(x, y);
    const { plunger, spring, springRestLength, tipMaterial } = this.tool;
    plunger.position.y = down ? screenHeight - TIP_REST_HEIGHT : 0;
    spring.scale.y = 1 - plunger.position.y / springRestLength;
    tipMaterial.color.setHex(down ? 0xdc2626 : 0x334155);

    const moved = Math.hypot(x - this.lastX, y - this.lastY) > 0.15;
    if (this.hasPosition && down === this.lastZDown && !moved) return;
    if (this.hasPosition && down === this.lastZDown) {
      const trail = down ? this.touch : this.rapid;
      trail.add(this.lastX, this.lastY, x, y, down ? screenHeight + 0.35 : 15);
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
  }
}

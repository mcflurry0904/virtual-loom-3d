import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { cameraMounts, frameDimensions, type CameraMounts } from "./Frame";
import { Studio } from "./Studio";
import type { CameraConfig, GantryState, SlotState, WorkArea } from "../types/protocol";
import { CogOverlayManager } from "./CogOverlayManager";
import { GantryBuilder } from "./GantryBuilder";
import { PhoneSlotMesh } from "./PhoneSlotMesh";

export interface CameraRigHook {
  renderTick(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    gantry: GantryState,
    nowMs: number,
    mounts: CameraMounts
  ): void;
  dispose(): void;
}

export type StageView = "top" | "iso" | "tool" | "controller" | "wiring" | "sentry";

const VIEW_DISTANCE = 1800;

export class LoomStage {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 6000);
  private readonly studio: Studio;
  private area: WorkArea = { x_min: 0, x_max: 400, y_min: 0, y_max: 400 };
  private geometryKey: string;
  private view: StageView = "iso";
  private viewWidth = 1;
  private viewHeight = 1;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;

  private gantryBuilder: GantryBuilder;
  private cog: CogOverlayManager;
  private readonly slotMeshes = new Map<string, PhoneSlotMesh>();
  private activeSlot?: string | null;
  private latestGantry: GantryState = {
    x_mm: 0,
    y_mm: 0,
    z_down: false,
    feedrate: 0,
    status: "Idle",
  };

  private cameraRig: CameraRigHook | null = null;
  private rafId = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf3f4f6);

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    this.camera.layers.enable(1);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height);
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.minZoom = 0.25;
    this.controls.maxZoom = 18;
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.update();

    this.studio = new Studio(this.renderer, this.scene);
    this.gantryBuilder = new GantryBuilder(this.area);
    this.geometryKey = this.modelKey(this.area);
    this.scene.add(this.gantryBuilder.root);
    this.cog = this.loadHardware();
    this.studio.setArea(this.area);
    this.renderer.shadowMap.needsUpdate = true;
    this.setView("iso");

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    this.rafId = requestAnimationFrame(this.animate);
  }

  public setCameraRig(rig: CameraRigHook | null): void {
    this.cameraRig = rig;
  }

  private loadHardware(): CogOverlayManager {
    const cog = new CogOverlayManager(this.gantryBuilder, this.slotMeshes);
    void cog.load().then(() => {
      if (this.cog !== cog) return;
      this.renderer.shadowMap.needsUpdate = true;
      this.updateTool();
      if (this.camera.zoom === 1) this.setView(this.view);
    });
    return cog;
  }

  private modelKey(wa: WorkArea, cameras?: Record<string, CameraConfig>) {
    return JSON.stringify([wa.x_min, wa.x_max, wa.y_min, wa.y_max, cameraMounts(wa, cameras)]);
  }

  public setWorkArea(wa: WorkArea, cameras?: Record<string, CameraConfig>): void {
    const key = this.modelKey(wa, cameras);
    if (key === this.geometryKey) return;
    const next = new GantryBuilder(wa, cameras);
    this.cog.dispose();
    for (const phone of this.slotMeshes.values()) this.scene.add(phone.group);
    this.scene.remove(this.gantryBuilder.root);
    this.gantryBuilder.dispose();
    this.area = wa;
    this.geometryKey = key;
    this.gantryBuilder = next;
    this.cog = this.loadHardware();
    this.scene.add(this.gantryBuilder.root);
    this.studio.setArea(wa);
    this.renderer.shadowMap.needsUpdate = true;
    this.setView("iso");
  }

  public syncSlots(slots: SlotState[]): void {
    this.renderer.shadowMap.needsUpdate = true;
    const incomingIds = new Set(slots.map((s) => s.slot_id));
    for (const [id, mesh] of this.slotMeshes.entries()) {
      if (!incomingIds.has(id)) {
        mesh.group.removeFromParent();
        mesh.dispose();
        this.slotMeshes.delete(id);
      }
    }
    for (const slot of slots) {
      const existing = this.slotMeshes.get(slot.slot_id);
      if (existing) {
        existing.syncSlot(slot);
      } else {
        const mesh = new PhoneSlotMesh(slot);
        this.slotMeshes.set(slot.slot_id, mesh);
        this.scene.add(mesh.group);
      }
    }
    this.cog.sync();
    this.updateTool();
  }

  public applyStateTick(gantry: GantryState, activeSlot?: string | null): void {
    const dx = gantry.x_mm - this.latestGantry.x_mm;
    const dz = gantry.y_mm - this.latestGantry.y_mm;
    if (this.view === "tool") {
      this.camera.position.x += dx;
      this.camera.position.z += dz;
      this.controls.target.x += dx;
      this.controls.target.z += dz;
    }
    if (dx || dz || gantry.z_down !== this.latestGantry.z_down) {
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.latestGantry = gantry;
    this.activeSlot = activeSlot;
    this.updateTool();
  }

  private updateTool(): void {
    const gantry = this.latestGantry;
    const height = this.activeSlot ? this.slotMeshes.get(this.activeSlot)?.screenHeight : undefined;
    this.gantryBuilder.updatePose(gantry.x_mm, gantry.y_mm, gantry.z_down, height);
  }

  public applyMockTouch(slotId: string, action: "down" | "move" | "up", u: number, v: number): void {
    this.slotMeshes.get(slotId)?.applyTouch(action, u, v);
  }

  public clearTrails(): void {
    this.gantryBuilder.clearTrails();
  }

  public setView(view: StageView): void {
    this.view = view;
    const { cx, cz, left, right, front, back } = frameDimensions(this.area);
    const { x_mm, y_mm } = this.latestGantry;
    const target = new THREE.Vector3(cx, 0, cz);
    const direction = new THREE.Vector3(1, 1, 1);
    const boom = new THREE.Box3().setFromObject(this.gantryBuilder.sentry);
    // Section the orbit view at the edge of the inspection volume. The two
    // optical cameras always render the complete, unchanged assembly.
    this.camera.near = view === "tool" ? VIEW_DISTANCE - 210 : view === "top" ? VIEW_DISTANCE - 215 : 1;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
    this.camera.zoom = 1;
    if (view === "tool") {
      target.set(x_mm, 104, y_mm + 8);
      direction.set(1, 0.18, 0.74);
      this.viewWidth = 190;
      this.viewHeight = 225;
    } else if (view === "controller") {
      target.set(right - 100, -75, front - 84);
      direction.set(-0.78, 0.35, 1);
      this.viewWidth = 280;
      this.viewHeight = 185;
    } else if (view === "wiring") {
      target.set(cx + 15, -50, cz + 10);
      direction.set(-0.28, -1, -1.07);
      this.viewWidth = right - left + 155;
      this.viewHeight = front - back + 120;
    } else if (view === "sentry") {
      const [x, z, height] = this.gantryBuilder.mounts.position;
      target.set(x, height + 30, z);
      direction.set(0.8, -0.58, 1);
      this.viewWidth = this.viewHeight = 130;
    } else {
      if (view === "top") direction.set(0, 1, 0.00001);
      // Project the motion envelope and the much narrower boom separately.
      // The fit stays stable as the carriage moves to any corner of the work area.
      const envelope = [
        new THREE.Box3(new THREE.Vector3(left - 90, -120, back - 28),
          new THREE.Vector3(right + 90, 190, front + 20)),
      ];
      const frame = this.cog.frameBounds;
      if (frame) envelope.push(frame);
      if (view !== "top") envelope.push(boom);
      const rotation = new THREE.Matrix4().lookAt(direction, new THREE.Vector3(), this.camera.up);
      const toView = rotation.clone().transpose();
      const bounds = new THREE.Box3();
      for (const box of envelope) bounds.union(box.applyMatrix4(toView));
      this.viewHeight = bounds.max.y - bounds.min.y;
      this.viewWidth = bounds.max.x - bounds.min.x;
      bounds.getCenter(target).applyMatrix4(rotation);
    }
    this.controls.target.copy(target);
    this.camera.position.copy(target).addScaledVector(direction.normalize(), VIEW_DISTANCE);
    this.controls.update();
    this.handleResize();
  }

  private handleResize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    const bottom = Math.min(44, h * 0.08);
    const unitsPerPixel = Math.max(this.viewHeight / (h - bottom), this.viewWidth / w) * 1.08;
    const camera = this.camera;
    camera.right = 0.5 * w * unitsPerPixel;
    camera.left = -camera.right;
    camera.top = 0.5 * (h - bottom) * unitsPerPixel;
    camera.bottom = camera.top - h * unitsPerPixel;
    camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private animate = (): void => {
    this.rafId = requestAnimationFrame(this.animate);
    const now = performance.now();
    this.controls.update();
    if (this.view === "top" && this.camera.near > 1 && this.controls.getPolarAngle() > 0.1) {
      this.camera.near = 1;
      this.camera.updateProjectionMatrix();
    }
    this.renderer.render(this.scene, this.camera);
    this.cameraRig?.renderTick(this.renderer, this.scene, this.latestGantry, now, this.gantryBuilder.mounts);
  };

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    const dom = this.renderer.domElement;
    this.cameraRig?.dispose();
    this.cog.dispose();
    for (const mesh of this.slotMeshes.values()) mesh.dispose();
    this.controls.dispose();
    this.gantryBuilder.dispose();
    this.studio.dispose();
    this.renderer.dispose();
    dom.remove();
  }
}

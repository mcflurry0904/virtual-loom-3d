import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { cameraMounts, frameDimensions, type CameraMounts } from "./Frame";
import { Studio } from "./Studio";
import type { CameraConfig, GantryState, SlotState, WorkArea } from "../types/protocol";
import { GantryBuilder } from "./GantryBuilder";
import { PhoneSlotMesh } from "./PhoneSlotMesh";

export type PoseDraggedCallback = (slotId: string, centerMm: [number, number], yawDeg: number) => void;
export type SlotSelectedCallback = (slotId: string | null) => void;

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

export type StageView = "overview" | "top" | "iso" | "tool" | "controller" | "fans" | "sentry";

export class LoomStage {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 6000);
  private readonly studio: Studio;
  private area: WorkArea = { x_min: 0, x_max: 400, y_min: 0, y_max: 400 };
  private geometryKey: string;
  private view: StageView = "overview";
  private viewWidth = 1;
  private viewHeight = 1;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;

  private gantryBuilder: GantryBuilder;
  private readonly slotMeshes = new Map<string, PhoneSlotMesh>();
  private latestGantry: GantryState = {
    x_mm: 0,
    y_mm: 0,
    z_down: false,
    feedrate: 0,
    status: "Idle",
  };

  private cameraRig: CameraRigHook | null = null;
  private dragEnabled = false;
  private draggingSlotId: string | null = null;
  private dragStartWorld = new THREE.Vector3();
  private dragStartCenter: [number, number] = [0, 0];
  private dragStartYaw = 0;
  private dragStartClientX = 0;
  private lastDragEmitMs = 0;

  private readonly raycaster = new THREE.Raycaster();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private onPoseDragged: PoseDraggedCallback | null = null;
  private onSlotSelected: SlotSelectedCallback | null = null;

  private rafId = 0;
  private lastFrameMs = performance.now();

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
    this.studio.setArea(this.area);
    this.renderer.shadowMap.needsUpdate = true;
    this.setView("overview");

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    const dom = this.renderer.domElement;
    dom.addEventListener("pointerdown", this.handlePointerDown);
    window.addEventListener("pointermove", this.handlePointerMove);
    window.addEventListener("pointerup", this.handlePointerUp);

    this.rafId = requestAnimationFrame(this.animate);
  }

  public setCameraRig(rig: CameraRigHook | null): void {
    this.cameraRig = rig;
  }

  public setCallbacks(onDragged: PoseDraggedCallback, onSelected: SlotSelectedCallback): void {
    this.onPoseDragged = onDragged;
    this.onSlotSelected = onSelected;
  }

  public setDragEnabled(enabled: boolean): void {
    this.dragEnabled = enabled;
    this.controls.enabled = !enabled;
  }

  private modelKey(wa: WorkArea, cameras?: Record<string, CameraConfig>) {
    return JSON.stringify([wa.x_min, wa.x_max, wa.y_min, wa.y_max, cameraMounts(wa, cameras)]);
  }

  public setWorkArea(wa: WorkArea, cameras?: Record<string, CameraConfig>): void {
    const key = this.modelKey(wa, cameras);
    if (key === this.geometryKey) return;
    this.scene.remove(this.gantryBuilder.root);
    this.gantryBuilder.dispose();
    this.area = wa;
    this.geometryKey = key;
    this.gantryBuilder = new GantryBuilder(wa, cameras);
    this.scene.add(this.gantryBuilder.root);
    this.studio.setArea(wa);
    this.renderer.shadowMap.needsUpdate = true;
    this.setView("overview");
  }

  public syncSlots(slots: SlotState[]): void {
    this.gantryBuilder.syncStops(slots);
    this.renderer.shadowMap.needsUpdate = true;
    const incomingIds = new Set(slots.map((s) => s.slot_id));
    for (const [id, mesh] of this.slotMeshes.entries()) {
      if (!incomingIds.has(id)) {
        this.scene.remove(mesh.group);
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
  }

  public selectSlot(slotId: string | null): void {
    for (const [id, mesh] of this.slotMeshes.entries()) {
      mesh.setSelected(id === slotId);
    }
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
    const thickness = activeSlot ? this.slotMeshes.get(activeSlot)?.slot.physical_size_mm[2] : undefined;
    this.gantryBuilder.updatePose(gantry.x_mm, gantry.y_mm, gantry.z_down, thickness);
  }

  public applyMockTouch(slotId: string, action: "down" | "move" | "up", u: number, v: number): void {
    this.slotMeshes.get(slotId)?.applyTouch(action, u, v);
  }

  public setFanRpm(rpm: number): void {
    this.gantryBuilder.setFanRpm(rpm);
  }

  public clearTrails(): void {
    this.gantryBuilder.clearTrails();
  }

  public setView(view: StageView): void {
    this.view = view;
    const { cx, cz, left, right, front, back } = frameDimensions(this.area);
    const { x_mm, y_mm } = this.latestGantry;
    const target = new THREE.Vector3(cx, 0, cz);
    const direction = new THREE.Vector3(0.87, 0.79, 1);
    const boom = new THREE.Box3().setFromObject(this.gantryBuilder.sentry);
    // Let the workbed be read like the machine's XY drawing in plan view.
    this.gantryBuilder.sentry.visible = view !== "top";
    this.renderer.shadowMap.needsUpdate = true;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
    this.camera.zoom = 1;
    if (view === "tool") {
      target.set(x_mm, 98, y_mm - 10);
      direction.set(0.57, 0.33, 1);
      this.viewWidth = 185;
      this.viewHeight = 225;
    } else if (view === "controller") {
      target.set(right + 35, -47, this.area.y_max - 130);
      direction.set(1, 0.32, 0.55);
      this.viewWidth = 235;
      this.viewHeight = 213;
    } else if (view === "fans") {
      target.set(cx, -57, front - 95);
      direction.set(0.12, -1, 0.55);
      this.viewWidth = right - left + 50;
      this.viewHeight = 255;
    } else if (view === "sentry") {
      this.gantryBuilder.sentry.getObjectByName("Sentry optics")!.getWorldPosition(target);
      target.y += 30;
      direction.set(0.8, -0.58, 1);
      this.viewWidth = this.viewHeight = 130;
    } else {
      if (view === "iso") direction.set(1, 1, 1);
      if (view === "top") direction.set(0, 1, 0.00001);
      // Project the motion envelope and the much narrower boom separately.
      // The fit stays stable as the carriage moves to any corner of the work area.
      const envelope = [
        new THREE.Box3(new THREE.Vector3(left - 22, -120, back - 38),
          new THREE.Vector3(right + 23, 170, front + 12)),
        new THREE.Box3(new THREE.Vector3(right + 10, -106, this.area.y_max - 220),
          new THREE.Vector3(right + 62, 13, this.area.y_max - 40)),
      ];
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
    this.camera.position.copy(target).addScaledVector(direction.normalize(), 1800);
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

  private getPointerNdc(e: PointerEvent): THREE.Vector2 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
  }

  private handlePointerDown = (e: PointerEvent): void => {
    if (!this.dragEnabled) return;
    this.raycaster.setFromCamera(this.getPointerNdc(e), this.camera);
    const targets: THREE.Object3D[] = [];
    for (const m of this.slotMeshes.values()) targets.push(m.group);
    const hits = this.raycaster.intersectObjects(targets, true);
    if (hits.length === 0) {
      this.selectSlot(null);
      this.onSlotSelected?.(null);
      return;
    }
    const slotId = hits[0].object.userData.slotId as string | undefined;
    if (!slotId) return;
    const slotMesh = this.slotMeshes.get(slotId);
    if (!slotMesh) return;

    this.selectSlot(slotId);
    this.onSlotSelected?.(slotId);
    this.draggingSlotId = slotId;
    this.dragStartCenter = [...slotMesh.slot.pose.center_mm];
    this.dragStartYaw = slotMesh.slot.pose.yaw_deg;
    this.dragStartClientX = e.clientX;
    this.raycaster.ray.intersectPlane(this.groundPlane, this.dragStartWorld);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (!this.dragEnabled || !this.draggingSlotId) return;
    const slotMesh = this.slotMeshes.get(this.draggingSlotId);
    if (!slotMesh) return;

    let nextCenter: [number, number] = [...this.dragStartCenter];
    let nextYaw = this.dragStartYaw;

    if (e.shiftKey) {
      nextYaw = Math.round((this.dragStartYaw + (e.clientX - this.dragStartClientX) * 0.4) * 10) / 10;
    } else {
      this.raycaster.setFromCamera(this.getPointerNdc(e), this.camera);
      const hitPt = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.groundPlane, hitPt)) {
        nextCenter = [
          Math.round((this.dragStartCenter[0] + hitPt.x - this.dragStartWorld.x) * 10) / 10,
          Math.round((this.dragStartCenter[1] + hitPt.z - this.dragStartWorld.z) * 10) / 10,
        ];
      }
    }

    this.renderer.shadowMap.needsUpdate = true;
    slotMesh.syncSlot({
      ...slotMesh.slot,
      pose: { center_mm: nextCenter, yaw_deg: nextYaw },
      pose_drifted: true,
    });

    const now = performance.now();
    if (now - this.lastDragEmitMs > 40) {
      this.lastDragEmitMs = now;
      this.onPoseDragged?.(this.draggingSlotId, nextCenter, nextYaw);
    }
  };

  private handlePointerUp = (): void => {
    if (!this.draggingSlotId) return;
    const slotMesh = this.slotMeshes.get(this.draggingSlotId);
    if (slotMesh) {
      this.onPoseDragged?.(
        this.draggingSlotId,
        slotMesh.slot.pose.center_mm,
        slotMesh.slot.pose.yaw_deg
      );
    }
    this.draggingSlotId = null;
  };

  private animate = (): void => {
    this.rafId = requestAnimationFrame(this.animate);
    const now = performance.now();
    const dt = (now - this.lastFrameMs) / 1000;
    this.lastFrameMs = now;

    this.gantryBuilder.updateFans(dt);
    this.controls.update();
    // Restore the boom as soon as the operator orbits out of the overhead view.
    if (!this.gantryBuilder.sentry.visible && this.controls.getPolarAngle() > 0.1) {
      this.gantryBuilder.sentry.visible = true;
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.renderer.render(this.scene, this.camera);
    this.cameraRig?.renderTick(this.renderer, this.scene, this.latestGantry, now, this.gantryBuilder.mounts);
  };

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    const dom = this.renderer.domElement;
    dom.removeEventListener("pointerdown", this.handlePointerDown);
    window.removeEventListener("pointermove", this.handlePointerMove);
    window.removeEventListener("pointerup", this.handlePointerUp);
    this.cameraRig?.dispose();
    for (const mesh of this.slotMeshes.values()) mesh.dispose();
    this.controls.dispose();
    this.gantryBuilder.dispose();
    this.studio.dispose();
    this.renderer.dispose();
    dom.remove();
  }
}

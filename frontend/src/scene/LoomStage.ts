import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { GantryState, SlotState, WorkArea } from "../types/protocol";
import { GantryBuilder } from "./GantryBuilder";
import { PhoneSlotMesh } from "./PhoneSlotMesh";

export type PoseDraggedCallback = (slotId: string, centerMm: [number, number], yawDeg: number) => void;
export type SlotSelectedCallback = (slotId: string | null) => void;

export interface CameraRigHook {
  renderTick(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    gantry: GantryState,
    nowMs: number
  ): void;
  dispose(): void;
}

export class LoomStage {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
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
    this.camera = new THREE.PerspectiveCamera(45, width / height, 1, 4000);
    this.camera.position.set(200, 420, 560);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height);
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(200, 0, 200);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.update();

    // Soft light-mode studio lighting
    const hemi = new THREE.HemisphereLight(0xffffff, 0xe5e7eb, 1.1);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 0.7);
    dir.position.set(250, 500, 300);
    this.scene.add(dir);

    this.gantryBuilder = new GantryBuilder({ x_min: 0, x_max: 400, y_min: 0, y_max: 400 });
    this.scene.add(this.gantryBuilder.root);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);

    const dom = this.renderer.domElement;
    dom.addEventListener("pointerdown", this.handlePointerDown);
    window.addEventListener("pointermove", this.handlePointerMove);
    window.addEventListener("pointerup", this.handlePointerUp);

    this.animate();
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

  public setWorkArea(wa: WorkArea): void {
    this.scene.remove(this.gantryBuilder.root);
    this.gantryBuilder = new GantryBuilder(wa);
    this.scene.add(this.gantryBuilder.root);
  }

  public syncSlots(slots: SlotState[]): void {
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

  public applyStateTick(gantry: GantryState): void {
    this.latestGantry = gantry;
    this.gantryBuilder.updatePose(gantry.x_mm, gantry.y_mm, gantry.z_down);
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

  public setTopView(): void {
    this.camera.position.set(200, 620, 200.1);
    this.controls.target.set(200, 0, 200);
    this.controls.update();
  }

  public setIsometricView(): void {
    this.camera.position.set(480, 380, 520);
    this.controls.target.set(200, 20, 200);
    this.controls.update();
  }

  public resetView(): void {
    this.camera.position.set(200, 420, 560);
    this.controls.target.set(200, 0, 200);
    this.controls.update();
  }

  private handleResize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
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
    const dt = Math.min(0.05, (now - this.lastFrameMs) / 1000);
    this.lastFrameMs = now;

    this.gantryBuilder.updateFans(dt);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.cameraRig?.renderTick(this.renderer, this.scene, this.latestGantry, now);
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
    this.renderer.dispose();
    dom.remove();
  }
}

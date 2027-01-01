import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { cameraMounts, frameDimensions, type CameraMounts } from "./Frame";
import { Studio } from "./Studio";
import { stageSocket } from "../services/stageSocket";
import type { GantryState, SlotState, WorldInitMessage } from "../types/protocol";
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
export type SceneStatus =
  | { phase: "loading" | "ready" | "degraded" }
  | { phase: "error"; message: string };

interface Assembly {
  key: string;
  builder: GantryBuilder;
  cog: CogOverlayManager;
  pose: GantryState;
  activeSlot?: string | null;
}

const VIEW_DISTANCE = 1800;
const LOAD_TIMEOUT_MS = 30_000;

export class LoomStage {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 6000);
  private readonly studio: Studio;
  private view: StageView = "iso";
  private viewWidth = 1;
  private viewHeight = 1;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;

  private assembly?: Assembly;
  private loadTimer: number;
  private readonly slotMeshes = new Map<string, PhoneSlotMesh>();
  private readonly screenChannels = new Map<number, PhoneSlotMesh>();
  private readonly unsubscribeScreens: () => void;

  private cameraRig: CameraRigHook | null = null;
  private rafId = 0;

  constructor(container: HTMLElement, private readonly onStatus: (status: SceneStatus) => void) {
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
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);
    this.unsubscribeScreens = stageSocket.onScreenFrame((channel, jpeg) => {
      this.screenChannels.get(channel)?.applyScreenFrame(jpeg);
    });
    this.loadTimer = window.setTimeout(() => this.fail("等待机架状态超时，请检查舞台连接。"), LOAD_TIMEOUT_MS);
  }

  public setCameraRig(rig: CameraRigHook | null): void {
    this.cameraRig?.dispose();
    this.cameraRig = rig;
  }

  // Only a complete world_init may start a build. Ticks and slot changes can
  // update the assembly during loading, but cannot start rendering it.
  public applyWorld({ machine, cameras, gantry, slots }: WorldInitMessage): void {
    try {
      if (!Array.isArray(slots) || !Number.isFinite(gantry?.x_mm) || !Number.isFinite(gantry?.y_mm)) {
        throw new Error("Incomplete world_init");
      }
      const wa = machine.work_area_mm;
      const key = JSON.stringify([wa.x_min, wa.x_max, wa.y_min, wa.y_max, cameraMounts(wa, cameras)]);
      if (this.assembly?.key === key) {
        this.syncSlots(slots);
        this.applyStateTick(gantry);
        return;
      }
      this.releaseAssembly();
      this.onStatus({ phase: "loading" });
      this.loadTimer = window.setTimeout(() => this.fail("机架模型加载超时。"), LOAD_TIMEOUT_MS);
      const builder = new GantryBuilder(wa, cameras);
      const cog = new CogOverlayManager(builder, this.slotMeshes);
      this.assembly = { key, builder, cog, pose: gantry };
      this.scene.add(builder.root);
      this.studio.setArea(wa);
      this.syncSlots(slots);
      void this.loadHardware(this.assembly);
    } catch (error) {
      console.error("Invalid stage world", error);
      this.fail("无法应用机架状态。");
    }
  }

  private async loadHardware(assembly: Assembly): Promise<void> {
    try {
      const phase = await assembly.cog.load();
      if (this.assembly !== assembly) return;
      this.updateTool();
      this.setView("iso");
      this.renderer.shadowMap.needsUpdate = true;
      // Draw once behind the loading view. The shared render/capture loop
      // can only start after the final bounds, mounts and poses are in use.
      this.renderer.render(this.scene, this.camera);
      window.clearTimeout(this.loadTimer);
      this.onStatus({ phase });
      this.rafId = requestAnimationFrame(this.animate);
    } catch (error) {
      if (this.assembly !== assembly) return;
      console.error("Cog assembly failed", error);
      this.fail("机架装配失败，请检查 Cog 清单和模型文件。");
    }
  }

  private fail(message: string): void {
    this.releaseAssembly();
    this.onStatus({ phase: "error", message });
  }

  private releaseAssembly(): void {
    window.clearTimeout(this.loadTimer);
    cancelAnimationFrame(this.rafId);
    if (!this.assembly) return;
    const { builder, cog } = this.assembly;
    this.assembly = undefined;
    cog.dispose();
    builder.root.removeFromParent();
    builder.dispose();
    for (const mesh of this.slotMeshes.values()) mesh.dispose();
    this.slotMeshes.clear();
    this.screenChannels.clear();
  }

  public syncSlots(slots: SlotState[]): void {
    if (!this.assembly) return;
    this.renderer.shadowMap.needsUpdate = true;
    const incomingIds = new Set(slots.map((s) => s.slot_id));
    for (const [id, mesh] of this.slotMeshes.entries()) {
      if (!incomingIds.has(id)) {
        mesh.group.removeFromParent();
        mesh.dispose();
        this.slotMeshes.delete(id);
      }
    }
    this.screenChannels.clear();
    for (const slot of slots) {
      let mesh = this.slotMeshes.get(slot.slot_id);
      if (mesh) {
        mesh.syncSlot(slot);
      } else {
        mesh = new PhoneSlotMesh(slot);
        this.slotMeshes.set(slot.slot_id, mesh);
        this.scene.add(mesh.group);
      }
      if ((slot.adapter_type === "android_emulator" || slot.adapter_type === "magic_cloth") && slot.adapter_connected) {
        this.screenChannels.set(slot.slot_index, mesh);
      }
    }
    this.assembly.cog.sync();
    this.updateTool();
  }

  public applyStateTick(gantry: GantryState, activeSlot?: string | null): void {
    if (!this.assembly) return;
    const { pose } = this.assembly;
    const dx = gantry.x_mm - pose.x_mm;
    const dz = gantry.y_mm - pose.y_mm;
    if (this.view === "tool") {
      this.camera.position.x += dx;
      this.camera.position.z += dz;
      this.controls.target.x += dx;
      this.controls.target.z += dz;
    }
    if (dx || dz || gantry.z_down !== pose.z_down) {
      this.renderer.shadowMap.needsUpdate = true;
    }
    this.assembly.pose = gantry;
    this.assembly.activeSlot = activeSlot;
    this.updateTool();
  }

  private updateTool(): void {
    if (!this.assembly) return;
    const { builder, pose, activeSlot } = this.assembly;
    const height = activeSlot ? this.slotMeshes.get(activeSlot)?.screenHeight : undefined;
    builder.updatePose(pose.x_mm, pose.y_mm, pose.z_down, height);
  }

  public applyMockTouch(slotId: string, action: "down" | "move" | "up", u: number, v: number): void {
    this.slotMeshes.get(slotId)?.applyTouch(action, u, v);
  }

  public clearTrails(): void {
    this.assembly?.builder.clearTrails();
  }

  public setView(view: StageView): void {
    if (!this.assembly) return;
    const { builder, pose, cog } = this.assembly;
    this.view = view;
    const { cx, cz, left, right, front, back } = frameDimensions(builder.wa);
    const { x_mm, y_mm } = pose;
    const target = new THREE.Vector3(cx, 0, cz);
    const direction = new THREE.Vector3(1, 1, 1);
    const boom = new THREE.Box3().setFromObject(builder.sentry);
    // Section the orbit view at the edge of the inspection volume. The two
    // optical cameras always render the complete, unchanged assembly.
    this.camera.near = view === "tool" ? VIEW_DISTANCE - 210 : view === "top" ? VIEW_DISTANCE - 215 : 1;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
    this.camera.zoom = 1;
    if (view === "tool") {
      target.set(x_mm, 104, y_mm + 8);
      // A shallow sightline through the tray gap separates the four M3 posts.
      direction.set(1, 0.045, 0.61);
      this.viewWidth = 190;
      this.viewHeight = 208;
    } else if (view === "controller") {
      const rack = builder.root.getObjectByName("Open electronics")?.parent;
      if (rack) new THREE.Box3().setFromObject(rack).getCenter(target);
      else target.set(right - 100, -75, front - 84);
      direction.set(0.2, 0.39, 1);
      this.viewWidth = 300;
      this.viewHeight = 185;
    } else if (view === "wiring") {
      target.set(cx + 15, -50, cz + 10);
      direction.set(-0.28, -1, -1.07);
      this.viewWidth = right - left + 155;
      this.viewHeight = front - back + 120;
    } else if (view === "sentry") {
      const [x, z, height] = builder.mounts.position;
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
      const frame = cog.frameBounds;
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
    if (!this.assembly) return;
    this.rafId = requestAnimationFrame(this.animate);
    const now = performance.now();
    this.controls.update();
    if (this.view === "top" && this.camera.near > 1 && this.controls.getPolarAngle() > 0.1) {
      this.camera.near = 1;
      this.camera.updateProjectionMatrix();
    }
    this.renderer.render(this.scene, this.camera);
    this.cameraRig?.renderTick(this.renderer, this.scene, this.assembly.pose, now, this.assembly.builder.mounts);
  };

  public dispose(): void {
    this.unsubscribeScreens();
    this.releaseAssembly();
    this.resizeObserver.disconnect();
    const dom = this.renderer.domElement;
    this.cameraRig?.dispose();
    this.controls.dispose();
    this.studio.dispose();
    this.renderer.dispose();
    dom.remove();
  }
}

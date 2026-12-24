import * as THREE from "three";
import { stageSocket } from "../services/stageSocket";
import type { CameraConfig, GantryState } from "../types/protocol";
import type { CameraMounts } from "./Frame";
import type { CameraRigHook } from "./LoomStage";

const LINEAR_TO_SRGB_LUT = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const lin = i / 255;
  const srgb = lin <= 0.0031308 ? lin * 12.92 : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB_LUT[i] = Math.min(255, Math.max(0, Math.round(srgb * 255)));
}

export type PreviewFrameCallback = (camId: "sentry" | "hand", dataUrl: string) => void;

interface CameraStreamState {
  id: "sentry" | "hand";
  channelId: 0 | 1;
  camera: THREE.PerspectiveCamera;
  target: THREE.WebGLRenderTarget;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  pixelBuf: Uint8Array;
  image: ImageData;
  config: CameraConfig;
  lastCaptureMs: number;
  frameId: number;
  inFlight: boolean;
}

export class VirtualCameraRig implements CameraRigHook {
  private readonly streams: Record<"sentry" | "hand", CameraStreamState>;
  private onPreview: PreviewFrameCallback | null = null;
  private previewEnabled = false;
  private disposed = false;

  constructor(configs?: Record<string, CameraConfig>) {
    this.streams = {
      sentry: this.createStream("sentry", 0, configs?.sentry ?? {
        role: "overhead_sentry",
        resolution: [640, 360],
        fps: 10,
        fov_deg: 60,
        position_mm: [200, 200, 460],
        look_at_mm: [200, 200, 0],
        glare_enabled: false,
        noise_level: 0,
      }),
      hand: this.createStream("hand", 1, configs?.hand ?? {
        role: "eye_in_hand",
        resolution: [480, 270],
        fps: 15,
        fov_deg: 60,
        offset_from_head_mm: [0, 45.20386416120654, 78],
        glare_enabled: false,
        noise_level: 0,
      }),
    };
  }

  public setOnPreview(cb: PreviewFrameCallback | null): void {
    this.onPreview = cb;
  }

  public setPreviewEnabled(enabled: boolean): void {
    this.previewEnabled = enabled;
  }

  public updateConfigs(configs: Record<string, CameraConfig>): void {
    for (const id of ["sentry", "hand"] as const) {
      const cfg = configs[id];
      if (!cfg) continue;
      const s = this.streams[id];
      s.config = cfg;
      s.camera.fov = cfg.fov_deg;
      const [rw, rh] = cfg.resolution;
      if (s.canvas.width !== rw || s.canvas.height !== rh) {
        s.target.setSize(rw, rh);
        s.canvas.width = rw;
        s.canvas.height = rh;
        s.pixelBuf = new Uint8Array(rw * rh * 4);
        s.image = s.ctx.createImageData(rw, rh);
        s.camera.aspect = rw / Math.max(1, rh);
      }
      s.camera.updateProjectionMatrix();
    }
  }

  private createStream(
    id: "sentry" | "hand",
    channelId: 0 | 1,
    config: CameraConfig
  ): CameraStreamState {
    const [rw, rh] = config.resolution;
    const camera = new THREE.PerspectiveCamera(config.fov_deg, rw / Math.max(1, rh), 5, 2500);
    // Physical hardware including all cables shares layer 0. Only the
    // inspection overlays (traces, studio footprint) live on layer 1.
    camera.layers.set(0);
    // Critical: prevent gimbal lock and horizontal X mirroring when looking straight down
    camera.up.set(0, 0, -1);

    const target = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });
    const canvas = document.createElement("canvas");
    canvas.width = rw;
    canvas.height = rh;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to create 2D canvas for VirtualCameraRig");

    return {
      id,
      channelId,
      camera,
      target,
      canvas,
      ctx,
      pixelBuf: new Uint8Array(rw * rh * 4),
      image: ctx.createImageData(rw, rh),
      config,
      lastCaptureMs: 0,
      frameId: 0,
      inFlight: false,
    };
  }

  public renderTick(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    gantry: GantryState,
    nowMs: number,
    mounts: CameraMounts
  ): void {
    for (const id of ["sentry", "hand"] as const) {
      const s = this.streams[id];
      const intervalMs = 1000 / Math.max(1, s.config.fps);
      if (s.inFlight || nowMs - s.lastCaptureMs < intervalMs) continue;
      s.lastCaptureMs = nowMs;
      s.inFlight = true;
      void this.captureStream(renderer, scene, gantry, mounts, s)
        .catch(error => {
          if (!this.disposed) console.warn("Camera readback failed", error);
        })
        .finally(() => { s.inFlight = false; });
    }
  }

  private async captureStream(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    gantry: GantryState,
    mounts: CameraMounts,
    s: CameraStreamState
  ): Promise<void> {
    if (s.id === "sentry") {
      const { position: pos, target: look } = mounts;
      s.camera.position.set(pos[0], pos[2], pos[1]);
      s.camera.lookAt(look[0], look[2], look[1]);
    } else {
      const off = mounts.handOffset;
      s.camera.position.set(gantry.x_mm + off[0], off[2], gantry.y_mm + off[1]);
      s.camera.lookAt(gantry.x_mm, mounts.handTargetHeight, gantry.y_mm);
    }

    // Restore the main target immediately. The GPU can finish the copy in
    // parallel with the other camera and the next interactive frame.
    const tsMs = Date.now();
    const w = s.canvas.width, h = s.canvas.height;
    const { pixelBuf: src, image: imgData, config } = s;
    const prevTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(s.target);
      renderer.render(scene, s.camera);
    } finally {
      renderer.setRenderTarget(prevTarget);
    }
    await renderer.readRenderTargetPixelsAsync(s.target, 0, 0, w, h, src);
    if (this.disposed || s.config !== config) return;

    // Flip Y from WebGL bottom-left to Canvas top-left and apply Linear-to-sRGB LUT.
    const dst = imgData.data;
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const srcOff = (h - 1 - y) * rowBytes;
      const dstOff = y * rowBytes;
      for (let k = 0; k < rowBytes; k += 4) {
        const si = srcOff + k;
        const di = dstOff + k;
        dst[di] = LINEAR_TO_SRGB_LUT[src[si]];
        dst[di + 1] = LINEAR_TO_SRGB_LUT[src[si + 1]];
        dst[di + 2] = LINEAR_TO_SRGB_LUT[src[si + 2]];
        dst[di + 3] = src[si + 3];
      }
    }

    // Optional noise
    if (s.config.noise_level > 0) {
      const amp = s.config.noise_level * 60;
      for (let i = 0; i < dst.length; i += 4) {
        const n = (Math.random() - 0.5) * amp;
        dst[i] = Math.min(255, Math.max(0, dst[i] + n));
        dst[i + 1] = Math.min(255, Math.max(0, dst[i + 1] + n));
        dst[i + 2] = Math.min(255, Math.max(0, dst[i + 2] + n));
      }
    }
    s.ctx.putImageData(imgData, 0, 0);

    // Optional glare highlight
    if (s.config.glare_enabled) {
      const grad = s.ctx.createLinearGradient(0, 0, w * 0.7, h * 0.7);
      grad.addColorStop(0, "rgba(255,255,255,0.45)");
      grad.addColorStop(0.5, "rgba(255,255,255,0.08)");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      s.ctx.fillStyle = grad;
      s.ctx.fillRect(0, 0, w, h);
    }

    const blob = await new Promise<Blob | null>(resolve => s.canvas.toBlob(resolve, "image/jpeg", 0.88));
    if (!blob) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (this.disposed || s.config !== config) return;
    stageSocket.sendCameraFrame(s.channelId, ++s.frameId, tsMs, bytes, gantry.z_down ? 1 : 0);
    if (this.previewEnabled && this.onPreview) {
      this.onPreview(s.id, URL.createObjectURL(blob));
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.streams.sentry.target.dispose();
    this.streams.hand.target.dispose();
  }
}

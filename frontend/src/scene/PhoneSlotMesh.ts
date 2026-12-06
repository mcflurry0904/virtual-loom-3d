import * as THREE from "three";
import type { MockMode, SlotState } from "../types/protocol";

export class PhoneSlotMesh {
  public readonly group = new THREE.Group();
  public slot: SlotState;

  private readonly bodyMat: THREE.MeshStandardMaterial;
  private readonly outlineMat: THREE.LineBasicMaterial;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;

  private tapCount = 0;
  private scrollY = 0;
  private activePointer: [number, number] | null = null;
  private strokes: [number, number][][] = [];
  private selected = false;

  constructor(slot: SlotState) {
    this.slot = slot;
    const [w, h, t] = slot.physical_size_mm;

    this.bodyMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.7,
      metalness: 0.1,
    });
    const bodyGeo = new THREE.BoxGeometry(w, t, h);
    const bodyMesh = new THREE.Mesh(bodyGeo, this.bodyMat);
    bodyMesh.userData.slotId = slot.slot_id;
    this.group.add(bodyMesh);

    this.outlineMat = new THREE.LineBasicMaterial({ color: 0x475569 });
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(bodyGeo), this.outlineMat);
    this.group.add(outline);

    this.canvas = document.createElement("canvas");
    this.canvas.width = 360;
    this.canvas.height = 800;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to acquire 2D canvas context");
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;

    const screenGeo = new THREE.PlaneGeometry(w - 4, h - 6);
    screenGeo.rotateX(-Math.PI / 2);
    const screenMat = new THREE.MeshBasicMaterial({ map: this.texture });
    const screenMesh = new THREE.Mesh(screenGeo, screenMat);
    screenMesh.position.y = t / 2 + 0.15;
    screenMesh.userData.slotId = slot.slot_id;
    this.group.add(screenMesh);

    this.syncSlot(slot);
    this.redrawScreen();
  }

  public syncSlot(slot: SlotState): void {
    this.slot = slot;
    const [, , t] = slot.physical_size_mm;
    this.group.position.set(slot.pose.center_mm[0], t / 2, slot.pose.center_mm[1]);
    // Clockwise yaw_deg in Y-down plane -> negative rotation around +Y_3d
    this.group.rotation.y = -THREE.MathUtils.degToRad(slot.pose.yaw_deg);
    this.updateOutlineColor();
    this.redrawScreen();
  }

  public setSelected(selected: boolean): void {
    this.selected = selected;
    this.updateOutlineColor();
  }

  private updateOutlineColor(): void {
    if (this.selected) {
      this.outlineMat.color.setHex(0x2563eb);
    } else if (this.slot.pose_drifted) {
      this.outlineMat.color.setHex(0xd97706);
    } else {
      this.outlineMat.color.setHex(0x475569);
    }
  }

  public setMockMode(mode: MockMode): void {
    this.slot = { ...this.slot, mock_mode: mode };
    this.redrawScreen();
  }

  public applyTouch(action: "down" | "move" | "up", u: number, v: number): void {
    if (action === "down") {
      this.activePointer = [u, v];
      this.strokes.push([[u, v]]);
      if (this.strokes.length > 20) this.strokes.shift();
    } else if (action === "move") {
      if (this.activePointer && this.slot.mock_mode === "feed_scroll") {
        this.scrollY = Math.max(0, this.scrollY - (v - this.activePointer[1]));
      }
      this.activePointer = [u, v];
      const cur = this.strokes[this.strokes.length - 1];
      if (cur) {
        cur.push([u, v]);
        if (cur.length > 50) cur.shift();
      } else {
        this.strokes.push([[u, v]]);
      }
    } else if (action === "up") {
      this.tapCount += 1;
      this.activePointer = null;
    }
    this.redrawScreen();
  }

  private redrawScreen(): void {
    const { ctx, canvas } = this;
    const cw = canvas.width;
    const ch = canvas.height;
    const [rw, rh] = this.slot.screen_resolution;
    const sx = cw / Math.max(1, rw);
    const sy = ch / Math.max(1, rh);

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, cw, ch);

    if (this.slot.mock_mode === "target_grid") {
      ctx.strokeStyle = "#E5E7EB";
      ctx.lineWidth = 1.5;
      for (let i = 1; i < 3; i++) {
        const x = (cw * i) / 3;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, ch);
        ctx.stroke();
      }
      for (let j = 1; j < 5; j++) {
        const y = (ch * j) / 5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(cw, y);
        ctx.stroke();
      }
      ctx.strokeStyle = "#CBD5E1";
      ctx.beginPath();
      ctx.arc(cw / 2, ch / 2, 48, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const offset = (this.scrollY * sy) % 160;
      for (let i = 0; i < 6; i++) {
        const y0 = 36 + i * 140 - offset;
        ctx.fillStyle = "#F9FAFB";
        ctx.strokeStyle = "#E5E7EB";
        ctx.fillRect(16, y0, cw - 32, 120);
        ctx.strokeRect(16, y0, cw - 32, 120);
        ctx.fillStyle = "#111827";
        ctx.font = "14px sans-serif";
        ctx.fillText(`Feed Card #${i + 1}`, 28, y0 + 28);
      }
    }

    // Blue swipe paths
    ctx.strokeStyle = "#2563EB";
    ctx.lineWidth = 4;
    for (const s of this.strokes) {
      if (s.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(s[0][0] * sx, s[0][1] * sy);
      for (let i = 1; i < s.length; i++) {
        ctx.lineTo(s[i][0] * sx, s[i][1] * sy);
      }
      ctx.stroke();
    }

    // Red active touch dot
    if (this.activePointer) {
      ctx.fillStyle = "#DC2626";
      ctx.beginPath();
      ctx.arc(this.activePointer[0] * sx, this.activePointer[1] * sy, 10, 0, Math.PI * 2);
      ctx.fill();
    }

    // Header label
    ctx.fillStyle = "#111827";
    ctx.font = "bold 14px monospace";
    ctx.fillText(`${this.slot.slot_id} | taps:${this.tapCount}`, 12, 22);

    this.texture.needsUpdate = true;
  }

  public dispose(): void {
    this.texture.dispose();
    this.bodyMat.dispose();
    this.outlineMat.dispose();
  }
}

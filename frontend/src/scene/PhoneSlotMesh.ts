import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { SlotState } from "../types/protocol";

function roundedRect(w: number, h: number, radius: number, cx = 0, cy = 0): THREE.Shape {
  const shape = new THREE.Shape();
  const x = w / 2 - radius;
  const y = h / 2 - radius;
  shape.absarc(cx + x, cy + y, radius, 0, Math.PI / 2);
  shape.absarc(cx - x, cy + y, radius, Math.PI / 2, Math.PI);
  shape.absarc(cx - x, cy - y, radius, Math.PI, Math.PI * 1.5);
  shape.absarc(cx + x, cy - y, radius, Math.PI * 1.5, Math.PI * 2);
  shape.closePath();
  return shape;
}

function buildPhone(slot: SlotState) {
  const [w, h, t] = slot.physical_size_mm;
  const [bt, br, bb, bl] = slot.bezel_mm;
  const radius = slot.corner_radius_mm;
  const scale = Math.min(1, w / 64, h / 100, t / 5);
  const top = t / 2;
  const parts: THREE.BufferGeometry[] = [];

  function part(shape: THREE.Shape, color: THREE.ColorRepresentation, depth = 0, bevel = 0) {
    const geometry = depth > 0
      ? new THREE.ExtrudeGeometry(shape, {
          depth: depth - 2 * bevel,
          bevelEnabled: bevel > 0,
          bevelSize: bevel,
          bevelThickness: bevel,
          bevelSegments: 2,
          curveSegments: 5,
        }).translate(0, 0, bevel)
      : new THREE.ShapeGeometry(shape, 4).toNonIndexed();
    const count = geometry.attributes.position.count;
    const colors = new Float32Array(count * 3);
    const tint = new THREE.Color(color);
    for (let i = 0; i < count; i++) tint.toArray(colors, i * 3);
    geometry.deleteAttribute("uv");
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    parts.push(geometry);
    return geometry;
  }

  // The shell includes a satin back, machined rim, polished edge and glass gasket.
  function layer(base: number, end: number, inset: number, bevel: number, color: THREE.ColorRepresentation) {
    const margin = (inset + bevel) * scale;
    const shell = roundedRect(w - 2 * margin, h - 2 * margin, Math.max(0.1, radius - margin));
    part(shell, color, end - base, bevel * scale).rotateX(-Math.PI / 2).translate(0, base, 0);
  }
  layer(-top, -top + 0.8 * scale, 0.65, 0.35, slot.finish);
  layer(-top + 0.8 * scale, top - 1.1 * scale, 0, 0.55, slot.finish);
  layer(top - 1.1 * scale, top - 0.78 * scale, 0.1, 0.14, 0xb1bfce);
  layer(top - 0.78 * scale, top - 0.06 * scale, 0.28, 0.29, 0x111923);

  // Flush volume / power keys and antenna breaks on the long edges.
  for (const side of [-1, 1]) {
    // Reference keys to the bottom stop, clear of both vise pad pairs.
    for (const distance of side < 0 ? [82, 94] : [78]) {
      const key = roundedRect((side < 0 ? 8 : 13) * scale, 1.9 * scale, 0.87 * scale);
      part(key, 0xa6b3bf, 0.35 * scale, 0.14 * scale)
        .rotateY(side * Math.PI / 2)
        .translate(side * (w / 2), 0, h / 2 - distance * scale);
    }
    for (const distance of [30, 106]) {
      part(roundedRect(1.1 * scale, t - 3 * scale, 0.1 * scale), 0x2a3443)
        .rotateY(side * Math.PI / 2)
        .translate(side * (w / 2 + 0.01 * scale), -0.15 * scale, h / 2 - distance * scale);
    }
  }

  // Bottom connector, contact tongue and two arrays of acoustic ports.
  const front = h / 2;
  part(roundedRect(10 * scale, 3.6 * scale, 1.7 * scale), 0xb3c1cf, 0.14 * scale)
    .translate(0, 0, front - 0.12 * scale);
  part(roundedRect(9 * scale, 2.9 * scale, 1.4 * scale), 0x090f17)
    .translate(0, 0, front + 0.03 * scale);
  part(roundedRect(6 * scale, 0.6 * scale, 0.25 * scale), 0x8b98a8).translate(0, 0, front + 0.05 * scale);
  for (const side of [-1, 1]) {
    // Leave the two bottom stop pads clear (14 mm in from either side).
    for (let i = 0; i < 4; i++) {
      const hole = new THREE.Shape();
      hole.absarc(0, 0, 0.77 * scale, 0, Math.PI * 2);
      part(hole, 0x0a1019).translate(side * (9 + 2.5 * i) * scale, 0, front + 0.03 * scale);
    }
  }

  // Local +Y on the glass maps to machine -Y after the X rotation.
  const dw = w - bl - br, dh = h - bt - bb;
  const dx = (bl - br) / 2, dy = (bb - bt) / 2;
  const aperture = roundedRect(dw, dh, Math.max(0.4, radius - Math.min(bt, bl, br, bb)), dx, dy);
  const mask = (shape: THREE.Shape, color: number, height = top - 0.03) =>
    part(shape, color).rotateX(-Math.PI / 2).translate(0, height, 0);
  const sensorY = h / 2 - bt - 4.5;
  const lens = (x: number, y: number, height?: number) => {
    const shape = new THREE.Shape();
    shape.absarc(x, y, 1.1, 0, 2 * Math.PI);
    mask(shape, 0x345a7d, height);
  };
  switch (slot.cutout) {
    case "pill":
      aperture.holes.push(roundedRect(21, 4.6, 2.3, 0, sensorY));
      mask(roundedRect(9, 0.8, 0.4, -2, sensorY), 0x374151);
      lens(7, sensorY);
      break;
    case "punch_hole": {
      const hole = new THREE.Path();
      hole.absarc(0, sensorY, 1.95, 0, Math.PI * 2);
      aperture.holes.push(hole);
      lens(0, sensorY);
      break;
    }
    case "waterdrop": {
      const edge = h / 2 - bt;
      const drop = new THREE.Path();
      drop.moveTo(-6, edge - 0.01);
      drop.bezierCurveTo(-3, edge - 0.01, -3.6, edge - 5.4, 0, edge - 5.4);
      drop.bezierCurveTo(3.6, edge - 5.4, 3, edge - 0.01, 6, edge - 0.01);
      drop.closePath();
      aperture.holes.push(drop);
      lens(0, edge - 2.6);
      break;
    }
    case "none": {
      const y = (h - bt) / 2;
      mask(roundedRect(12, 1.2, 0.6, 0, y), 0x57616c);
      lens(-12, y);
      for (const r of [4.8, 4.35]) {
        const circle = new THREE.Shape();
        circle.absarc(0, (bb - h) / 2, r, 0, Math.PI * 2);
        mask(circle, r > 4.5 ? 0x85909e : 0x202938, r > 4.5 ? top - 0.04 : top - 0.02);
      }
    }
  }

  const body = mergeGeometries(parts);
  for (const part of parts) part.dispose();

  // Map the complete canvas to the calibrated display, including asymmetric bezels.
  const screen = new THREE.ShapeGeometry(aperture, 8);
  const { position, uv } = screen.attributes;
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i, 0.5 + (position.getX(i) - dx) / dw, 0.5 + (position.getY(i) - dy) / dh);
  }
  screen.rotateX(-Math.PI / 2).translate(0, top, 0);
  return { body, screen };
}

/** A soft studio strip reflected in the glass, visible only in the orbit view. */
function glassSheen() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: `
      varying vec2 vUV;
      varying vec3 vView;
      void main() {
        vUV = uv;
        vec4 world = modelMatrix * vec4(position, 1.0);
        vView = (cameraPosition - world.xyz) * mat3(modelMatrix);
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      varying vec2 vUV;
      varying vec3 vView;
      void main() {
        vec3 view = normalize(vView);
        float d = vUV.y - vUV.x * 1.35 + view.x * 0.25;
        float strip = smoothstep(-0.14, -0.10, d) - smoothstep(0.06, 0.10, d);
        float grazing = 1.0 - max(0.0, view.y);
        gl_FragColor = vec4(vec3(1.0), strip * (0.015 + 0.025 * grazing));
        #include <colorspace_fragment>
      }
    `,
  });
}

export class PhoneSlotMesh {
  public readonly group = new THREE.Group();
  public slot: SlotState;

  private readonly canvas = document.createElement("canvas");
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture = new THREE.CanvasTexture(this.canvas);
  private readonly bodyMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly screenMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly sheenMesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private tapCount = 0;
  private scrollY = 0;
  private activePointer: [number, number] | null = null;
  private strokes: [number, number][][] = [];
  private screenGeneration = 0;
  private decoding = false;
  private pendingFrame?: Uint8Array<ArrayBuffer>;

  constructor(slot: SlotState) {
    this.slot = slot;
    this.sizeCanvas();
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to acquire 2D canvas context");
    this.ctx = ctx;
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.flipY = true; // Canvas row 0 is at the top of the display (UV v=1).
    this.texture.anisotropy = 8;

    const { body, screen } = buildPhone(slot);
    this.bodyMesh = new THREE.Mesh(body, new THREE.MeshStandardMaterial({
      vertexColors: true, metalness: 0.43, roughness: 0.35,
    }));
    this.bodyMesh.castShadow = this.bodyMesh.receiveShadow = true;
    this.screenMesh = new THREE.Mesh(screen, new THREE.MeshBasicMaterial({
      map: this.texture, toneMapped: true,
    }));
    this.sheenMesh = new THREE.Mesh(screen, glassSheen());
    this.sheenMesh.position.y = 0.03;
    this.sheenMesh.layers.set(1);
    this.screenMesh.name = "Active display";
    this.bodyMesh.name = "Phone housing";
    this.group.add(this.bodyMesh, this.screenMesh, this.sheenMesh);
    this.group.name = slot.slot_id;
    this.syncSlot(slot);
    this.redrawScreen();
  }

  private isExternalScreen(adapterType = this.slot.adapter_type): boolean {
    return adapterType === "android_emulator" || adapterType === "magic_cloth";
  }

  private sizeCanvas(): void {
    const [width, height] = this.slot.screen_resolution;
    this.canvas.width = this.isExternalScreen() ? 540 : 420;
    this.canvas.height = Math.round(this.canvas.width * height / width);
  }

  public syncSlot(slot: SlotState): void {
    const prev = this.slot;
    const changed = prev.profile_id !== slot.profile_id || prev.finish !== slot.finish ||
      prev.corner_radius_mm !== slot.corner_radius_mm || prev.cutout !== slot.cutout ||
      prev.bezel_mm.some((v, i) => v !== slot.bezel_mm[i]) ||
      prev.physical_size_mm.some((v, i) => v !== slot.physical_size_mm[i]);
    this.slot = slot;
    if (changed) {
      const { body, screen } = buildPhone(slot);
      this.disposeGeometry();
      this.bodyMesh.geometry = body;
      this.screenMesh.geometry = this.sheenMesh.geometry = screen;
    }
    const external = this.isExternalScreen(slot.adapter_type);
    const cloth = slot.adapter_type === "magic_cloth";
    const sourceChanged = prev.adapter_type !== slot.adapter_type || (external && (
      prev.adapter_target !== slot.adapter_target || prev.adb_serial !== slot.adb_serial ||
      prev.slot_index !== slot.slot_index || (cloth ? (!slot.adapter_connected && prev.adapter_connected) : prev.adapter_connected !== slot.adapter_connected)
    ));
    const sizeChanged = prev.screen_resolution.some((v, i) => v !== slot.screen_resolution[i]);
    if (sourceChanged || (!external && (changed || sizeChanged))) {
      this.invalidateFrames();
      this.activePointer = null;
      this.strokes = [];
      this.tapCount = this.scrollY = 0;
      this.texture.dispose(); // Resolutions may change the GPU texture dimensions.
      this.sizeCanvas();
      this.redrawScreen();
    } else if (!external && prev.mock_mode !== slot.mock_mode) this.redrawScreen();
    const [x, z] = slot.pose.center_mm;
    this.group.position.set(x, (slot.station_mm ? 4.5 : 0) + slot.physical_size_mm[2] / 2, z);
    this.group.rotation.y = -THREE.MathUtils.degToRad(slot.pose.yaw_deg);
  }

  public get screenHeight(): number {
    return this.group.position.y + this.slot.physical_size_mm[2] / 2;
  }

  private invalidateFrames(): void {
    this.screenGeneration++;
    this.pendingFrame = undefined;
  }

  // Serialize decodes, retaining only the latest waiting frame if the GPU is busy.
  public async applyScreenFrame(jpeg: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!this.isExternalScreen() || !this.slot.adapter_connected) return;
    this.pendingFrame = jpeg;
    if (this.decoding) return;
    this.decoding = true;
    while (this.pendingFrame) {
      const generation = this.screenGeneration;
      const blob = new Blob([this.pendingFrame], { type: "image/jpeg" });
      this.pendingFrame = undefined;
      let bitmap: ImageBitmap | undefined;
      try {
        bitmap = await createImageBitmap(blob);
        if (generation !== this.screenGeneration) continue;
        // Keep the decoded pixels intact. The calibrated screen UVs cover the
        // full Android display, just like the normalized touch coordinates.
        if (this.canvas.width !== bitmap.width || this.canvas.height !== bitmap.height) {
          this.texture.dispose();
          this.canvas.width = bitmap.width;
          this.canvas.height = bitmap.height;
        }
        this.ctx.drawImage(bitmap, 0, 0);
        this.texture.needsUpdate = true;
      } catch (error) {
        console.warn("Skipping invalid Android screen frame", error);
      } finally {
        bitmap?.close();
      }
    }
    this.decoding = false;
  }

  public applyTouch(action: "down" | "move" | "up", u: number, v: number): void {
    if (this.isExternalScreen()) return;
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

    ctx.lineWidth = 2;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, cw, ch);
    if (this.isExternalScreen()) {
      ctx.fillStyle = "#61728B";
      ctx.font = "24px sans-serif";
      ctx.textAlign = "center";
      const label = this.slot.adapter_type === "magic_cloth" ? "等待 Magic Cloth 画面接入…" : "等待 Android 画面接入…";
      ctx.fillText(label, cw / 2, ch / 2, cw - 48);
      this.texture.needsUpdate = true;
      return;
    }
    if (this.slot.mock_mode === "target_grid") {
      ctx.strokeStyle = "#CBD5E1";
      ctx.beginPath();
      for (let i = 1; i < 3; i++) {
        const x = (cw * i) / 3;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, ch);
      }
      for (let j = 1; j < 5; j++) {
        const y = (ch * j) / 5;
        ctx.moveTo(0, y);
        ctx.lineTo(cw, y);
      }
      ctx.stroke();

      ctx.save();
      ctx.translate(cw / 2, ch / 2);
      ctx.strokeStyle = "#6E859E";
      ctx.beginPath();
      ctx.arc(0, 0, 40, 0, Math.PI * 2);
      ctx.moveTo(-51, 0);
      ctx.lineTo(51, 0);
      ctx.moveTo(0, -51);
      ctx.lineTo(0, 51);
      ctx.stroke();
      ctx.restore();
    } else {
      const offset = this.scrollY * sy;
      for (let i = 0; i < 7; i++) {
        const y0 = 76 + i * 140 - (offset % 140);
        ctx.fillStyle = "#F1F5F9";
        ctx.strokeStyle = "#94A3B8";
        ctx.beginPath();
        ctx.roundRect(24, y0, cw - 48, 120, 14);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#1E293B";
        ctx.font = "bold 16px sans-serif";
        ctx.fillText(`Feed Card #${i + 1 + Math.floor(offset / 140)}`, 42, y0 + 36);
      }
    }

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, cw, 84);
    ctx.fillStyle = "#334155";
    ctx.font = "bold 16px monospace";
    ctx.fillText(this.slot.slot_id, 26, 77, 178);
    ctx.fillStyle = "#61728B";
    ctx.font = "15px monospace";
    ctx.textAlign = "right";
    ctx.fillText(`taps ${this.tapCount}`, cw - 26, 77);
    ctx.textAlign = "left";

    ctx.strokeStyle = "#2563EB";
    ctx.lineWidth = 4;
    ctx.lineJoin = ctx.lineCap = "round";
    for (const stroke of this.strokes) {
      if (stroke.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(stroke[0][0] * sx, stroke[0][1] * sy);
      for (let i = 1; i < stroke.length; i++) {
        ctx.lineTo(stroke[i][0] * sx, stroke[i][1] * sy);
      }
      ctx.stroke();
    }
    if (this.activePointer) {
      ctx.fillStyle = "#DC2626";
      ctx.beginPath();
      ctx.arc(this.activePointer[0] * sx, this.activePointer[1] * sy, 10, 0, Math.PI * 2);
      ctx.fill();
    }
    this.texture.needsUpdate = true;
  }

  private disposeGeometry(): void {
    this.bodyMesh.geometry.dispose();
    this.screenMesh.geometry.dispose();
  }

  public dispose(): void {
    this.invalidateFrames();
    this.disposeGeometry();
    this.texture.dispose();
    this.bodyMesh.material.dispose();
    this.screenMesh.material.dispose();
    this.sheenMesh.material.dispose();
  }
}

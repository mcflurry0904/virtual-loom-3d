import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { MockMode, SlotState } from "../types/protocol";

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

/** Keep the complete mechanical assembly in one draw call per movable phone. */
function buildPhone([w, h, t]: SlotState["physical_size_mm"]) {
  const scale = Math.min(1, w / 64, h / 100, t / 5);
  const top = t / 2;
  const parts: THREE.BufferGeometry[] = [];

  function part(shape: THREE.Shape, color: number, depth = 0, bevel = 0) {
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
  function layer(base: number, end: number, inset: number, bevel: number, color: number) {
    const margin = (inset + bevel) * scale;
    const shell = roundedRect(w - 2 * margin, h - 2 * margin, 9 * scale - margin);
    part(shell, color, end - base, bevel * scale).rotateX(-Math.PI / 2).translate(0, base, 0);
  }
  layer(-top, -top + 0.8 * scale, 0.65, 0.35, 0x253040);
  layer(-top + 0.8 * scale, top - 1.1 * scale, 0.35, 0.55, 0x55677b);
  layer(top - 1.1 * scale, top - 0.78 * scale, 0.32, 0.14, 0xb1bfce);
  layer(top - 0.78 * scale, top - 0.16 * scale, 0.54, 0.29, 0x111923);

  // Flush volume / power keys and antenna breaks on the long edges.
  for (const side of [-1, 1]) {
    for (const z of side < 0 ? [-0.23, -0.14] : [-0.09]) {
      const key = roundedRect((side < 0 ? 8 : 13) * scale, 1.9 * scale, 0.87 * scale);
      part(key, 0xa6b3bf, 0.35 * scale, 0.14 * scale)
        .rotateY(side * Math.PI / 2)
        .translate(side * (w / 2 - 0.35 * scale), 0, z * h);
    }
    for (const end of [-1, 1]) {
      part(roundedRect(1.1 * scale, t - 3 * scale, 0.1 * scale), 0x2a3443)
        .rotateY(side * Math.PI / 2)
        .translate(side * (w / 2 - 0.2 * scale), -0.15 * scale, end * h * 0.39);
    }
  }

  // Bottom connector, contact tongue and two arrays of acoustic ports.
  const front = h / 2;
  part(roundedRect(10 * scale, 3.6 * scale, 1.7 * scale), 0xb3c1cf, 0.14 * scale)
    .translate(0, 0, front - 0.35 * scale);
  part(roundedRect(9 * scale, 2.9 * scale, 1.4 * scale), 0x090f17)
    .translate(0, 0, front - 0.1 * scale);
  part(roundedRect(6 * scale, 0.6 * scale, 0.25 * scale), 0x8b98a8).translate(0, 0, front);
  for (const side of [-1, 1]) {
    for (let i = 0; i < 6; i++) {
      const hole = new THREE.Shape();
      hole.absarc(0, 0, 0.77 * scale, 0, Math.PI * 2);
      part(hole, 0x0a1019).translate(side * (10 + 2.6 * i) * scale, 0, front - 0.1 * scale);
    }
  }

  const aperture = roundedRect(w - 4 * scale, h - 4 * scale, 7 * scale);
  const sensorY = h / 2 - 5.8 * scale;
  const cutout = roundedRect(21 * scale, 4.6 * scale, 2.3 * scale, 0, sensorY);
  aperture.holes.push(cutout);
  part(roundedRect(10 * scale, 0.95 * scale, 0.45 * scale), 0x687687)
    .rotateX(-Math.PI / 2)
    .translate(-2 * scale, top, -sensorY);
  const lens = new THREE.Shape();
  lens.absarc(0, 0, 1.36 * scale, 0, Math.PI * 2);
  part(lens, 0x345a7d).rotateX(-Math.PI / 2).translate(6.7 * scale, top, -sensorY);

  const body = mergeGeometries(parts);
  for (const part of parts) part.dispose();

  // The gateway maps pixels over the full physical rectangle. Crop to the bezel
  // with UVs in that coordinate system so taps stay under the tip even near edges.
  const screen = new THREE.ShapeGeometry(aperture, 8);
  const { position, uv } = screen.attributes;
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i, 0.5 + position.getX(i) / w, 0.5 + position.getY(i) / h);
  }
  screen.rotateX(-Math.PI / 2).translate(0, top, 0);
  const perimeter = roundedRect(w, h, 9 * scale).getPoints(8);
  const outline = new THREE.BufferGeometry().setFromPoints(perimeter)
    .rotateX(-Math.PI / 2).translate(0, top, 0);
  return { body, screen, outline };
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
        float strip = smoothstep(-0.18, -0.15, d) - smoothstep(0.09, 0.12, d);
        float grazing = 1.0 - max(0.0, view.y);
        vec3 tint = mix(vec3(0.38, 0.62, 0.86), vec3(1.0), strip);
        gl_FragColor = vec4(tint, 0.20 + 0.46 * grazing);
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
  private readonly outlineMesh: THREE.LineLoop<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private builtSizeMm: [number, number, number];
  private tapCount = 0;
  private scrollY = 0;
  private activePointer: [number, number] | null = null;
  private strokes: [number, number][][] = [];
  private selected = false;

  constructor(slot: SlotState) {
    this.slot = slot;
    this.builtSizeMm = [...slot.physical_size_mm];
    this.canvas.width = 360;
    this.canvas.height = 800;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to acquire 2D canvas context");
    this.ctx = ctx;
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;

    const { body, screen, outline } = buildPhone(this.builtSizeMm);
    this.bodyMesh = new THREE.Mesh(body, new THREE.MeshStandardMaterial({
      vertexColors: true, metalness: 0.43, roughness: 0.35,
    }));
    this.bodyMesh.castShadow = this.bodyMesh.receiveShadow = true;
    this.screenMesh = new THREE.Mesh(screen, new THREE.MeshBasicMaterial({
      map: this.texture, toneMapped: false,
    }));
    this.sheenMesh = new THREE.Mesh(screen, glassSheen());
    this.outlineMesh = new THREE.LineLoop(outline, new THREE.LineBasicMaterial());
    // Keep selection and cosmetic reflection out of the calibrated camera streams.
    this.sheenMesh.layers.set(1);
    this.outlineMesh.layers.set(1);
    this.group.add(this.bodyMesh, this.screenMesh, this.sheenMesh, this.outlineMesh);
    this.group.name = slot.slot_id;
    for (const mesh of this.group.children) mesh.userData.slotId = slot.slot_id;

    this.syncSlot(slot);
    this.redrawScreen();
  }

  public syncSlot(slot: SlotState): void {
    const refresh = this.slot.mock_mode !== slot.mock_mode ||
      this.slot.screen_resolution.some((value, i) => value !== slot.screen_resolution[i]);
    this.slot = slot;
    if (this.builtSizeMm.some((value, i) => value !== slot.physical_size_mm[i])) {
      this.builtSizeMm = [...slot.physical_size_mm];
      const { body, screen, outline } = buildPhone(this.builtSizeMm);
      this.disposeGeometry();
      this.bodyMesh.geometry = body;
      this.screenMesh.geometry = this.sheenMesh.geometry = screen;
      this.outlineMesh.geometry = outline;
    }
    this.group.position.set(slot.pose.center_mm[0], this.builtSizeMm[2] / 2, slot.pose.center_mm[1]);
    this.group.rotation.y = -THREE.MathUtils.degToRad(slot.pose.yaw_deg);
    this.updateOutline();
    if (refresh) this.redrawScreen();
  }

  public setSelected(selected: boolean): void {
    this.selected = selected;
    this.updateOutline();
  }

  private updateOutline(): void {
    this.outlineMesh.visible = this.selected || this.slot.pose_drifted;
    this.outlineMesh.material.color.setHex(this.selected ? 0x2563eb : 0xd97706);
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

    ctx.lineWidth = 2;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, cw, ch);
    if (this.slot.mock_mode === "target_grid") {
      ctx.strokeStyle = "#DCE4EC";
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
      ctx.strokeStyle = "#8FA6BB";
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
        ctx.fillStyle = "#F7F9FC";
        ctx.strokeStyle = "#DCE4EC";
        ctx.beginPath();
        ctx.roundRect(24, y0, cw - 48, 120, 14);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#334155";
        ctx.font = "bold 16px sans-serif";
        ctx.fillText(`Feed Card #${i + 1 + Math.floor(offset / 140)}`, 42, y0 + 36);
      }
    }

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, cw, 69);
    ctx.fillStyle = "#334155";
    ctx.font = "bold 16px monospace";
    ctx.fillText(this.slot.slot_id, 26, 61, 178);
    ctx.fillStyle = "#61728B";
    ctx.font = "15px monospace";
    ctx.textAlign = "right";
    ctx.fillText(`taps ${this.tapCount}`, cw - 26, 61);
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
    this.outlineMesh.geometry.dispose();
    this.screenMesh.geometry.dispose();
  }

  public dispose(): void {
    this.disposeGeometry();
    this.texture.dispose();
    this.bodyMesh.material.dispose();
    this.outlineMesh.material.dispose();
    this.screenMesh.material.dispose();
    this.sheenMesh.material.dispose();
  }
}

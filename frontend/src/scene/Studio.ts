import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { WorkArea } from "../types/protocol";
import { frameDimensions } from "./Frame";

export class Studio {
  private readonly key = new THREE.DirectionalLight(0xfffcf5, 1.55);
  private readonly floor = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({
      transparent: true, depthWrite: false, toneMapped: false, opacity: 0.8,
    })
  );
  private readonly environment: THREE.WebGLRenderTarget;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
    // An offline studio environment gives the machined metal broad highlights.
    const pmrem = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    this.environment = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    scene.environment = this.environment.texture;
    scene.environmentIntensity = 0.7;
    scene.environmentRotation.set(0.18, 0.3, -0.26);
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.07;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    this.key.castShadow = true;
    const shadow = this.key.shadow;
    shadow.mapSize.set(2048, 2048);
    shadow.normalBias = 0.25;
    shadow.bias = -0.00018;
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.layers.set(1);
    // Neutral bounce from the white bench separates black wiring from
    // the underside of the matte acrylic without specular glare on top.
    const bounce = new THREE.DirectionalLight(0xf4f7ff, 1.15);
    bounce.position.set(-0.55, -1, 0.35);
    scene.add(this.floor, bounce, this.key, this.key.target, new THREE.HemisphereLight(0xffffff, 0xe5e7eb, 1.1));
  }

  setArea(wa: WorkArea) {
    const { cx, cz, left, right, back, front } = frameDimensions(wa);
    const radius = Math.max(500, Math.hypot(right - left, front - back) * 0.7);
    // A soft footprint on the studio sweep, with tighter occlusion under
    // each rubber foot. Keep it off the two sensor layers.
    const canvas = document.createElement("canvas");
    const width = right - left, depth = front - back;
    canvas.width = canvas.height = 1024;
    const ctx = canvas.getContext("2d")!;
    const span = 2 * radius;
    const scale = canvas.width / span;
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.scale(scale, scale);
    ctx.fillStyle = ctx.strokeStyle = "#364558";
    ctx.filter = `blur(${48 * scale}px)`;
    ctx.globalAlpha = 0.17;
    ctx.fillRect(-width / 2, -depth / 2, width, depth);
    ctx.filter = `blur(${11 * scale}px)`;
    ctx.globalAlpha = 0.24;
    ctx.lineWidth = 20;
    ctx.strokeRect(-width / 2, -depth / 2, width, depth);
    ctx.filter = `blur(${4 * scale}px)`;
    ctx.globalAlpha = 0.54;
    for (const x of [-width / 2, width / 2]) {
      for (const z of [-depth / 2, depth / 2]) {
        ctx.beginPath();
        ctx.arc(x, z, 15, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    this.floor.material.map?.dispose();
    this.floor.material.map = new THREE.CanvasTexture(canvas);
    this.floor.material.map.colorSpace = THREE.SRGBColorSpace;
    this.floor.position.set(cx, -120.05, (front + back) / 2);
    this.floor.scale.setScalar(span);
    this.key.target.position.set(cx, 85, cz);
    this.key.position.set(cx - radius * 0.68, radius * 2.1, cz + radius * 0.7);
    const camera = this.key.shadow.camera;
    Object.assign(camera, {
      left: -radius, right: radius, bottom: -radius, top: radius, near: 1, far: radius * 4,
    });
    camera.updateProjectionMatrix();
  }

  dispose() {
    this.environment.dispose();
    this.key.shadow.dispose();
    this.floor.geometry.dispose();
    this.floor.material.map?.dispose();
    this.floor.material.dispose();
  }
}

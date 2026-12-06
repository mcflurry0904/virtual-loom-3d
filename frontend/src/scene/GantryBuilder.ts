import * as THREE from "three";
import type { WorkArea } from "../types/protocol";

const MAX_TRAIL_POINTS = 500;

export class GantryBuilder {
  public readonly root = new THREE.Group();
  private readonly yBeam = new THREE.Group();
  private readonly xCarriage = new THREE.Group();
  private readonly stylusGroup = new THREE.Group();
  private readonly stylusTipMat: THREE.MeshStandardMaterial;
  private readonly fanRotors: THREE.Object3D[] = [];

  private readonly rapidPositions = new Float32Array(MAX_TRAIL_POINTS * 3);
  private readonly rapidGeo = new THREE.BufferGeometry();
  private readonly rapidLine: THREE.Line;
  private rapidCount = 0;

  private readonly touchPositions = new Float32Array(MAX_TRAIL_POINTS * 3);
  private readonly touchGeo = new THREE.BufferGeometry();
  private readonly touchLine: THREE.Line;
  private touchCount = 0;

  private lastX = 0;
  private lastY = 0;
  private lastZDown = false;
  private fanRpm = 1800;

  private readonly extrusionMat = new THREE.MeshStandardMaterial({
    color: 0xc4cad4,
    metalness: 0.25,
    roughness: 0.55,
  });
  private readonly edgeMat = new THREE.LineBasicMaterial({ color: 0x94a3b8 });
  private readonly carriageMat = new THREE.MeshStandardMaterial({
    color: 0x475569,
    metalness: 0.2,
    roughness: 0.6,
  });

  constructor(workArea: WorkArea) {
    this.stylusTipMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      metalness: 0.15,
      roughness: 0.5,
    });

    this.buildWorkbedAndTray(workArea);
    this.buildExtrusionFrame(workArea);
    this.buildCoolingDuctAndFans(workArea);
    this.buildControllerModule(workArea);
    this.buildSentryCantilever(workArea);
    this.buildGantryAndHead(workArea);

    this.rapidGeo.setAttribute("position", new THREE.BufferAttribute(this.rapidPositions, 3));
    this.rapidGeo.setDrawRange(0, 0);
    const rapidMat = new THREE.LineDashedMaterial({
      color: 0x94a3b8,
      dashSize: 4,
      gapSize: 3,
    });
    this.rapidLine = new THREE.Line(this.rapidGeo, rapidMat);
    this.rapidLine.frustumCulled = false;
    this.root.add(this.rapidLine);

    this.touchGeo.setAttribute("position", new THREE.BufferAttribute(this.touchPositions, 3));
    this.touchGeo.setDrawRange(0, 0);
    const touchMat = new THREE.LineBasicMaterial({ color: 0x2563eb });
    this.touchLine = new THREE.Line(this.touchGeo, touchMat);
    this.touchLine.frustumCulled = false;
    this.root.add(this.touchLine);
  }

  private addExtrusionBeam(
    parent: THREE.Object3D,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number
  ): void {
    const geo = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geo, this.extrusionMat);
    mesh.position.set(x, y, z);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), this.edgeMat);
    mesh.add(edges);
    parent.add(mesh);
  }

  private buildWorkbedAndTray(wa: WorkArea): void {
    const w = wa.x_max - wa.x_min;
    const h = wa.y_max - wa.y_min;
    const cx = (wa.x_min + wa.x_max) / 2;
    const cy = (wa.y_min + wa.y_max) / 2;

    // Perforated cooling tray base (#E2E8F0)
    const trayGeo = new THREE.BoxGeometry(w + 30, 8, h + 30);
    const trayMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.85 });
    const tray = new THREE.Mesh(trayGeo, trayMat);
    tray.position.set(cx, -5, cy);
    tray.add(new THREE.LineSegments(new THREE.EdgesGeometry(trayGeo), this.edgeMat));
    this.root.add(tray);

    // 400x400mm white workbed (#FFFFFF) at Y=0
    const bedGeo = new THREE.PlaneGeometry(w, h);
    bedGeo.rotateX(-Math.PI / 2);
    const bedMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 });
    const bed = new THREE.Mesh(bedGeo, bedMat);
    bed.position.set(cx, -0.3, cy);
    bed.receiveShadow = true;
    this.root.add(bed);

    // 10mm minor grid (#E2E8F0) & 50mm major grid (#CBD5E1)
    const minorPts: number[] = [];
    const majorPts: number[] = [];
    for (let x = wa.x_min; x <= wa.x_max; x += 10) {
      const target = x % 50 === 0 ? majorPts : minorPts;
      target.push(x, 0.05, wa.y_min, x, 0.05, wa.y_max);
    }
    for (let y = wa.y_min; y <= wa.y_max; y += 10) {
      const target = y % 50 === 0 ? majorPts : minorPts;
      target.push(wa.x_min, 0.05, y, wa.x_max, 0.05, y);
    }
    const minorGeo = new THREE.BufferGeometry();
    minorGeo.setAttribute("position", new THREE.Float32BufferAttribute(minorPts, 3));
    this.root.add(new THREE.LineSegments(minorGeo, new THREE.LineBasicMaterial({ color: 0xe2e8f0 })));

    const majorGeo = new THREE.BufferGeometry();
    majorGeo.setAttribute("position", new THREE.Float32BufferAttribute(majorPts, 3));
    this.root.add(new THREE.LineSegments(majorGeo, new THREE.LineBasicMaterial({ color: 0xcbd5e1 })));

    // Restrained X (red) and Y (blue) origin axes at (0, 0)
    const xAxisGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.2, 0),
      new THREE.Vector3(35, 0.2, 0),
    ]);
    this.root.add(new THREE.Line(xAxisGeo, new THREE.LineBasicMaterial({ color: 0xdc2626 })));
    const yAxisGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.2, 0),
      new THREE.Vector3(0, 0.2, 35),
    ]);
    this.root.add(new THREE.Line(yAxisGeo, new THREE.LineBasicMaterial({ color: 0x2563eb })));
  }

  private buildExtrusionFrame(wa: WorkArea): void {
    const pad = 50;
    const x0 = wa.x_min - pad;
    const x1 = wa.x_max + pad;
    const z0 = wa.y_min - pad;
    const z1 = wa.y_max + pad;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const spanX = x1 - x0;
    const spanZ = z1 - z0;
    const yBot = -85;
    const yTop = 185;
    const colH = yTop - yBot;
    const yMid = (yBot + yTop) / 2;

    // 4 vertical 2020 corner posts
    for (const [px, pz] of [
      [x0, z0],
      [x1, z0],
      [x0, z1],
      [x1, z1],
    ]) {
      this.addExtrusionBeam(this.root, 20, colH, 20, px, yMid, pz);
    }

    // Bottom & top perimeter 2020 rails
    for (const y of [yBot + 10, yTop - 10]) {
      this.addExtrusionBeam(this.root, spanX, 20, 20, cx, y, z0);
      this.addExtrusionBeam(this.root, spanX, 20, 20, cx, y, z1);
      this.addExtrusionBeam(this.root, 20, 20, spanZ, x0, y, cz);
      this.addExtrusionBeam(this.root, 20, 20, spanZ, x1, y, cz);
    }

    // Rear NEMA-17 stepper motors
    const motorGeo = new THREE.BoxGeometry(42, 42, 42);
    for (const mx of [x0 + 25, x1 - 25]) {
      const motor = new THREE.Mesh(motorGeo, this.carriageMat);
      motor.position.set(mx, yTop + 15, z0 + 10);
      this.root.add(motor);
    }
  }

  private buildCoolingDuctAndFans(wa: WorkArea): void {
    const cx = (wa.x_min + wa.x_max) / 2;
    const cy = (wa.y_min + wa.y_max) / 2;
    const ductGeo = new THREE.BoxGeometry(390, 28, 390);
    const ductMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.9 });
    const duct = new THREE.Mesh(ductGeo, ductMat);
    duct.position.set(cx, -52, cy);
    duct.add(new THREE.LineSegments(new THREE.EdgesGeometry(ductGeo), this.edgeMat));
    this.root.add(duct);

    const frameGeo = new THREE.BoxGeometry(110, 18, 110);
    const bladeGeo = new THREE.BoxGeometry(92, 4, 14);
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.5 });

    for (const fx of [cx - 125, cx, cx + 125]) {
      const fanFrame = new THREE.Mesh(frameGeo, this.carriageMat);
      fanFrame.position.set(fx, -44, cy);
      this.root.add(fanFrame);

      const rotor = new THREE.Group();
      rotor.position.set(fx, -42, cy);
      for (let i = 0; i < 3; i++) {
        const blade = new THREE.Mesh(bladeGeo, bladeMat);
        blade.rotation.y = (i * Math.PI) / 3;
        rotor.add(blade);
      }
      this.root.add(rotor);
      this.fanRotors.push(rotor);
    }
  }

  private buildControllerModule(wa: WorkArea): void {
    const boxGeo = new THREE.BoxGeometry(28, 65, 110);
    const box = new THREE.Mesh(boxGeo, this.carriageMat);
    box.position.set(wa.x_max + 64, -45, wa.y_max - 90);
    box.add(new THREE.LineSegments(new THREE.EdgesGeometry(boxGeo), this.edgeMat));
    this.root.add(box);
  }

  private buildSentryCantilever(wa: WorkArea): void {
    const cx = (wa.x_min + wa.x_max) / 2;
    const cy = (wa.y_min + wa.y_max) / 2;
    const mastZ = wa.y_min - 50;
    const topY = 498;

    // Vertical 2020 mast + horizontal cantilever arm
    this.addExtrusionBeam(this.root, 20, topY - 175, 20, cx, (topY + 175) / 2, mastZ);
    this.addExtrusionBeam(this.root, 20, 20, cy - mastZ + 10, cx, topY, (cy + mastZ) / 2);

    // Overhead 4K Sentry Camera housing + lens (lens bottom at Y=461 > sentry camera Y=460)
    const camBodyGeo = new THREE.BoxGeometry(36, 24, 36);
    const camBody = new THREE.Mesh(camBodyGeo, this.carriageMat);
    camBody.position.set(cx, topY - 20, cy);
    this.root.add(camBody);

    const lensGeo = new THREE.CylinderGeometry(10, 12, 14, 16);
    const lens = new THREE.Mesh(lensGeo, this.stylusTipMat);
    lens.position.set(cx, topY - 30, cy);
    this.root.add(lens);
  }

  private buildGantryAndHead(wa: WorkArea): void {
    const spanX = wa.x_max - wa.x_min + 100;
    const cx = (wa.x_min + wa.x_max) / 2;

    // Moving Y-beam
    this.yBeam.position.set(0, 155, 0);
    this.addExtrusionBeam(this.yBeam, spanX, 20, 20, cx, 0, 0);
    this.root.add(this.yBeam);

    // Moving X-carriage
    const carGeo = new THREE.BoxGeometry(44, 42, 40);
    const carMesh = new THREE.Mesh(carGeo, this.carriageMat);
    carMesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(carGeo), this.edgeMat));
    this.xCarriage.add(carMesh);

    // Eye-in-Hand camera mounted on front-side of carriage
    const handCamGeo = new THREE.BoxGeometry(22, 18, 22);
    const handCam = new THREE.Mesh(handCamGeo, this.carriageMat);
    handCam.position.set(0, -10, -30);
    this.xCarriage.add(handCam);

    // Z-axis solenoid + probe shaft + spring + tapered tip
    const solenoidGeo = new THREE.CylinderGeometry(11, 11, 44, 16);
    const solenoid = new THREE.Mesh(solenoidGeo, this.carriageMat);
    solenoid.position.set(0, -35, 0);
    this.stylusGroup.add(solenoid);

    const shaftGeo = new THREE.CylinderGeometry(3.5, 3.5, 73.5, 12);
    const shaft = new THREE.Mesh(shaftGeo, this.extrusionMat);
    shaft.position.set(0, -89.25, 0);
    this.stylusGroup.add(shaft);

    const tipGeo = new THREE.ConeGeometry(4.5, 16, 16);
    tipGeo.rotateX(Math.PI);
    const tip = new THREE.Mesh(tipGeo, this.stylusTipMat);
    tip.position.set(0, -133.5, 0);
    this.stylusGroup.add(tip);

    this.xCarriage.add(this.stylusGroup);
    this.yBeam.add(this.xCarriage);
  }

  public setFanRpm(rpm: number): void {
    this.fanRpm = rpm;
  }

  public updateFans(dtSec: number): void {
    const radPerSec = (this.fanRpm / 60) * Math.PI * 0.4;
    for (const rotor of this.fanRotors) {
      rotor.rotation.y += radPerSec * dtSec;
    }
  }

  public updatePose(xMm: number, yMm: number, zDown: boolean): void {
    this.yBeam.position.z = yMm;
    this.xCarriage.position.x = xMm;
    this.stylusGroup.position.y = zDown ? -5 : 0;
    this.stylusTipMat.color.setHex(zDown ? 0xdc2626 : 0x334155);

    const moved = Math.hypot(xMm - this.lastX, yMm - this.lastY) > 0.15;
    if (moved || zDown !== this.lastZDown) {
      if (zDown) {
        this.pushTrailPoint(this.touchPositions, this.touchGeo, "touch", xMm, 8.8, yMm);
      } else {
        this.pushTrailPoint(this.rapidPositions, this.rapidGeo, "rapid", xMm, 15.0, yMm);
        this.rapidLine.computeLineDistances();
      }
      this.lastX = xMm;
      this.lastY = yMm;
      this.lastZDown = zDown;
    }
  }

  private pushTrailPoint(
    arr: Float32Array,
    geo: THREE.BufferGeometry,
    kind: "rapid" | "touch",
    x: number,
    y: number,
    z: number
  ): void {
    let count = kind === "rapid" ? this.rapidCount : this.touchCount;
    if (count >= MAX_TRAIL_POINTS) {
      arr.copyWithin(0, 3);
      count = MAX_TRAIL_POINTS - 1;
    }
    const idx = count * 3;
    arr[idx] = x;
    arr[idx + 1] = y;
    arr[idx + 2] = z;
    count += 1;
    if (kind === "rapid") this.rapidCount = count;
    else this.touchCount = count;
    geo.attributes.position.needsUpdate = true;
    geo.setDrawRange(0, count);
  }

  public clearTrails(): void {
    this.rapidCount = 0;
    this.touchCount = 0;
    this.rapidGeo.setDrawRange(0, 0);
    this.touchGeo.setDrawRange(0, 0);
  }
}

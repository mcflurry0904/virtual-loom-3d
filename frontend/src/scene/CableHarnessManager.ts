import * as THREE from "three";
import { batchAssembly, group, Hardware, part } from "./Hardware";
import type { PhoneSlotMesh } from "./PhoneSlotMesh";

type Point = [number, number, number];
type Pair = [number, number];
interface Cable {
  id: string;
  points_mm: Point[];
  section_mm: Pair;
  length_mm: number;
}
interface ChargeLead extends Cable {
  slot_id: string;
  port_index: number;
  through_deck_index: number;
  slot_center_mm: Point;
  aperture_mm: Pair;
}
interface FlatCable extends Cable {
  strip_mm: number;
  motion_xy_coefficients: Pair[];
  folds: { tangent_indices: Pair; radius_mm: number; outward: Point }[];
  anchors: Record<"umbilical_anchor" | "y_rail_harness_clip" | "right_outer_rail" | "open_electronics_mount", number>;
  clip_instance: string;
  rack_instance: string;
}
export interface Wiring {
  unit: string;
  up_axis: string;
  space: string;
  reference_xy_mm: Pair;
  umbilical_flat: FlatCable;
  charging_cables: ChargeLead[];
  motor_cables: (Cable & { socket_axis: "-X" | "+X" })[];
  sentry_cable: Cable;
}

const vec = (p: Point) => new THREE.Vector3(...p);

// Use a separate parameter interval per straight/fillet. A uniform sample
// spacing over the entire 1.9 m lead would skip the short T-slot entries.
class RoutedPath extends THREE.CurvePath<THREE.Vector3> {
  // TubeGeometry samples points and Frenet tangents with the same parameter.
  private section(t: number) {
    const i = Math.min(Math.floor(t * this.curves.length), this.curves.length - 1);
    return { curve: this.curves[i], u: t * this.curves.length - i };
  }

  override getPointAt(t: number, target?: THREE.Vector3) {
    const { curve, u } = this.section(t);
    return curve.getPoint(u, target);
  }

  override getTangentAt(t: number, target?: THREE.Vector3) {
    const { curve, u } = this.section(t);
    return curve.getTangent(u, target);
  }
}

function tube(points: THREE.Vector3[], diameter: number) {
  const path = new RoutedPath();
  let last = points[0];
  const line = (to: THREE.Vector3) => {
    if (last.distanceToSquared(to) > 1e-8) path.add(new THREE.LineCurve3(last, to));
    last = to;
  };
  for (let i = 1; i < points.length - 1; i++) {
    const corner = points[i];
    const a = points[i - 1].clone().sub(corner), b = points[i + 1].clone().sub(corner);
    const trim = Math.min(diameter * 1.15, a.length() / 2, b.length() / 2);
    if (!trim || a.normalize().dot(b.normalize()) < -0.9999) continue;
    line(corner.clone().addScaledVector(a, trim));
    const end = corner.clone().addScaledVector(b, trim);
    // Cubic approximation of a circular fillet, tangent to both legs.
    const angle = Math.PI - a.angleTo(b);
    const handle = trim * (4 / 3) * Math.tan(angle / 4) / Math.tan(angle / 2);
    path.add(new THREE.CubicBezierCurve3(last, last.clone().addScaledVector(a, -handle),
      end.clone().addScaledVector(b, -handle), end));
    last = end;
  }
  line(points.at(-1)!);
  return new THREE.TubeGeometry(path, path.curves.length * 8, diameter / 2, 10, false);
}

function braid() {
  const texels = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; ++i) {
    const x = i % 8, y = i >> 3;
    const v = 255 - ((x + (x < 4 ? y : -y)) & 3) * 10;
    texels.set([v, v, v, 255], 4 * i);
  }
  const map = new THREE.DataTexture(texels, 8, 8);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  return new THREE.MeshStandardMaterial({ color: 0x262b33, roughness: 0.87, map });
}

interface Section {
  center: THREE.Vector3;
  tangent: THREE.Vector3;
  width: THREE.Vector3;
  k: Pair;
}

// Build the sweep once at reference_xy_mm. Folds translate at half speed,
// exchanging equal lengths between their parallel straight runs. Every
// curved section moves rigidly so its tangents and normals stay invariant.
function sections(spec: FlatCable): Section[] {
  const points = spec.points_mm.map(vec);
  const result: Section[] = [];
  const outer = spec.anchors.right_outer_rail, lock = spec.anchors.open_electronics_mount;
  const widthZ = new THREE.Vector3(0, 0, 1), widthX = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i < points.length; i++) {
    const p = points[i], k = spec.motion_xy_coefficients[i];
    const width = i >= outer && i < lock ? widthX : widthZ;
    const add = (center: THREE.Vector3, tangent: THREE.Vector3) => result.push({ center, tangent, width, k });
    const fold = spec.folds.find(f => f.tangent_indices[0] === i);
    if (fold) {
      const endIndex = fold.tangent_indices[1];
      const end = points[endIndex], endK = spec.motion_xy_coefficients[endIndex];
      const center = p.clone().lerp(end, 0.5);
      const up = p.clone().sub(center).normalize();
      const out = vec(fold.outward);
      // The two tangencies must translate together to keep a rigid semicircle.
      if (k[0] !== endK[0] || k[1] !== endK[1] ||
          Math.abs(p.distanceTo(center) - fold.radius_mm) > 1e-4 ||
          Math.abs(out.lengthSq() - 1) > 1e-6 || Math.abs(up.dot(out)) > 1e-6) {
        throw new Error(`Invalid fold at ${spec.id} points ${i}–${endIndex}`);
      }
      for (let j = 0; j <= 40; j++) {
        const a = j * Math.PI / 40;
        const radial = up.clone().multiplyScalar(Math.cos(a)).addScaledVector(out, Math.sin(a));
        add(center.clone().addScaledVector(radial, fold.radius_mm),
          out.clone().multiplyScalar(Math.cos(a)).addScaledVector(up, -Math.sin(a)));
      }
      i = endIndex;
      continue;
    }
    const incoming = p.clone().sub(points[i - 1] ?? p).normalize();
    const outgoing = (points[i + 1] ?? p).clone().sub(p).normalize();
    if (!i || i === points.length - 1 || incoming.dot(outgoing) > 0.999) {
      add(p, i ? incoming : outgoing);
      continue;
    }
    // Quarter turns lie in the thin plane. Twist the two vertical legs
    // between turns so the wide face seats flat in both clamps.
    const r = i === lock ? 3 : i === outer || i === outer - 1 ? 4 : 6;
    const start = p.clone().addScaledVector(incoming, -r);
    const prev = result.at(-1)!;
    if (width !== prev.width) {
      for (let j = 1; j < 16; j++) {
        const t = j / 16, angle = t * Math.PI / 2;
        result.push({
          center: prev.center.clone().lerp(start, t), tangent: incoming, k,
          width: prev.width.clone().multiplyScalar(Math.cos(angle)).addScaledVector(width, Math.sin(angle)),
        });
      }
    }
    for (let j = 0; j <= 10; j++) {
      const a = j * Math.PI / 20;
      add(start.clone().addScaledVector(incoming, r * Math.sin(a)).addScaledVector(outgoing, r * (1 - Math.cos(a))),
        incoming.clone().multiplyScalar(Math.cos(a)).addScaledVector(outgoing, Math.sin(a)));
    }
  }
  return result;
}

class Ribbon {
  private readonly positions: THREE.BufferAttribute;
  private readonly rest: Float32Array;
  private readonly rings: Section[];
  private readonly stride = 8;
  private x = NaN;
  private y = NaN;

  constructor(parent: THREE.Group, spec: FlatCable) {
    // section_mm describes the entire jacket. The internal spring strip
    // changes neither its outer dimensions nor its corner bevel.
    const w = spec.section_mm[0] / 2, h = spec.section_mm[1] / 2;
    const b = Math.min(0.25, w / 2, h / 2);
    const corners = [
      [-w + b, -h], [w - b, -h], [w, -h + b], [w, h - b],
      [w - b, h], [-w + b, h], [-w, h - b], [-w, -h + b],
    ];
    this.rings = sections(spec);
    const vertices: number[] = [], indices: number[] = [], uv: number[] = [];
    let length = 0;
    this.rings.forEach(({ center, width, tangent }, i) => {
      const normal = new THREE.Vector3().crossVectors(tangent, width);
      if (i) length += center.distanceTo(this.rings[i - 1].center);
      corners.forEach(([u, v], j) => {
        const point = center.clone().addScaledVector(width, u).addScaledVector(normal, v);
        vertices.push(point.x, point.y, point.z);
        uv.push((u + v) / 3, length / 3);
        if (!i) return;
        const a = i * this.stride + j, next = i * this.stride + (j + 1) % this.stride;
        indices.push(a - this.stride, next - this.stride, next, a - this.stride, next, a);
      });
    });
    const end = vertices.length / 3 - this.stride;
    for (let i = 1; i < this.stride - 1; ++i) indices.push(0, i + 1, i, end, end + i, end + i + 1);
    this.rest = new Float32Array(vertices);
    this.positions = new THREE.BufferAttribute(this.rest.slice(), 3).setUsage(THREE.DynamicDrawUsage);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", this.positions);
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = part(parent, geometry, braid(), 0, 0, 0);
    mesh.name = spec.id;
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = true;
  }

  update(dx: number, dy: number) {
    if (dx === this.x && dy === this.y) return;
    this.x = dx;
    this.y = dy;
    const dst = this.positions.array;
    for (let i = 0, j = 0; i < this.rings.length; ++i) {
      const k = this.rings[i].k;
      const x = dx * k[0], z = dy * k[1];
      for (let v = 0; v < this.stride; ++v, j += 3) {
        dst[j] = this.rest[j] + x;
        dst[j + 2] = this.rest[j + 2] + z;
      }
    }
    this.positions.needsUpdate = true;
  }
}

class ChargingCable {
  private readonly root: THREE.Group;
  private readonly plug: THREE.Group;
  private readonly lead: THREE.Mesh;
  private readonly last = new THREE.Vector3(NaN, NaN, NaN);
  private yaw = NaN;

  constructor(parent: THREE.Group, hw: Hardware, private cable: ChargeLead) {
    this.root = group(parent, cable.id);
    this.plug = group(this.root, "90° USB-C");
    hw.block(this.plug, hw.steel, [8.4, 2.6, 1], [0, 0, 0.5], 0.5);
    hw.block(this.plug, hw.rubber, [10, 4.6, 5], [0, 0, 3.5], 0.95);
    hw.round(this.plug, hw.black, 1.9, 2, [0, -3, 4]);
    this.lead = new THREE.Mesh(new THREE.BufferGeometry(), hw.rubber);
    this.lead.castShadow = this.lead.receiveShadow = true;
    this.root.add(this.lead);
  }

  sync(phone?: PhoneSlotMesh) {
    this.root.visible = !!phone;
    if (!phone) return;
    const port = this.root.worldToLocal(
      phone.group.localToWorld(new THREE.Vector3(0, 0, phone.slot.physical_size_mm[1] / 2)),
    );
    const yaw = phone.group.rotation.y;
    if (port.equals(this.last) && yaw === this.yaw) return;
    this.last.copy(port);
    this.yaw = yaw;
    this.plug.position.copy(port);
    this.plug.rotation.y = yaw;
    const { points_mm, port_index, through_deck_index: hole, slot_center_mm, aperture_mm, section_mm } = this.cable;
    const points = points_mm.map(vec);
    const d = section_mm[0];
    const offset = points[port_index + 1].sub(points[port_index]).applyAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    points[port_index] = port;
    points[port_index + 1] = port.clone().add(offset);
    // Changing a profile moves the inlet only. Keep the lead within the
    // fixed aperture even when a gateway supplies an off-centre pose.
    const margin = (aperture_mm[0] - d) / 2;
    const x = THREE.MathUtils.clamp(port.x, slot_center_mm[0] - margin, slot_center_mm[0] + margin);
    for (let i = hole; i < points.length && points_mm[i][0] === points_mm[hole][0]; i++) points[i].x = x;
    this.lead.geometry.dispose();
    this.lead.geometry = tube(points, d);
  }
}

/** Physical layer zero is shared by the orthographic stage and both sensors. */
export class CableHarnessManager {
  private readonly ribbon: Ribbon;
  private readonly leads = new Map<string, ChargingCable>();

  constructor(parent: THREE.Group, private wiring: Wiring) {
    const hw = new Hardware();
    hw.rubber.color.setHex(0x323840);
    hw.rubber.roughness = 0.83;
    const root = group(parent, "V1 harness");
    this.ribbon = new Ribbon(root, wiring.umbilical_flat);
    for (const cable of wiring.charging_cables) {
      this.leads.set(cable.slot_id, new ChargingCable(root, hw, cable));
    }
    for (const cable of [...wiring.motor_cables, wiring.sentry_cable]) {
      const mesh = part(root, tube(cable.points_mm.map(vec), cable.section_mm[0]), hw.rubber, 0, 0, 0);
      mesh.name = cable.id;
      mesh.castShadow = mesh.receiveShadow = true;
    }
    const fittings = group(root, "Harness fittings");
    const [x, y, z] = wiring.sentry_cable.points_mm[0];
    hw.block(fittings, hw.black, [3, 6, 9], [x - 1, y, z]);
    const flat = wiring.umbilical_flat;
    const [lx, ly, lz] = flat.points_mm[flat.anchors.open_electronics_mount];
    // The 6 mm nose has two pairs of slots at Z ±12. Move the outer
    // strap 2 mm inboard within its slot to clear the R3 entry bend.
    const top = ly + flat.section_mm[1] / 2, bottom = ly - flat.section_mm[1] / 2 - 6;
    for (const dx of [-14, -4]) {
      for (const y of [top + 0.4, bottom - 0.4]) {
        hw.block(fittings, hw.graphite, [2, 0.8, 24.8], [lx + dx, y, lz], 0.2);
      }
      for (const side of [-1, 1]) {
        hw.block(fittings, hw.graphite, [2, top - bottom, 0.8],
          [lx + dx, (top + bottom) / 2, lz + side * 12], 0.2);
      }
    }
    batchAssembly(fittings, new Set());
  }

  sync(phones: ReadonlyMap<string, PhoneSlotMesh>) {
    for (const [id, lead] of this.leads) lead.sync(phones.get(id));
  }

  update(x: number, y: number) {
    const ref = this.wiring.reference_xy_mm;
    this.ribbon.update(x - ref[0], y - ref[1]);
  }
}

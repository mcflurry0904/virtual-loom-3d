import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as THREE from "three";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { CableHarnessManager } = await vite.ssrLoadModule("/src/scene/CableHarnessManager.ts");
const { disposeAssembly } = await vite.ssrLoadModule("/src/scene/Hardware.ts");

// Shift the machine reference to exercise the coefficients independently
// of the default (200, 200) pose. No sibling checkout is required in CI.
function fixture(t) {
  const wiring = {
    reference_xy_mm: [160, 120],
    umbilical_flat: {
      id: "umbilical_flat", section_mm: [12, 4], strip_mm: 0.15,
      points_mm: [
        [160,110,76], [71.5,110,76], [71.5,70,76], [420,70,76], [420,60,76], [420,38,76],
        [478,38,76], [478,18,76], [478,18,0], [478,-22,0], [478,-22,405], [478,-102,405], [462.4,-102,405],
      ],
      motion_xy_coefficients: [
        [1,1], [0.5,1], [0.5,1], [0,1], [0,1], [0,1], [0,1], [0,1], [0,0.5], [0,0.5], [0,0], [0,0], [0,0],
      ],
      folds: [
        { tangent_indices: [1,2], radius_mm: 20, outward: [-1,0,0] },
        { tangent_indices: [8,9], radius_mm: 20, outward: [0,0,-1] },
      ],
      anchors: { umbilical_anchor: 0, y_rail_harness_clip: 4, right_outer_rail: 7, open_electronics_mount: 11 },
    },
    charging_cables: [{
      id: "charge", slot_id: "a", port_index: 0, through_deck_index: 2,
      slot_center_mm: [40.5,0,178], aperture_mm: [14,6], section_mm: [3,3],
      points_mm: [[39.75,8.625,174], [39.75,8.625,178], [39.75,0,178], [39.75,-36,178],
        [39.75,-36,285], [345,-36,285], [345,-17,285], [345,-17,378], [345,-43.5,378]],
    }],
    motor_cables: [{ id: "motor", section_mm: [4,4], points_mm: [[227,-55,466], [227,-55,344], [242,-55,344]] }],
    sentry_cable: { id: "sentry", section_mm: [4,4], points_mm: [[430,-49,298], [430,-49,320], [420,-49,320]] },
  };
  const frame = new THREE.Group();
  frame.position.set(32, 7, -57);
  t.after(() => disposeAssembly(frame));
  const harness = new CableHarnessManager(frame, wiring);
  return { frame, harness, wiring };
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-4, `${a} vs ${b}`);
test("both bends sweep the entire outward semicircle with a 12 × 4 jacket at every sampled angle", t => {
  const { frame, harness, wiring } = fixture(t);
  const flat = wiring.umbilical_flat;
  const mesh = frame.getObjectByName(flat.id);
  const geometry = mesh.geometry, positions = geometry.attributes.position, buffer = positions.array;
  const vertex = i => new THREE.Vector3().fromBufferAttribute(positions, i);
  for (const [x,y] of [[0,0], [400,400], [0,400], [400,0], [160,120], [255.125,96.75]]) {
    harness.update(x,y);
    assert.equal(mesh.geometry, geometry);
    assert.equal(geometry.attributes.position.array, buffer);
    const centers = [];
    for (let i = 0; i < positions.count; i += 8) centers.push(vertex(i).lerp(vertex(i + 4), 0.5));
    const target = i => {
      const [kx,ky] = flat.motion_xy_coefficients[i];
      const [rx,ry] = wiring.reference_xy_mm;
      return new THREE.Vector3(...flat.points_mm[i]).add(new THREE.Vector3(kx * (x-rx), 0, ky * (y-ry)));
    };
    near(centers[0].distanceTo(target(0)), 0);
    near(centers.at(-1).distanceTo(target(flat.points_mm.length - 1)), 0);
    for (const { tangent_indices: [a,b], radius_mm: r, outward } of flat.folds) {
      const origin = target(a).lerp(target(b), 0.5);
      const out = new THREE.Vector3(...outward);
      const width = new THREE.Vector3().crossVectors(out, new THREE.Vector3(0, 1, 0));
      const index = i => centers.findIndex(c => c.distanceTo(target(i)) < 1e-4);
      const start = index(a), end = index(b);
      assert.ok(start >= 0 && end - start >= 16);
      for (let i = start; i <= end; i++) {
        const radial = centers[i].clone().sub(origin);
        const angle = Math.PI * (i - start) / (end - start);
        near(radial.length(), r);
        near(radial.dot(out), r * Math.sin(angle));
        near(radial.y, r * Math.cos(angle));
        const ring = Array.from({ length: 8 }, (_, j) => vertex(i * 8 + j).sub(centers[i]));
        const span = axis => {
          const offsets = ring.map(p => p.dot(axis));
          return Math.max(...offsets) - Math.min(...offsets);
        };
        near(span(width), flat.section_mm[0]);
        near(span(radial.normalize()), flat.section_mm[1]);
      }
    }
  }
});

test("round leads use frame-relative endpoints and nominal diameters without rebuilding on gantry travel", t => {
  const { frame, harness, wiring } = fixture(t);
  const phone = new THREE.Group();
  phone.position.set(39.75, 8.625, 99.2);
  frame.add(phone);
  harness.sync(new Map([["a", { group: phone, slot: { physical_size_mm: [71.5,149.6,8.25] } }]]));
  for (const cable of [...wiring.charging_cables, ...wiring.motor_cables, wiring.sentry_cable]) {
    const node = frame.getObjectByName(cable.id);
    const lead = node.isMesh ? node : node.children.find(o => o.isMesh);
    const geometry = lead.geometry;
    const { path, radius } = geometry.parameters;
    near(radius * 2, cable.section_mm[0]);
    near(path.getPointAt(0).distanceTo(new THREE.Vector3(...cable.points_mm[0])), 0);
    near(path.getPointAt(1).distanceTo(new THREE.Vector3(...cable.points_mm.at(-1))), 0);
    harness.update(400, 0);
    harness.update(0, 400);
    assert.equal(lead.geometry, geometry);
  }
});

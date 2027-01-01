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
const { addFittings, syncFittings, fittingName } = await vite.ssrLoadModule("/src/scene/ViseHardware.ts");
const { disposeAssembly } = await vite.ssrLoadModule("/src/scene/Hardware.ts");

function near(a, b) {
  assert.ok(Math.abs(a - b) < 1e-5, a + " != " + b);
}

function build(t, items, deltas) {
  const root = new THREE.Group();
  t.after(() => disposeAssembly(root));
  addFittings(root, items, deltas);
  root.updateMatrixWorld(true);
  return root;
}

function fromAbove(obj, x, z) {
  const ray = new THREE.Raycaster(new THREE.Vector3(x, 25, z), new THREE.Vector3(0, -1, 0));
  return ray.intersectObject(obj, true)[0]?.point.y;
}

test("M4 socket recess and shank rise one pitch independently of the flat washer", t => {
  const cap = {
    name: "knob", head_center_mm: [-4.5, 6.7, 10], bbox_center_mm: [-4.5, 0.7, 10],
    bbox_size_mm: [7, 16, 7], diameter_mm: 7, head_depth_mm: 4, shaft_length_mm: 12,
    screw_axis: [0, -1, 0], drive: "hex_socket", thread: "M4",
  };
  const washer = { name: "washer", bbox_center_mm: [-4.5, 4.3, 10], bbox_size_mm: [9, 0.8, 9] };
  const deltas = { knob: [0, 0.7, 0] };
  const source = build(t, [cap, washer], deltas);
  const jaw = source.clone();
  const screw = jaw.getObjectByName(fittingName("knob"));
  for (const open of [false, true, true, false]) {
    syncFittings(jaw, open, deltas);
    jaw.updateMatrixWorld(true);
    const lift = open ? 0.7 : 0;
    near(new THREE.Box3().setFromObject(screw).min.y, -7.3 + lift);
    near(fromAbove(jaw, -4.5, 10), 6.7 + lift);
    near(fromAbove(jaw, -2, 10), 8.7 + lift);
    near(fromAbove(jaw, -0.5, 10), 4.7);
    near(fromAbove(source, -2, 10), 8.7);
  }
});

test("base countersink, M4 washer bore and hex nut conform to the manifest boxes", t => {
  for (const [name, y, width, height, depth] of [
    ["mount_0_screw", -1.9, 8, 12, 8],
    ["mount_0_washer", -3.4, 9, 0.8, 9],
    ["mount_0_nut", -5.45, 14 / Math.sqrt(3), 3.3, 7],
  ]) {
    const root = build(t, [{ name, bbox_center_mm: [-45, y, 82], bbox_size_mm: [width, height, depth] }]);
    const box = new THREE.Box3().setFromObject(root, true);
    box.getSize(new THREE.Vector3()).toArray().forEach((v, i) => near(v, [width, height, depth][i]));
    near(box.max.y, y + height / 2);
    if (name.endsWith("_screw")) {
      const side = new THREE.Raycaster(new THREE.Vector3(0, 3, 82), new THREE.Vector3(-1, 0, 0));
      near(side.intersectObject(root, true)[0].point.x, -45 + 2.9);
    } else {
      assert.equal(fromAbove(root, -45, 82), undefined);
    }
  }
});

test("both jaw T-nuts have a 7 mm square neck and seat their oriented foot under the deck", t => {
  for (const [w, d] of [[10, 12], [12, 10]]) {
    const nut = build(t, [{ name: "nut", bbox_center_mm: [0, -2.9, 0], bbox_size_mm: [w, 5.2, d] }]);
    near(fromAbove(nut, 3.4, 3.4), -0.3);
    near(fromAbove(nut, w / 2 - 0.1, 0), -3);
    near(fromAbove(nut, 0, d / 2 - 0.1), -3);
    assert.equal(fromAbove(nut, w / 2 + 0.1, 0), undefined);
    assert.equal(fromAbove(nut, 0, d / 2 + 0.1), undefined);
  }
});

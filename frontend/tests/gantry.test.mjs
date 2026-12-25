import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxGeometry, BufferGeometry, Group, Mesh, MeshStandardMaterial, Raycaster, Vector3 } from "three";
import { createServer } from "vite";

// Use Vite's existing TS resolver without a browser or a listening HTTP server.
const vite = await createServer({
  configFile: false,
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { GantryBuilder } = await vite.ssrLoadModule("/src/scene/GantryBuilder.ts");
const { Hardware, batchAssembly, disposeAssembly } = await vite.ssrLoadModule("/src/scene/Hardware.ts")
  .finally(() => vite.close());
const defaultArea = { x_min: 0, x_max: 400, y_min: 0, y_max: 400 };

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-4, `expected ${expected}, received ${actual}`);
}

test("batching releases temporary copies and only unreferenced sources once", t => {
  const scene = new Group(), root = new Group(), moving = new Group();
  scene.add(root);
  root.add(moving);
  const material = new MeshStandardMaterial();
  const source = new BoxGeometry();
  const siblingSource = source.toNonIndexed();
  const movingSource = new BoxGeometry();
  root.add(...[source, source, siblingSource, movingSource].map(g => new Mesh(g, material)));
  scene.add(new Mesh(siblingSource, material));
  moving.add(new Mesh(movingSource, material));
  const dispose = t.mock.method(BufferGeometry.prototype, "dispose");
  batchAssembly(root, new Set([moving]));
  assert.equal(root.children.length, 2);
  const released = dispose.mock.calls.map(call => call.this);
  assert.equal(released.length, 5); // four temporary buffers plus one shared source
  assert.equal(new Set(released).size, 5);
  assert.equal(released.at(-1), source);
  scene.traverse(node => {
    if (node.isMesh) assert.ok(!released.includes(node.geometry));
  });
  disposeAssembly(scene);
});

test("incompatible geometry keeps both originals and releases both temporary copies", t => {
  const root = new Group();
  const material = new MeshStandardMaterial();
  const first = new Mesh(new BoxGeometry(), material);
  const second = new Mesh(new BoxGeometry().deleteAttribute("normal"), material);
  root.add(first, second);
  t.mock.method(console, "error", () => {}); // expected BufferGeometryUtils diagnostic
  const dispose = t.mock.method(BufferGeometry.prototype, "dispose");
  batchAssembly(root, new Set());
  assert.deepEqual(root.children, [first, second]);
  const released = dispose.mock.calls.map(call => call.this);
  assert.equal(new Set(released).size, 2);
  assert.ok(!released.includes(first.geometry) && !released.includes(second.geometry));
  disposeAssembly(root);
});

test("hardware caches never reuse a retired shape across detached assemblies or rebuilds", () => {
  const hw = new Hardware();
  const root = new Group(), boom = new Group();
  const cylinder = group => hw.round(group, hw.steel, 1, 2, [0, 0, 0]).geometry;
  const source = cylinder(root);
  assert.equal(cylinder(root), source);
  assert.notEqual(cylinder(boom), source);
  batchAssembly(root, new Set());
  assert.notEqual(cylinder(root), source);
  root.add(boom);
  disposeAssembly(root);
});

// Check the actual contact vertex, including all parent transforms and baked geometry.
test("2020 extrusion has a recessed T-slot along the front rail", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  rack.root.updateMatrixWorld(true);
  const ray = new Raycaster(new Vector3(200, -94, 470), new Vector3(0, 0, -1), 0, 30);
  near(ray.intersectObject(rack.root)[0].point.z, 454.05);
  ray.ray.origin.y += 6;
  near(ray.intersectObject(rack.root)[0].point.z, 460);
});


test("the empty chassis has no substitute deck, slider or duplicate tool", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  rack.updatePose(146, 99, true);
  assert.deepEqual(rack.xCarriage.getWorldPosition(new Vector3()).toArray(), [146, 0, 99]);
  assert.equal(rack.xCarriage.children.length, 0);
  const ray = new Raycaster(new Vector3(200, 10, 200), new Vector3(0, -1, 0), 0, 20);
  assert.equal(ray.intersectObject(rack.root).length, 0);
  assert.equal(rack.root.getObjectByName("Open electronics"), undefined);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Raycaster, Vector3 } from "three";
import { createServer } from "vite";

// Use Vite's existing TS resolver without a browser or a listening HTTP server.
const vite = await createServer({
  configFile: false,
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { GantryBuilder } = await vite.ssrLoadModule("/src/scene/GantryBuilder.ts")
  .finally(() => vite.close());
const defaultArea = { x_min: 0, x_max: 400, y_min: 0, y_max: 400 };

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-4, `expected ${expected}, received ${actual}`);
}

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

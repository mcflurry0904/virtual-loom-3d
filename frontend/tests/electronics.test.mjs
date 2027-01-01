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
const { buildOpenElectronics } = await vite.ssrLoadModule("/src/scene/OpenElectronics.ts");
const { Hardware, batchAssembly, disposeAssembly } = await vite.ssrLoadModule("/src/scene/Hardware.ts");

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-4, actual + " != " + expected);
}
const bounds = obj => new THREE.Box3().setFromObject(obj, true);

test("the V1 rack seats both tiers at the GLB holes with full COTS clearance", t => {
  const rack = new THREE.Group();
  rack.position.set(331, -110, 365);
  const tray = buildOpenElectronics(rack, new Hardware());
  t.after(() => disposeAssembly(rack));
  rack.updateMatrixWorld(true);
  const box = name => bounds(tray.getObjectByName(name));
  const supply = box("Mean Well 12 V"), rocker = box("Rocker switch"), upper = box("Perfboard");
  const dimensions = (b, w, h, d) => {
    const size = b.getSize(new THREE.Vector3());
    near(size.x, w);
    near(size.y, h);
    near(size.z, d);
  };
  dimensions(supply, 129, 30, 97);
  dimensions(rocker, 16, 25, 28);
  near(supply.min.y, -104);
  near(rocker.min.y, -104);
  near(supply.getCenter(new THREE.Vector3()).x, 312.5);
  near(rocker.getCenter(new THREE.Vector3()).x, 406);
  near(rocker.min.x - supply.max.x, 21);
  near(upper.min.y - supply.max.y, 9);
  const posts = tray.getObjectsByProperty("name", "M3 rack standoff");
  assert.equal(posts.length, 4);
  for (const post of posts) {
    const b = bounds(post);
    near(Math.abs(post.position.x), 83);
    near(Math.abs(post.position.z), 54);
    near(b.min.y, -104);
    near(b.max.y, upper.min.y);
    near(b.max.y - b.min.y, 39);
    assert.ok(!b.intersectsBox(supply) && !b.intersectsBox(rocker));
  }
  const boards = [];
  for (const [name, w, d, h] of [
    ["GRBL", 70, 55, 33], ["Buck converter", 70, 38, 22],
    ["loom-spark", 70, 46, 19], ["Edge gateway", 66, 54, 24],
  ]) {
    const b = box(name);
    dimensions(b, w, h, d);
    near(b.min.y, upper.max.y);
    assert.ok(boards.every(other => !other.intersectsBox(b)));
    boards.push(b);
  }
});

test("headers terminate at frame-local wiring endpoints and the batched perfboard map is released", t => {
  const frame = new THREE.Group(), rack = new THREE.Group();
  frame.position.set(30, 11, -8);
  frame.add(rack);
  rack.position.set(331, -110, 365);
  const charge = { id: "charge", points_mm: [[345, -43.5, 378]] };
  const motor = { id: "motor", points_mm: [[242, -55, 344]] };
  const sentry = { id: "sentry", points_mm: [[420, -49, 320]] };
  const tray = buildOpenElectronics(rack, new Hardware(), {
    charging_cables: [charge], motor_cables: [motor], sentry_cable: sentry,
  });
  frame.updateMatrixWorld(true);
  for (const cable of [charge, motor, sentry]) {
    const header = tray.getObjectByName(cable.id + " socket");
    const terminal = new THREE.Vector3(...cable.points_mm[0]).add(frame.position);
    near(header.getWorldPosition(new THREE.Vector3()).distanceTo(terminal), 0);
    const b = bounds(header);
    if (cable === charge) near(b.max.y, terminal.y);
    else near(cable === motor ? b.min.x : b.max.x, terminal.x);
  }
  const map = tray.getObjectByName("Perfboard").material.map;
  const dispose = t.mock.method(map, "dispose");
  batchAssembly(tray, new Set());
  disposeAssembly(frame);
  assert.equal(dispose.mock.callCount(), 1);
});

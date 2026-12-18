import assert from "node:assert/strict";
import { test } from "node:test";
import { Raycaster, Vector3 } from "three";
import { createServer } from "vite";

// Use Vite's existing TS resolver without a browser or a listening HTTP server.
const vite = await createServer({
  configFile: false,
  appType: "custom",
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { GantryBuilder } = await vite.ssrLoadModule("/src/scene/GantryBuilder.ts")
  .finally(() => vite.close());
const defaultArea = { x_min: 0, x_max: 400, y_min: 0, y_max: 400 };

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-4, `expected ${expected}, received ${actual}`);
}

// Check the actual contact vertex, including all parent transforms and baked geometry.
function tipPosition(plunger) {
  const tip = new Vector3(0, Infinity, 0);
  const point = new Vector3();
  plunger.updateWorldMatrix(true, true);
  plunger.traverse(mesh => {
    if (!mesh.isMesh) return;
    const { position } = mesh.geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      if (point.y < tip.y) tip.copy(point);
    }
  });
  return tip;
}

test("the probe follows machine XY and touches the configured screen height", t => {
  const rack = new GantryBuilder({ x_min: -80, x_max: 440, y_min: 20, y_max: 350 });
  t.after(() => rack.dispose());
  const plunger = rack.root.getObjectByName("Z plunger");
  const spring = rack.root.getObjectByName("Z return spring");
  assert.ok(plunger && spring);

  function checkTip(x, y, down, expectedHeight, thickness) {
    rack.updatePose(x, y, down, thickness);
    const tip = tipPosition(plunger);
    near(tip.x, x);
    near(tip.z, y);
    near(tip.y, expectedHeight);
  }
  checkTip(-80, 20, false, 13.2);
  checkTip(56.12, 102.45, true, 8.2);
  assert.ok(spring.scale.y > 1);
  checkTip(440, 350, true, 9.6, 9.6);
  checkTip(440, 350, false, 13.2);
  near(spring.scale.y, 1);
});

test("CoreXY drives advance by X + Y and X − Y at the 8 mm pitch radius", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  const drives = rack.root.getObjectsByProperty("name", "Drive pulley");
  assert.equal(drives.length, 2);
  drives.sort((a, b) => a.position.x - b.position.x);
  rack.updatePose(0, 0, false);
  const start = drives.map(drive => drive.rotation.y);
  for (const [x, y] of [[4, 0], [4, 4], [3, 8]]) {
    rack.updatePose(x, y, false);
    near(start[0] - drives[0].rotation.y, (x + y) / 8);
    near(start[1] - drives[1].rotation.y, (x - y) / 8);
  }
});

test("both lens axes follow their camera calibration and clear the housings", t => {
  const rack = new GantryBuilder(defaultArea, {
    sentry: { position_mm: [212, 157, 475], look_at_mm: [200, 200, 0] },
    hand: { offset_from_head_mm: [4, -33, 110] },
  });
  t.after(() => rack.dispose());
  function checkLens(name, axis, expected, target) {
    const lens = rack.root.getObjectByName(name);
    const origin = lens.getWorldPosition(new Vector3());
    const direction = axis.transformDirection(lens.matrixWorld);
    near(origin.distanceTo(expected), 0);
    near(direction.angleTo(target.sub(origin)), 0);
    const ray = new Raycaster(origin, direction, 0, 25);
    assert.equal(ray.intersectObject(rack.root).length, 0, name);
  }
  for (const [x, y] of [[56, 100], [326, 280]]) {
    rack.updatePose(x, y, false);
    rack.root.updateMatrixWorld(true);
    checkLens("Sentry optics", new Vector3(0, -1, 0),
      new Vector3(212, 475, 157), new Vector3(200, 0, 200));
    checkLens("Eye-in-hand optics", new Vector3(0, 0, 1),
      new Vector3(x + 4, 110, y - 33), new Vector3(x, 0, y));
  }
});

test("the workbed has open cooling bores and three RPM-driven fans", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  rack.root.updateMatrixWorld(true);
  // Cast through the first bore, then the solid stock between adjacent bores.
  const ray = new Raycaster(new Vector3(5, 4, 5), new Vector3(0, -1, 0), 0, 10.1);
  assert.equal(ray.intersectObject(rack.root).length, 0);
  ray.ray.origin.x = 12;
  near(ray.intersectObject(rack.root)[0].point.y, 0);

  const fans = [];
  rack.root.traverse(obj => {
    if (obj.name.startsWith("Fan rotor")) fans.push(obj);
  });
  assert.equal(fans.length, 3);
  const initial = fans.map(fan => fan.quaternion.clone());
  rack.setFanRpm(60);
  rack.updateFans(0.25);
  fans.forEach((fan, i) => near(fan.quaternion.angleTo(initial[i]), Math.PI / 2));
  const stopped = fans.map(fan => fan.quaternion.clone());
  rack.setFanRpm(0);
  rack.updateFans(0.25);
  fans.forEach((fan, i) => near(fan.quaternion.angleTo(stopped[i]), 0));
});

test("2020 extrusion has a recessed T-slot along the front rail", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  rack.root.updateMatrixWorld(true);
  const ray = new Raycaster(new Vector3(200, -94, 470), new Vector3(0, 0, -1), 0, 30);
  near(ray.intersectObject(rack.root)[0].point.z, 454.05);
  ray.ray.origin.y += 6;
  near(ray.intersectObject(rack.root)[0].point.z, 460);
});

test("stops follow calibration, remain fixed during drift and disappear when unloaded", t => {
  const rack = new GantryBuilder(defaultArea);
  t.after(() => rack.dispose());
  const slot = {
    calibration_points: { physical_mm: [[20, 20], [92, 20], [92, 180], [20, 180]] },
    pose: { center_mm: [56, 100], yaw_deg: 0 },
  };
  const stops = rack.root.getObjectsByProperty("name", "Tray corner stops");
  assert.ok(stops.length);
  rack.syncStops([slot]);
  const initial = stops.map(obj => obj.instanceMatrix.array.slice());
  rack.syncStops([{ ...slot, pose: { center_mm: [73, 98], yaw_deg: 15 }, pose_drifted: true }]);
  stops.forEach((obj, i) => {
    assert.equal(obj.count, 4);
    assert.deepEqual(obj.instanceMatrix.array, initial[i]);
  });
  rack.syncStops([]);
  assert.ok(stops.every(obj => obj.count === 0));
});

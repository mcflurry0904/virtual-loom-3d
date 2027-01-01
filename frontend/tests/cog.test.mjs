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
const { CogOverlayManager } = await vite.ssrLoadModule("/src/scene/CogOverlayManager.ts");
const { GantryBuilder } = await vite.ssrLoadModule("/src/scene/GantryBuilder.ts");
const { PhoneSlotMesh } = await vite.ssrLoadModule("/src/scene/PhoneSlotMesh.ts");

// A tiny self-contained GLB exercises the real loader without requiring loom-cog in CI.
function boxGlb(min, max, extra = []) {
  const vertices = [];
  for (const [lo, hi] of [[min, max], ...extra]) {
    const size = hi.map((v, i) => v - lo[i]);
    const centre = lo.map((v, i) => v + size[i] / 2);
    const box = new THREE.BoxGeometry(...size).translate(...centre).toNonIndexed();
    vertices.push(...box.attributes.position.array);
  }
  const positions = new THREE.Float32BufferAttribute(vertices, 3);
  const bounds = new THREE.Box3().setFromBufferAttribute(positions);
  min = bounds.min.toArray();
  max = bounds.max.toArray();
  const binary = Buffer.from(positions.array.buffer);
  const json = JSON.stringify({
    asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, type: "VEC3", count: positions.count, min, max }],
    bufferViews: [{ buffer: 0, byteLength: binary.length }], buffers: [{ byteLength: binary.length }],
  });
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const header = Buffer.alloc(20);
  [0x46546c67, 2, 28 + chunk.length + binary.length, chunk.length, 0x4e4f534a]
    .forEach((v, i) => header.writeUInt32LE(v, i * 4));
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, chunk, binHeader, binary]);
}

function fixture(t, beforeAsset) {
  const assets = new Map();
  const parts = [];
  function add(id, anchor, min, max, instances = [{}], extra) {
    const glb_path = id + ".glb";
    assets.set("/api/cog/assets/" + glb_path, boxGlb(min, max, extra));
    parts.push({
      part_id: id, anchor, glb_path,
      material_hint: {
        base_color_hex: id === "deck_plate" ? "#141518" : "#222428",
        metalness: 0.05, roughness: 0.85,
      },
      instances: instances.map((item, i) => ({
        instance_id: id + "_" + i, position_mm: [0, 0, 0], rotation_deg: [0, 0, 0], ...item,
      })),
    });
  }
  add("deck_plate", "frame", [-30, -3, -30], [430, 0, 430]);
  add("sentry_cam_mount", "frame", [-27, 0, -40], [27, 6, 40], [{ position_mm: [200, 508, 200] }]);
  add("z_carriage_plate", "carriage", [-31.4, -101.1, -16], [31.4, 42, -12]);
  add("solenoid_mount", "carriage", [-23, -100.1, -12], [23, -66.1, -8]);
  // Two lands separated by a cable window, with the root below both.
  add("hand_cam_bracket", "carriage", [-27, -40.4, -12], [-11, -36.4, 72], [{}], [
    [[11, -40.4, -12], [27, -36.4, 72]], [[-23, -58, -12], [23, -40.4, -8]],
  ]);
  add("umbilical_anchor", "carriage", [-19, -58, -54.25], [19, -29.75, -16]);
  const stations = ["a", "b"].map((slot_id, i) => ({
    slot_id, instance_id: slot_id, position_mm: [44 + 104 * i, 0, 88], rotation_deg: [0, 0, 0],
  }));
  for (const id of ["phone_vise_base", "phone_vise_jaw_x", "phone_vise_jaw_y"]) {
    add(id, "slot", [-1, 0, -1], [1, 2, 1], stations.map(({ slot_id }) => ({ slot_id })));
  }
  const transform = (offset_mm, x = 0, y = 0, z = 0) => ({
    offset_mm, coefficients: [[x, 0, 0], [0, 0, y], [0, z, 0]],
  });
  const manifest = {
    available: true, schema_version: "2.0.0", unit: "mm", up_axis: "Y", parts,
    anchor_bindings: {
      frame: { position_mm: [0, 0, 0] }, carriage: { offset_from_state_tick_mm: [0, 146, 0] },
      slot: { phone_lift_mm: 4.5, stations, clamp_kinematics: {
        phone_center: transform([-40, 4.5, 86], 0.5, 0.5, -0.5),
        phone_vise_base: transform([0, 0, 0]),
        phone_vise_jaw_x: transform([-40, 0, 86], 1),
        phone_vise_jaw_y: transform([-4, 0, 86], 0, 0, -1),
        fully_open: {
          phone_vise_jaw_x: transform([42, 0, 86]), phone_vise_jaw_y: transform([-4, 0, -88]),
        },
        fully_open_hardware_delta_mm: { phone_vise_jaw_x: { knob: [0, 0.7, 0] } },
        hardware_local: [{
          name: "knob", parent_part_id: "phone_vise_jaw_x", head_center_mm: [-4.5, 6.7, 10],
          diameter_mm: 7, head_depth_mm: 4, shaft_length_mm: 12,
          drive: "hex_socket", thread: "M4", screw_axis: [0, -1, 0],
          bbox_center_mm: [-4.5, 0.7, 10], bbox_size_mm: [7, 16, 7],
        }],
      } },
    },
    optics: {
      sentry_frame_mm: [200, 460, 200], hand_carriage_mm: [0, -68, 45.203864],
      hand_cam_mount_face_carriage_mm: [0, -40.4, 45.203864], hand_cam_standoff_mm: 4,
    },
  };
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/cog/manifest") return Response.json(manifest);
    await beforeAsset?.(url);
    return assets.has(url) ? new Response(assets.get(url)) : new Response(null, { status: 404 });
  });
  const ctx = new Proxy({}, { get: () => () => {} });
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
  const gantry = new GantryBuilder({ x_min: 0, y_min: 0, x_max: 400, y_max: 400 });
  const phones = new Map(stations.map(({ slot_id }, i) => [slot_id, new PhoneSlotMesh({
    slot_id, station_mm: [44 + 104 * i, 88], mock_mode: "target_grid", finish: "#938B81",
    physical_size_mm: [71.5, 149.6, 8.25], corner_radius_mm: 9, cutout: "pill",
    bezel_mm: [1.44, 1.44, 1.44, 1.44], pose: { center_mm: [39.75 + 104 * i, 99.2], yaw_deg: 0 },
    screen_resolution: [1206, 2622],
  })]));
  const manager = new CogOverlayManager(gantry, phones);
  t.after(() => {
    manager.dispose();
    gantry.dispose();
    for (const phone of phones.values()) phone.dispose();
    delete globalThis.document;
  });
  return { manager, phones, gantry, manifest, fetch, assets, add };
}

const world = obj => obj.getWorldPosition(new THREE.Vector3());
const mesh = obj => obj.getObjectByProperty("isMesh", true);
function near(n, expected) { assert.ok(Math.abs(n - expected) < 1e-4, n + " vs " + expected); }

test("one actuator, seated PCB and both clear optical axes follow the v2 datums", async t => {
  const { manager, gantry, fetch, assets } = fixture(t);
  await manager.load();
  const root = gantry.root;
  assert.equal(root.getObjectsByProperty("name", "Z plunger").length, 1);
  assert.deepEqual(gantry.mounts.position, [200, 200, 460]);
  assert.deepEqual(gantry.mounts.handOffset, [0, 45.203864, 78]);
  for (const [x, y, height] of [[0, 0, 0], [247.6, 97.85, 12.6], [350, 104.5, 14]]) {
    gantry.updatePose(x, y, !!height, height);
    root.updateMatrixWorld(true);
    assert.deepEqual(world(root.getObjectByName("solenoid_mount_0")).toArray(), [x, 146, y]);
    const tip = new THREE.Box3().setFromObject(root.getObjectByName("Z plunger"), true);
    near(tip.min.y, height || 21.9);
    near(tip.getCenter(new THREE.Vector3()).x, x);
    near(tip.getCenter(new THREE.Vector3()).z, y);
    const pcb = root.getObjectByName("Hand camera PCB");
    const board = pcb.children.find(m => m.material?.color.getHex() === 0x315953);
    const bracket = new THREE.Box3().setFromObject(root.getObjectByName("hand_cam_bracket_0"));
    near(bracket.min.y, 88);
    const pcbBox = new THREE.Box3().setFromObject(board, true);
    near(pcbBox.max.y, 101.6);
    near(pcbBox.min.y, 100);
    near(pcbBox.max.x - pcbBox.min.x, 38);
    near(pcbBox.max.z - pcbBox.min.z, 38);
    const posts = pcb.getObjectByName("M3 camera standoffs");
    assert.equal(posts.count, 4);
    const positions = new Set();
    for (let i = 0; i < posts.count; i++) {
      const matrix = new THREE.Matrix4();
      posts.getMatrixAt(i, matrix);
      const box = new THREE.Box3().setFromBufferAttribute(posts.geometry.attributes.position)
        .applyMatrix4(matrix.premultiply(posts.matrixWorld));
      near(box.min.y, pcbBox.max.y);
      near(box.max.y, 105.6);
      near(box.max.x - box.min.x, 5);
      const p = box.getCenter(new THREE.Vector3()).sub(world(pcb));
      near(Math.abs(p.x), 17);
      near(Math.abs(p.z), 17);
      positions.add([Math.sign(p.x), Math.sign(p.z)].join());
    }
    assert.equal(positions.size, 4);
    const actuator = root.getObjectByName("Fitted actuator");
    for (const sign of [-1, 1]) {
      const bolt = new THREE.Raycaster(new THREE.Vector3(x + sign * 13, 146 - 52, y),
        new THREE.Vector3(0, 0, -1), 0, 12);
      near(bolt.intersectObject(actuator)[0].point.z, y - 8 + 0.5 + 3.2 + 0.04);
    }
    for (const [name, axis, origin, target] of [
      ["Sentry optics", [0, -1, 0], [200, 460, 200], [200, 0, 200]],
      ["Eye-in-hand optics", [0, 0, 1], [x, 78, y + 45.203864], [x, 13, y]],
    ]) {
      const lens = root.getObjectByName(name);
      const point = world(lens);
      near(point.distanceTo(new THREE.Vector3(...origin)), 0);
      const dir = new THREE.Vector3(...axis).transformDirection(lens.matrixWorld);
      near(dir.angleTo(new THREE.Vector3(...target).sub(point)), 0);
      const ray = new THREE.Raycaster(point, dir, 0, 25);
      assert.equal(ray.intersectObject(root).filter(h => h.object.isMesh).length, 0);
    }
  }
  assert.equal(fetch.mock.callCount(), assets.size + 1);
});

test("the optical datums and post height can change independently of the flange", async t => {
  const { manager, gantry, manifest } = fixture(t);
  manifest.optics.hand_cam_standoff_mm = 6;
  manifest.optics.hand_carriage_mm = [0, -70, 46];
  manifest.optics.hand_cam_mount_face_carriage_mm[2] = 46;
  await manager.load();
  const pcb = gantry.root.getObjectByName("Hand camera PCB");
  near(world(pcb).y, 99.6);
  near(world(pcb).z, 46);
  const posts = new THREE.Box3().setFromObject(pcb.getObjectByName("M3 camera standoffs"));
  near(posts.min.y, 99.6);
  near(posts.max.y, 105.6);
  assert.deepEqual(gantry.mounts.handOffset, [0, 46, 76]);
});

test("a mount datum on the low flange is rejected before presenting the first frame", async t => {
  const { manager, gantry, manifest } = fixture(t);
  manifest.optics.hand_cam_mount_face_carriage_mm[1] = -58;
  await assert.rejects(manager.load(), /camera face/);
  assert.equal(gantry.root.getObjectByName("Cog frame"), undefined);
});

test("boom lands on the mast and both M5 heads face down under the camera plate", async t => {
  const { manager, gantry } = fixture(t);
  await manager.load();
  gantry.root.updateMatrixWorld(true);
  const boom = gantry.root.getObjectByName("Sentry boom");
  const profile = boom.children.find(m => m.material?.vertexColors);
  const bounds = new THREE.Box3().setFromObject(profile, true);
  near(bounds.min.z, -90);
  near(bounds.max.z, 240);
  const plate = new THREE.Box3().setFromObject(gantry.root.getObjectByName("sentry_cam_mount_0"));
  near(bounds.max.z, plate.max.z);
  for (const z of [170, 230]) {
    const under = (x, y) => new THREE.Raycaster(
      new THREE.Vector3(x, y, z), new THREE.Vector3(0, 1, 0), 0, 20,
    );
    near(under(206, 505).intersectObject(profile)[0].point.y, plate.max.y);
    near(under(200, 500).intersectObject(boom)[0].point.y, plate.min.y - 2.23);
    near(under(200, 500).intersectObject(profile)[0].point.y, plate.max.y + 5.95);
  }
});

test("fixed bases, moving jaws, display UVs and open positions survive replacement", async t => {
  const { manager, phones, gantry } = fixture(t);
  await manager.load();
  const node = id => gantry.root.getObjectByName(id + "_0");
  const phone = phones.get("a");
  const base = node("phone_vise_base"), x = node("phone_vise_jaw_x"), y = node("phone_vise_jaw_y");
  const knob = x.getObjectByName("Vise knob");
  for (const [cutout, size, bezel, radius] of [
    ["pill", [71.5, 149.6, 8.25], [1.44, 1.44, 1.44, 1.44], 9],
    ["waterdrop", [76.5, 168, 8.9], [3.2, 2.6, 7.8, 2.6], 5],
    ["punch_hole", [71.2, 152.3, 8.1], [1.38, 1.38, 1.38, 1.38], 7.5],
    ["none", [68, 138, 9.5], [13, 3, 14, 3], 3],
  ]) {
    const [w, h, thickness] = size;
    const [top, right, bottom, left] = bezel;
    const pose = { center_mm: [4 + w / 2, 174 - h / 2], yaw_deg: 0 };
    phone.syncSlot({ ...phone.slot, pose, cutout, physical_size_mm: size, bezel_mm: bezel, corner_radius_mm: radius });
    manager.sync();
    assert.deepEqual(world(base).toArray(), [44, 0, 88]);
    assert.deepEqual(x.position.toArray(), [w - 40, 0, 86]);
    assert.deepEqual(y.position.toArray(), [-4, 0, 86 - h]);
    near(phone.screenHeight, 4.5 + thickness);
    near(world(phone.group).y, 4.5 + thickness / 2);
    const screen = phone.group.getObjectByName("Active display");
    screen.updateWorldMatrix(true, false);
    const { position, uv } = screen.geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      const p = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(screen.matrixWorld);
      near(p.x, 4 + left + uv.getX(i) * (w - left - right));
      near(p.z, 174 - bottom - uv.getY(i) * (h - top - bottom));
      near(p.y, phone.screenHeight);
    }
  }
  phone.syncSlot({ ...phone.slot, pose: { center_mm: [41, 106], yaw_deg: 3 } });
  manager.sync();
  near(world(phone.group).x, 41);
  assert.deepEqual(world(base).toArray(), [44, 0, 88]);
  phones.delete("a");
  phone.group.removeFromParent();
  manager.sync();
  assert.deepEqual(x.position.toArray(), [42, 0, 86]);
  assert.deepEqual(y.position.toArray(), [-4, 0, -88]);
  near(knob.position.y, 0.7);
  phones.set("a", phone);
  manager.sync();
  near(knob.position.y, 0);
});

test("the two printed drive levels use their actual shaft centres across the entire XY travel", async t => {
  const { add, manager, gantry, manifest } = fixture(t);
  const r = 40 / (2 * Math.PI);
  manifest.drivetrain = {
    motor: "17HS4401",
    motors: [-1, 1].map((side, i) => ({
      mount_id: "nema17_corner_mount_" + i, socket_axis: side < 0 ? "-X" : "+X",
      cable_id: "motor_cable_" + i, shaft_mm: [200 + 303 * side, 109 + i * 44, -45],
    })),
    guides: { model: "MGN12H", count: 3, length_mm: 500 },
    belt: { model: "2GT-6mm", planes_y_mm: [124, 168], stock_length_mm: 4000 },
    pulleys: { teeth: 20, count: 2, bore_mm: 5 },
    idlers: { teeth: 20, count: 6, bore_mm: 5, front: 4, bridge: 2 },
  };
  const corners = (z, rightY) => [
    { position_mm: [-66, 109, z], rotation_deg: [0, 180, 0] },
    { position_mm: [466, rightY, z] },
  ];
  add("nema17_corner_mount", "frame", [0, -97, -36], [65, 6, 36], corners(-45, 153));
  add("idler_corner_mount", "frame", [0, -97, -36], [65, 6, 36], corners(414, 109));
  const drives = () => gantry.root.getObjectsByProperty("name", "Drive pulley")
    .sort((a, b) => a.position.x - b.position.x);
  await manager.load();
  const [left, right] = drives();
  assert.equal(drives().length, 2);
  near(world(left).distanceTo(new THREE.Vector3(-103, 124, -45)), 0);
  near(world(right).distanceTo(new THREE.Vector3(503, 168, -45)), 0);
  const fixed = gantry.root.getObjectByName("Fixed drive");
  gantry.root.updateMatrixWorld(true);
  const named = name => fixed.getObjectsByProperty("name", name);
  const tensioners = named("Tension pulley");
  assert.equal(tensioners.length, 4);
  // Probe the outer belt surface between the flanges. An uncovered drum
  // would give pitch radius minus half the belt thickness.
  const checkWrap = (centre, degrees) => {
    const angle = THREE.MathUtils.degToRad(degrees);
    const radial = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    const origin = centre.clone().addScaledVector(radial, 12);
    const ray = new THREE.Raycaster(origin, radial.negate(), 0, 5);
    near(ray.intersectObject(fixed)[0].point.distanceTo(centre), r + 0.7);
  };
  for (const motor of [left, right]) {
    for (const angle of [225, 270, 315]) checkWrap(world(motor), angle);
  }
  for (const x of [-103, 503]) {
    for (const y of [124, 168]) {
      const axis = new THREE.Vector3(x, y, 414);
      assert.ok(tensioners.some(t => world(t).distanceTo(axis) < 1e-4));
      checkWrap(axis, x < 0 ? 135 : 45);
    }
  }
  const rear = named("Motor tangent"), front = named("Return tangent");
  assert.equal(rear.length, 2);
  assert.equal(front.length, 2);
  for (const y of [0, 0.5, 88, 200, 312, 399.5, 400]) {
    gantry.updatePose(400 - y, y, false);
    gantry.root.updateMatrixWorld(true);
    for (const [i, side] of [-1, 1].entries()) {
      const motor = world([left, right][i]);
      const start = new THREE.Box3().setFromObject(rear[i]);
      const end = new THREE.Box3().setFromObject(front[i]);
      near(rear[i].position.x, motor.x - side * r);
      near(front[i].position.x, 400 - motor.x - side * r);
      near(rear[i].position.y, motor.y);
      near(front[i].position.y, motor.y);
      near(start.min.z, motor.z);
      near(start.max.z, y - 24 - r);
      near(end.min.z, y - (i ? 24 - r : 2));
      near(end.max.z, 414);
      near(rear[i].scale.z + front[i].scale.z, i ? 459 - 2 * r : 437 - r);
    }
  }
  // No obsolete stationary posts or outrigger blocks inside the Y rails.
  for (const x of [-44, 444]) {
    for (const z of [-95, 414]) {
      const ray = new THREE.Raycaster(new THREE.Vector3(x, 190, z), new THREE.Vector3(0, -1, 0), 0, 105);
      assert.equal(ray.intersectObject(fixed).length, 0);
    }
  }
  // At full travel the 54 mm Z plate must clear the return wheel cheeks.
  const beam = gantry.root.getObjectByName("Moving drive");
  assert.equal(beam.getObjectsByProperty("name", "Beam pulley").length, 2);
  for (const x of [0, 400]) {
    gantry.updatePose(x, 0, false);
    gantry.root.updateMatrixWorld(true);
    const edge = new THREE.Box3().setFromObject(gantry.root.getObjectByName("z_carriage_plate_0"));
    const testX = x === 0 ? edge.min.x + 0.5 : edge.max.x - 0.5;
    const ray = new THREE.Raycaster(
      new THREE.Vector3(testX, 116.5, edge.max.z), new THREE.Vector3(0, 0, -1), 0, 4,
    );
    assert.equal(ray.intersectObject(beam).length, 0);
  }
  gantry.updatePose(146, 100, false);
  near(-left.rotation.y, (146 + 100) / r);
  near(-right.rotation.y, (146 - 100) / r);
});

function wiredFixture(t) {
  const fixtureData = fixture(t);
  const { add, manifest } = fixtureData;
  add("y_rail_harness_clip", "frame", [-20, -52, -18], [0, 8, 18], [{ position_mm: [431, 110, 156] }]);
  add("open_electronics_mount", "frame", [-89, 0, -60], [151, 6, 94], [{ position_mm: [331, -110, 365] }]);
  manifest.wiring = {
    space: "frame", unit: "mm", up_axis: "Y", reference_xy_mm: [200, 200],
    umbilical_flat: {
      id: "umbilical_flat", section_mm: [12, 4], strip_mm: 0.15, length_mm: 1249.263706,
      points_mm: [[200,110,156],[91.5,110,156],[91.5,70,156],[420,70,156],[420,60,156],[420,38,156],
        [478,38,156],[478,18,156],[478,18,40],[478,-22,40],[478,-22,405],[478,-102,405],[462.4,-102,405]],
      motion_xy_coefficients: [[1,1],[0.5,1],[0.5,1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,0.5],[0,0.5],[0,0],[0,0],[0,0]],
      folds: [{ tangent_indices: [1,2], radius_mm: 20, outward: [-1,0,0] },
        { tangent_indices: [8,9], radius_mm: 20, outward: [0,0,-1] }],
      anchors: { umbilical_anchor: 0, y_rail_harness_clip: 4, right_outer_rail: 7, open_electronics_mount: 11 },
      clip_instance: "y_rail_harness_clip_0", rack_instance: "open_electronics_mount_0",
    },
    charging_cables: [{
      id: "a_charge", slot_id: "a", port_index: 0, through_deck_index: 2,
      slot_center_mm: [40.5,0,178], aperture_mm: [14,6], section_mm: [3,3],
      points_mm: [[39.75,8.625,174],[39.75,8.625,178],[39.75,0,178],[39.75,-36,178],
        [39.75,-36,285],[345,-36,285],[345,-17,285],[345,-17,378],[345,-43.5,378]],
    }],
    motor_cables: [{ id: "motor", section_mm: [4,4], points_mm: [[227,-55,344],[242,-55,344]] }],
    sentry_cable: { id: "sentry", section_mm: [4,4], points_mm: [[430,-49,320],[420,-49,320]] },
  };
  return fixtureData;
}

test("moving clip and both R20 folds follow independent axes without reallocating or stretching", async t => {
  const { manager, gantry, manifest } = wiredFixture(t);
  gantry.updatePose(120, 65, false);
  await manager.load();
  const lookup = name => gantry.root.getObjectByName(name);
  const clip = lookup("y_rail_harness_clip_0");
  near(world(clip).z, 21);
  const ribbon = lookup("umbilical_flat");
  const p = ribbon.geometry.attributes.position;
  const vertex = i => new THREE.Vector3().fromBufferAttribute(p, i);
  let initial;
  for (const [x, y] of [[0,0],[0,400],[400,400],[400,0],[170,55],[200,200]]) {
    gantry.updatePose(x, y, false);
    near(world(clip).distanceTo(new THREE.Vector3(431,110,y-44)), 0);
    assert.equal(ribbon.geometry.attributes.position, p);
    const centers = [];
    for (let i = 0; i < p.count; i += 8) centers.push(vertex(i).lerp(vertex(i + 4), 0.5));
    const length = centers.slice(1).reduce((sum, c, i) => sum + c.distanceTo(centers[i]), 0);
    initial ??= length;
    near(length, initial);
    // The six radiused corners shorten the sharp-corner polyline slightly.
    assert.ok(Math.abs(length / manifest.wiring.umbilical_flat.length_mm - 1) < 0.015);
    for (const pt of [[x,110,y-44],[x/2-28.5,90,y-44],[420,60,y-44],[478,-2,y/2-80],[462.4,-102,405]]) {
      const target = new THREE.Vector3(...pt);
      assert.ok(centers.some(c => c.distanceTo(target) < 1e-4), pt.join());
    }
    const aperture = new THREE.Box3().setFromPoints(Array.from({length:8}, (_,i) => vertex(i)));
    near(aperture.max.y - aperture.min.y, 4);
    near(aperture.max.z - aperture.min.z, 12);
  }
  const version = p.version;
  gantry.updatePose(200, 200, true);
  assert.equal(p.version, version);
  for (const name of ["umbilical_flat", "sentry", "motor", "a_charge"]) {
    lookup(name).traverse(o => assert.equal(o.layers.mask, 1));
  }
  near(new THREE.Box3().setFromObject(lookup("open_electronics_mount_0")).min.y, -110);
  const modules = new THREE.Box3().setFromObject(lookup("Open electronics"), true);
  near(modules.min.y, -110);
  near(modules.max.y, -30.5);
  assert.equal(lookup("Axial impeller"), undefined);
  assert.equal(lookup("Power controller"), undefined);
});

test("only the named frame clip follows Y at a non-default reference pose", async t => {
  const { manager, gantry, manifest } = wiredFixture(t);
  const clipPart = manifest.parts.find(p => p.part_id === "y_rail_harness_clip");
  const first = clipPart.instances[0];
  clipPart.instances.push({ ...first, instance_id: "selected", position_mm: [431, 110, 116] });
  manifest.wiring.umbilical_flat.clip_instance = "selected";
  manifest.wiring.reference_xy_mm = [130, 160];
  await manager.load();
  const clip = gantry.root.getObjectByName("selected");
  const fixed = gantry.root.getObjectByName(first.instance_id);
  const rack = gantry.root.getObjectByName(manifest.wiring.umbilical_flat.rack_instance);
  for (const [x, y] of [[0, 160], [400, 160], [400, 215], [0, 215], [0, 0], [0, 160]]) {
    gantry.updatePose(x, y, false);
    assert.deepEqual(clip.position.toArray(), [431, 110, 116 + y - 160]);
    assert.deepEqual(world(fixed).toArray(), first.position_mm);
    assert.deepEqual(world(rack).toArray(), [331, -110, 365]);
  }
});

test("two complete mounts dispose every shared buffer, texture and material exactly once", async t => {
  for (let pass = 0; pass < 2; pass++) {
    const { manager, gantry, phones } = wiredFixture(t);
    await manager.load();
    for (const phone of phones.values()) phone.group.removeFromParent();
    const resources = new Map();
    const record = obj => {
      if (!obj || resources.has(obj)) return;
      resources.set(obj, 0);
      obj.addEventListener("dispose", () => resources.set(obj, resources.get(obj) + 1));
    };
    gantry.root.traverse(obj => {
      if (obj.isInstancedMesh) record(obj);
      record(obj.geometry);
      for (const mat of [obj.material].flat()) {
        record(mat);
        record(mat?.map);
      }
    });
    manager.dispose();
    gantry.dispose();
    assert.equal(gantry.syncWiring, undefined);
    for (const [resource, count] of resources) assert.equal(count, 1, resource.type);
  }
});

test("charging plug follows profile changes and the stationary run terminates at the same header", async t => {
  const { manager, gantry, phones } = wiredFixture(t);
  await manager.load();
  const cable = gantry.root.getObjectByName("a_charge");
  const plug = cable.getObjectByName("90° USB-C");
  const lead = cable.children.find(obj => obj.isMesh);
  const previous = lead.geometry;
  const disposal = t.mock.method(previous, "dispose");
  near(world(plug).distanceTo(new THREE.Vector3(39.75, 8.625, 174)), 0);
  const a = phones.get("a");
  a.syncSlot({ ...a.slot, physical_size_mm: [76.5,168,8.9], pose: { center_mm: [42.25,90], yaw_deg: 0 } });
  manager.sync();
  near(world(plug).distanceTo(new THREE.Vector3(42.25, 8.95, 174)), 0);
  assert.equal(disposal.mock.callCount(), 1);
  const path = lead.geometry.parameters.path;
  near(path.getPoint(1).distanceTo(new THREE.Vector3(345,-43.5,378)), 0);
  phones.delete("a");
  manager.sync();
  assert.equal(cable.visible, false);
  phones.set("a", a);
  manager.sync();
  assert.equal(cable.visible, true);
});

test("shared PETG geometry and edges are released once", async t => {
  const { manager, gantry } = fixture(t);
  await manager.load();
  const [one, two] = [0, 1].map(i => mesh(gantry.root.getObjectByName("phone_vise_base_" + i)));
  assert.equal(one.material.color.getHexString(), "222428");
  near(one.material.roughness, 0.85);
  assert.equal(one.geometry, two.geometry);
  const disposals = [one.geometry, one.material, one.children[0].geometry].map(r => t.mock.method(r, "dispose"));
  manager.dispose();
  gantry.dispose();
  for (const dispose of disposals) assert.equal(dispose.mock.callCount(), 1);
});

test("missing export requests no GLB", async t => {
  const { manifest, manager, fetch, gantry } = fixture(t);
  manifest.available = false;
  assert.equal(await manager.load(), "degraded");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(gantry.xCarriage.children.length, 0);
});

test("a missing GLB rejects the entire assembly instead of reporting readiness", async t => {
  const { manager, assets, gantry } = fixture(t);
  assets.delete("/api/cog/assets/z_carriage_plate.glb");
  await assert.rejects(manager.load(), /z_carriage_plate.glb HTTP 404/);
  assert.equal(gantry.root.getObjectByName("Cog frame"), undefined);
  assert.equal(gantry.xCarriage.children.length, 0);
});

test("only an explicit available: false permits a basic chassis", async t => {
  const { manager, manifest } = fixture(t);
  delete manifest.available;
  await assert.rejects(manager.load(), /Expected a Cog/);
});

test("the last GLB gates mounting and uses the latest slot list and gantry position", async t => {
  const last = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const { manager, phones, gantry } = fixture(t, async url => {
    if (url.endsWith("/deck_plate.glb")) {
      requested.resolve();
      await last.promise;
    }
  });
  const loading = manager.load();
  await requested.promise;
  assert.equal(gantry.root.getObjectByName("Cog frame"), undefined);
  const phone = phones.get("a");
  phone.syncSlot({ ...phone.slot, physical_size_mm: [76.5, 168, 8.9], pose: { center_mm: [42.25, 90], yaw_deg: 0 } });
  gantry.updatePose(146, 87.7, false);
  last.resolve();
  assert.equal(await loading, "ready");
  assert.deepEqual(world(gantry.root.getObjectByName("z_carriage_plate_0")).toArray(), [146, 146, 87.7]);
  near(gantry.root.getObjectByName("phone_vise_jaw_x_0").position.x, 36.5);
  near(world(phone.group).x, 42.25);
});

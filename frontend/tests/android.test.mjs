import assert from "node:assert/strict";
import { after, test } from "node:test";
import { SRGBColorSpace } from "three";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { StageSocketClient } = await vite.ssrLoadModule("/src/services/stageSocket.ts");
const { PhoneSlotMesh } = await vite.ssrLoadModule("/src/scene/PhoneSlotMesh.ts");

test("only kind 2 goes to screen listeners, with its channel and no 20-byte header", t => {
  const WebSocket = globalThis.WebSocket;
  let socket;
  globalThis.window = { location: { protocol: "http:", host: "localhost" } };
  globalThis.WebSocket = class {
    constructor() { socket = this; }
    close() {}
  };
  const client = new StageSocketClient();
  t.after(() => {
    client.disconnect();
    delete globalThis.window;
    globalThis.WebSocket = WebSocket;
  });
  const frames = [];
  client.onMessage(() => assert.fail("binary message reached the JSON listener"));
  const unsubscribe = client.onScreenFrame((index, jpeg) => frames.push([index, ...jpeg]));
  client.connect();
  assert.equal(socket.binaryType, "arraybuffer");
  const packet = new Uint8Array(24);
  packet.set([1, 7]);
  packet.set([255, 216, 255, 217], 20);
  socket.onmessage({ data: packet.buffer });
  packet[0] = 2;
  socket.onmessage({ data: packet.buffer.slice(0, 20) });
  socket.onmessage({ data: packet.buffer });
  unsubscribe();
  socket.onmessage({ data: packet.buffer });
  assert.deepEqual(frames, [[7, 255, 216, 255, 217]]);
});

function display(t) {
  const text = [], draws = [], decodes = [], closed = [];
  const ctx = new Proxy({
    fillText: label => text.push(label),
    drawImage: image => draws.push(image.id),
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
  globalThis.createImageBitmap = blob => new Promise(resolve => {
    decodes.push({ blob, finish: id => resolve({
      id, width: 540, height: 1200, close: () => closed.push(id),
    }) });
  });
  const slot = {
    slot_id: "phone_01", slot_index: 7, adapter_type: "android_emulator",
    adapter_target: "grpc://localhost:8554", adapter_connected: true, mock_mode: "target_grid",
    physical_size_mm: [71.5, 149.6, 8.25], corner_radius_mm: 9, cutout: "pill", finish: "#938B81",
    bezel_mm: [1.44, 1.44, 1.44, 1.44], pose: { center_mm: [39.75, 99.2], yaw_deg: 0 },
    screen_resolution: [1206, 2622],
  };
  const phone = new PhoneSlotMesh(slot);
  const texture = phone.group.getObjectByName("Active display").material.map;
  t.after(() => {
    phone.dispose();
    delete globalThis.document;
    delete globalThis.createImageBitmap;
  });
  return { slot, phone, texture, text, draws, decodes, closed };
}

test("Android retains the newest waiting JPEG and paints upright on the calibrated mesh", async t => {
  const { phone, texture, text, draws, decodes, closed } = display(t);
  assert.deepEqual(text, ["等待 Android 画面接入…"]);
  const version = texture.version;
  const first = phone.applyScreenFrame(Uint8Array.of(1));
  await phone.applyScreenFrame(Uint8Array.of(2));
  await phone.applyScreenFrame(Uint8Array.of(3));
  assert.equal(decodes.length, 1);
  assert.equal(decodes[0].blob.type, "image/jpeg");
  decodes[0].finish(1);
  await Promise.resolve();
  assert.deepEqual([...new Uint8Array(await decodes[1].blob.arrayBuffer())], [3]);
  decodes[1].finish(3);
  await first;
  assert.deepEqual(draws, [1, 3]);
  assert.deepEqual(closed, [1, 3]);
  assert.equal(texture.version, version + 2);
  assert.equal(texture.colorSpace, SRGBColorSpace);
  assert.equal(texture.flipY, true);
  assert.deepEqual([texture.image.width, texture.image.height], [540, 1200]);
  phone.applyTouch("down", 5, 5);
  assert.equal(texture.version, version + 2);
});

test("late bitmaps cannot overwrite a new target or a restored mock phone", async t => {
  const { phone, slot, texture, text, draws, decodes, closed } = display(t);
  const first = phone.applyScreenFrame(Uint8Array.of(1));
  phone.syncSlot({ ...slot, adapter_target: "grpc://localhost:8556" });
  decodes[0].finish(1);
  await first;
  const second = phone.applyScreenFrame(Uint8Array.of(2));
  phone.syncSlot({ ...slot, adapter_type: "web_mock" });
  const version = texture.version;
  decodes[1].finish(2);
  await second;
  assert.deepEqual(draws, []);
  assert.deepEqual(closed, [1, 2]);
  assert.equal(texture.version, version);
  assert.equal(texture.image.width, 420);
  assert.ok(text.includes("phone_01"));
});

test("magic_cloth renders external JPEG frames upright and ignores local mock touches", async t => {
  const { phone, slot, texture, text, draws, decodes, closed } = display(t);
  phone.syncSlot({ ...slot, adapter_type: "magic_cloth", adapter_target: "http://127.0.0.1:8795" });
  assert.ok(text.includes("等待 Magic Cloth 画面接入…"));
  const version = texture.version;
  const p = phone.applyScreenFrame(Uint8Array.of(9));
  assert.equal(decodes.length, 1);
  decodes[0].finish(9);
  await p;
  assert.deepEqual(draws, [9]);
  assert.deepEqual(closed, [9]);
  assert.equal(texture.version, version + 1);
  assert.equal(texture.colorSpace, SRGBColorSpace);
  assert.equal(texture.flipY, true);
  phone.applyTouch("down", 5, 5);
  assert.equal(texture.version, version + 1);
});

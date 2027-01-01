"""Offline Android bridge checks using SDK wire messages and a mock controller."""

from __future__ import annotations

import asyncio
import io
import struct
from collections.abc import AsyncIterator, Callable
from itertools import chain, repeat
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import grpc
import httpx
import pytest
from fastapi import WebSocket
from fastapi.encoders import jsonable_encoder
from PIL import Image

from virtual_loom.adapters import android_stub
from virtual_loom.adapters._proto import emulator_controller_pb2 as pb
from virtual_loom.adapters.android_stub import AndroidEmulatorAdapter
from virtual_loom.adapters.emulator_auth import discover_token
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.app import create_app
from virtual_loom.routes.stage_ws import stage_websocket
from virtual_loom.schemas import (
    MachineConfig,
    SlotConfig,
    SlotPose,
    SlotUpsertRequest,
    VirtualRackConfig,
)
from virtual_loom.stage_bus import StageBus
from virtual_loom.world import WorldState

TARGET = "grpc://127.0.0.1:8554"


def _frame(rgb: bytes, width: int = 54, height: int = 120) -> pb.Image:
    return pb.Image(
        format=pb.ImageFormat(format=pb.ImageFormat.RGB888, width=width, height=height),
        image=rgb * (width * height),
    )


@pytest.fixture
def controller(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> MagicMock:
    # Isolate discovery from any actual emulator running on the developer's machine.
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    for key in (
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "ANDROID_EMULATOR_HOME",
        "ANDROID_USER_HOME",
        "XDG_RUNTIME_DIR",
    ):
        monkeypatch.setenv(key, str(tmp_path))
    stub = MagicMock()
    display = pb.DisplayConfiguration(width=1080, height=2400)
    stub.getDisplayConfigurations = AsyncMock(
        return_value=pb.DisplayConfigurations(displays=[display])
    )
    stub.getScreenshot = AsyncMock(return_value=_frame(b"\xff\xff\xff"))
    stub.sendTouch = AsyncMock(return_value=None)
    monkeypatch.setattr(android_stub, "EmulatorControllerStub", lambda channel: stub)
    return stub


async def _until(ready: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not ready():
            await asyncio.sleep(0.005)


def _touches(controller: MagicMock) -> list[pb.Touch]:
    return [call.args[0].touches[0] for call in controller.sendTouch.await_args_list]


@pytest.mark.parametrize("root", ["Temp", ".android"])
async def test_token_and_continuous_touch(controller: MagicMock, tmp_path: Path, root: str) -> None:
    ini = tmp_path / root / "avd/running/pid_123.ini"
    ini.parent.mkdir(parents=True)
    ini.write_text("grpc.port=8554\nport.serial=5554\ngrpc.token=local==\n", encoding="utf-8-sig")
    assert discover_token(TARGET, "emulator-5554") == "local=="
    assert discover_token(TARGET, "emulator-5556") is None
    assert discover_token("grpc://localhost:8555") is None
    assert discover_token("grpc://remote:8554") is None

    adapter = AndroidEmulatorAdapter("p", TARGET, "emulator-5554", screen_resolution=(1206, 2622))
    await adapter.start()
    try:
        await _until(lambda: adapter.connected)
        await adapter.inject_touch("down", 603, 1311, 7)
        await adapter.inject_touch("move", 402, 874, 7)
        await adapter.inject_touch("move", 804, 437, 7)
        await adapter.inject_touch("up", 1206, -10, 7)
        await _until(lambda: controller.sendTouch.await_count == 4)
        touches = _touches(controller)
        assert [(t.x, t.y) for t in touches] == [(540, 1200), (360, 800), (720, 400), (1079, 0)]
        assert [t.pressure for t in touches] == [100, 100, 100, 0]
        assert all(t.identifier == 7 and t.touch_major > 0 and t.touch_minor > 0 for t in touches)
        for rpc in (
            controller.getDisplayConfigurations,
            controller.getScreenshot,
            controller.streamScreenshot,
            controller.sendTouch,
        ):
            assert rpc.call_args.kwargs["metadata"] == (("authorization", "Bearer local=="),)
    finally:
        await adapter.stop()


async def test_stream_poll_fallback_and_binary_header(controller: MagicMock) -> None:
    controller.getDisplayConfigurations.return_value = pb.DisplayConfigurations()
    full = _frame(b"\xff\x00\x00", 1080, 2400)
    blue = _frame(b"\x00\x00\xff")
    controller.getScreenshot.side_effect = chain([full, full], repeat(blue))

    async def stream() -> AsyncIterator[pb.Image]:
        yield _frame(b"\x00\xff\x00")
        raise grpc.RpcError()

    controller.streamScreenshot.return_value.__aiter__.side_effect = stream
    bus = StageBus()
    viewer = AsyncMock(spec=WebSocket)
    bus.add(viewer)
    adapter = AndroidEmulatorAdapter("p", slot_index=6, bus=bus)
    await adapter.start()
    try:
        await _until(lambda: viewer.send_bytes.await_count == 3)
        assert not controller.getScreenshot.await_args_list[0].args[0].width
        assert controller.getScreenshot.await_args.kwargs["metadata"] == ()
        for index, call in enumerate(viewer.send_bytes.await_args_list):
            packet = call.args[0]
            kind, channel, reserved, seq, ts_ms, flags = struct.unpack("<BBHIQI", packet[:20])
            assert (kind, channel, reserved, seq, flags) == (2, 6, 0, index + 1, 0)
            assert ts_ms > 0
            with Image.open(io.BytesIO(packet[20:])) as image:
                assert image.format == "JPEG" and image.getpixel((0, 0))[index] > 245
                if index == 0:
                    assert image.size == (540, 1200)
        await adapter.inject_touch("down", 540, 1200)
        await _until(lambda: controller.sendTouch.await_count > 0)
        touch = _touches(controller)[0]
        assert (touch.x, touch.y) == (540, 1200)  # Native display, not the scaled preview.
    finally:
        await adapter.stop()
        bus.remove(viewer)
    assert _touches(controller)[-1].pressure == 0


async def test_reconnect_retries_release_before_accepting_input(controller: MagicMock) -> None:
    # Down can reach Android just before the connection fails. The first up fails too.
    unavailable = grpc.aio.AioRpcError(grpc.StatusCode.UNAVAILABLE, (), (), "private detail")
    controller.sendTouch.side_effect = [unavailable, unavailable, None]
    status = AsyncMock()
    adapter = AndroidEmulatorAdapter("p", on_status=status)
    await adapter.start()
    try:
        await _until(lambda: adapter.connected)
        await adapter.inject_touch("down", 300, 900, 4)
        await adapter.inject_touch("move", 400, 901, 4)
        await _until(lambda: status.await_count >= 3)
        assert [c.args[1] for c in status.await_args_list[:3]] == [True, False, True]
        error = status.await_args_list[1].args[2]
        assert "UNAVAILABLE" in error and "private detail" not in error
        assert controller.getDisplayConfigurations.await_count == 2
        assert [(t.identifier, t.pressure) for t in _touches(controller)] == [
            (4, 100),
            (4, 0),
            (4, 0),
        ]
    finally:
        await adapter.stop()


async def test_rest_switch_and_static_screen_replay(controller: MagicMock) -> None:
    pose = SlotPose(center_mm=(50, 100))
    rack = VirtualRackConfig(slots=[SlotConfig(slot_id=name, pose=pose) for name in ("a", "b")])
    app = create_app(rack, start_grbl_server=False, start_sim_loop=False)
    transport = httpx.ASGITransport(app=app)
    url = "/api/slots/b"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://test") as client,
    ):
        await client.delete("/api/slots/a")
        observer = AsyncMock(spec=WebSocket)
        app.state.stage_bus.add(observer)
        body = {"adapter_type": "android_emulator", "adapter_target": TARGET}
        assert (await client.patch(url, json=body)).status_code == 200
        first = app.state.adapters.get("b")
        await _until(lambda: observer.send_bytes.await_count == 1)
        slot = (await client.get("/api/slots")).json()[0]
        assert slot["adapter_connected"] and slot["adapter_target"] == TARGET
        assert slot["slot_index"] == 1 and slot["adapter_type"] == "android_emulator"
        update = jsonable_encoder(observer.send_json.await_args.args[0])
        assert update == {"type": "slots_updated", "slots": [slot]}
        app.state.stage_bus.remove(observer)

        # A new viewer should see the cached JPEG even if no pixels have changed.
        viewer = AsyncMock(spec=WebSocket)
        viewer.app = app
        viewer.receive.return_value = {"type": "websocket.disconnect"}
        await stage_websocket(viewer)
        init = viewer.send_json.await_args.args[0]
        assert init["type"] == "world_init" and init["slots"][0]["slot_index"] == 1
        packet = viewer.send_bytes.await_args.args[0]
        assert packet[:2] == b"\x02\x01" and packet[20:] == first.get_latest_frame_jpeg()

        for method, port in [(client.patch, 8555), (client.put, 8556)]:
            result = await method(url, json={"adapter_target": f"localhost:{port}"})
            assert result.json()["adapter_target"] == f"grpc://localhost:{port}"
            assert not first.connected and first.get_latest_frame_jpeg() is None
            first = app.state.adapters.get("b")
            await _until(lambda current=first: current.connected)
        assert (
            await client.patch(url, json={"adapter_target": "grpc://user@host:1"})
        ).status_code == 422
        result = await client.put(
            url, json={"adapter_type": "web_mock", "mock_mode": "feed_scroll"}
        )
        assert result.json()["adapter_target"] == "internal://mock-phone/b"
        assert isinstance(app.state.adapters.get("b"), WebMockAdapter)
        assert not first.connected


async def test_switch_during_contact_does_not_block_motion(controller: MagicMock) -> None:
    pending = asyncio.Event()

    async def stalled_rpc(event: pb.TouchEvent, **kwargs: object) -> None:
        if event.touches[0].pressure:
            await pending.wait()

    controller.sendTouch.side_effect = stalled_rpc
    config = SlotConfig(
        slot_id="phone", pose=SlotPose(center_mm=(50, 100)), adapter_type="android_emulator"
    )
    app = create_app(VirtualRackConfig(slots=[config]), start_grbl_server=False, start_sim_loop=False)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as api,
    ):
        router = app.state.touch_router
        await _until(lambda: app.state.world.slots["phone"].adapter_connected)
        # The first network call remains pending while simulation steps continue.
        async with asyncio.timeout(1):
            await router.update(50, 100, True)
            await _until(lambda: controller.sendTouch.await_count == 1)
            await asyncio.sleep(0.01)
            await router.update(55, 100, True)
            assert router.last_uv == (615, 1200)
        response = await api.patch("/api/slots/phone", json={"adapter_type": "web_mock"})
        assert response.status_code == 200
        assert [t.pressure for t in _touches(controller)] == [100, 0]
        mock = app.state.adapters.get("phone")
        await router.update(55, 100, True)
        await router.update(55, 100, False)
        assert [event[0] for event in mock.events] == ["down", "up"]


async def test_upsert_slot_preserves_adapter_when_omitted(controller: MagicMock) -> None:
    config = SlotConfig(
        slot_id="phone",
        pose=SlotPose(center_mm=(50, 100)),
        adapter_type="android_emulator",
        adapter_target=TARGET,
        adb_serial="emulator-5554",
    )
    app = create_app(VirtualRackConfig(slots=[config]), start_grbl_server=False, start_sim_loop=False)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as api,
    ):
        await _until(lambda: app.state.world.slots["phone"].adapter_connected)
        original = app.state.adapters.get("phone")
        payload = {
            "screen_resolution": [1080, 2400],
            "physical_size_mm": [71.5, 149.6, 8.2],
            "calibration_points": {
                "pixel": [[0, 0], [1080, 0], [1080, 2400], [0, 2400]],
                "physical_mm": [[15, 25], [86, 25], [86, 174], [15, 174]],
            },
        }
        response = await api.put("/api/slots/phone", json=payload)
        assert response.status_code == 200
        body = response.json()
        assert body["adapter_type"] == "android_emulator"
        assert body["adapter_target"] == TARGET
        assert body["adb_serial"] == "emulator-5554"
        assert body["adapter_connected"] is True
        assert app.state.adapters.get("phone") is original


async def test_slow_stage_viewer_cannot_block_ticks_or_other_viewers() -> None:
    bus = StageBus()
    slow, normal = AsyncMock(spec=WebSocket), AsyncMock(spec=WebSocket)
    stalled = asyncio.Event()

    async def block(*args: object) -> None:
        await stalled.wait()

    slow.send_bytes.side_effect = slow.send_json.side_effect = block
    bus.add(slow)
    bus.add(normal)
    try:
        async with asyncio.timeout(0.5):
            await bus.broadcast_bytes(bus.screen_frame(0, b"jpeg"))
            await _until(lambda: slow.send_bytes.await_count == 1)
            await bus.broadcast_json({"type": "state_tick"})
            await _until(lambda: normal.send_json.await_count == 1)
        normal.send_bytes.assert_awaited_once()
        slow.send_json.assert_not_awaited()
    finally:
        bus.remove(normal)
        bus.remove(slow)


def test_upsert_slot_adapter_switch_and_target_change_resets_connection() -> None:
    rack = VirtualRackConfig(
        slots=[
            SlotConfig(
                slot_id="phone",
                pose=SlotPose(center_mm=(50.0, 100.0)),
                adapter_type="android_emulator",
                adapter_target=TARGET,
                adb_serial="emulator-5554",
            )
        ]
    )
    world = WorldState(rack, MachineConfig())
    slot = world.slots["phone"]
    slot.adapter_connected = True
    slot.adapter_error = "stale error"

    # Changing adapter_target via PUT resets adapter_connected and adapter_error.
    retargeted = world.upsert_slot(
        "phone",
        SlotUpsertRequest(
            pose=SlotPose(center_mm=(50.0, 100.0)),
            adapter_target="grpc://127.0.0.1:8555",
        ),
    )
    assert retargeted.adapter_type == "android_emulator"
    assert retargeted.adapter_target == "grpc://127.0.0.1:8555"
    assert retargeted.adb_serial == "emulator-5554"
    assert retargeted.adapter_connected is False
    assert retargeted.adapter_error is None

    # Changing adb_serial via PUT also resets connection state.
    retargeted.adapter_connected = True
    retargeted.adapter_error = "old"
    reserialed = world.upsert_slot(
        "phone",
        SlotUpsertRequest(
            pose=SlotPose(center_mm=(50.0, 100.0)),
            adb_serial="emulator-5556",
        ),
    )
    assert reserialed.adapter_target == "grpc://127.0.0.1:8555"
    assert reserialed.adb_serial == "emulator-5556"
    assert reserialed.adapter_connected is False
    assert reserialed.adapter_error is None

    # Switching to web_mock via PUT must not inherit grpc target or adb_serial.
    switched = world.upsert_slot(
        "phone",
        SlotUpsertRequest(
            pose=SlotPose(center_mm=(50.0, 100.0)),
            adapter_type="web_mock",
        ),
    )
    assert switched.adapter_type == "web_mock"
    assert switched.adapter_target == "internal://mock-phone/phone"
    assert switched.adb_serial is None
    assert switched.adapter_connected is True
    assert switched.adapter_error is None

"""End-to-end test: real TCP GRBL socket -> 60Hz interpolation -> TouchRouter -> WebMockAdapter."""

from __future__ import annotations

import asyncio
import contextlib

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.app import _simulation_loop
from virtual_loom.grbl_server import GrblMotionEngine, GrblTcpServer
from virtual_loom.schemas import MachineConfig, SlotConfig, SlotPose, VirtualRackConfig
from virtual_loom.stage_bus import StageBus
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


async def test_mock_events_keep_only_latest_2000_touches() -> None:
    mock = WebMockAdapter("phone")
    for i in range(2005):
        await mock.inject_touch("move", i, 10)
    assert len(mock.events) == 2000
    assert mock.events[0] == ("move", 5, 10, 0)
    assert mock.events[-1] == ("move", 2004, 10, 0)
    assert mock.events[-2:] == [("move", 2003, 10, 0), ("move", 2004, 10, 0)]


async def test_ensure_slot_invalidates_cached_jpeg_on_resize_and_mode_change() -> None:
    rack = VirtualRackConfig(
        slots=[SlotConfig(slot_id="phone", pose=SlotPose(center_mm=(0, 0)))]
    )
    slot = WorldState(rack, MachineConfig()).list_slots()[0]
    adapters = DeviceAdapterManager()
    mock = await adapters.ensure_slot(slot)
    assert isinstance(mock, WebMockAdapter)
    await mock.inject_touch("down", 200, 400)
    original = mock.get_latest_frame_jpeg()
    assert original and original.startswith(b"\xff\xd8")
    assert await adapters.ensure_slot(slot) is mock
    assert mock.get_latest_frame_jpeg() is original

    slot.screen_resolution = (720, 1600)
    assert await adapters.ensure_slot(slot) is mock
    resized = mock.get_latest_frame_jpeg()
    assert resized and resized != original
    slot.mock_mode = "feed_scroll"
    assert await adapters.ensure_slot(slot) is mock
    feed = mock.get_latest_frame_jpeg()
    assert feed and feed != resized
    await adapters.stop_all()


async def test_web_mock_e2e_tap_and_swipe_over_tcp() -> None:
    rack = VirtualRackConfig(
        slots=[
            SlotConfig(
                slot_id="phone_01",
                pose=SlotPose(center_mm=(56.0, 100.0), yaw_deg=0.0),
                physical_size_mm=(72.0, 160.0, 8.2),
                screen_resolution=(1080, 2400),
            )
        ]
    )
    rack.simulation.time_scale = 5.0
    world = WorldState(rack, MachineConfig())
    adapters = DeviceAdapterManager()
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    engine = GrblMotionEngine(world, router)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()

    sim_task = asyncio.create_task(_simulation_loop(engine, world, StageBus()))

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        banner = await asyncio.wait_for(reader.readline(), timeout=2.0)
        assert b"Grbl 1.1h" in banner

        commands = [
            "G21",
            "G90",
            "G0 X56.0 Y100.0",
            "M3 S1000",
            "G4 P0.025",
            "G1 X56.0 Y140.0 F6000",
            "M5",
            "G4 P0.025",
        ]
        for cmd in commands:
            writer.write((cmd + "\n").encode("ascii"))
            await writer.drain()
            resp = await asyncio.wait_for(reader.readline(), timeout=3.0)
            assert resp == b"ok\r\n"

        mock = adapters.get("phone_01")
        assert isinstance(mock, WebMockAdapter)
        actions = [ev[0] for ev in mock.events]
        assert actions[0] == "down"
        assert "move" in actions
        assert actions[-1] == "up"
        assert mock.events[0][1] == 540
        assert mock.events[0][2] == 1200
        assert mock.events[-1][2] > 1200

        writer.close()
        await writer.wait_closed()
    finally:
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()
        await adapters.stop_all()

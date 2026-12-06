"""End-to-end test: real TCP GRBL socket -> 60Hz interpolation -> TouchRouter -> WebMockAdapter."""

from __future__ import annotations

import asyncio
import contextlib

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.grbl_server import GrblMotionEngine, GrblTcpServer
from virtual_loom.schemas import MachineConfig, SlotConfig, SlotPose, VirtualRackConfig
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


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
    rack.simulation.time_scale = 30.0
    world = WorldState(rack, MachineConfig())
    adapters = DeviceAdapterManager()
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    engine = GrblMotionEngine(world, router)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()

    stop_ev = asyncio.Event()

    async def sim_loop() -> None:
        while not stop_ev.is_set():
            await engine.step(1.0 / 60.0)
            await asyncio.sleep(1.0 / 120.0)

    sim_task = asyncio.create_task(sim_loop())

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        banner = await asyncio.wait_for(reader.readline(), timeout=2.0)
        assert b"Grbl 1.1h" in banner

        commands = [
            "G21",
            "G90",
            "G0 X56.0 Y100.0",
            "M3 S1000",
            "G1 X56.0 Y140.0 F6000",
            "M5",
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
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()
        await adapters.stop_all()

"""Tests for virtual GRBL 1.1h TCP server, 60Hz interpolation, and fault injection."""

from __future__ import annotations

import asyncio
import contextlib
import time

import httpx

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.app import create_app
from virtual_loom.grbl_server import GrblMotionEngine, GrblTcpServer
from virtual_loom.schemas import MachineConfig, VirtualRackConfig
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


async def _run_sim_loop(engine: GrblMotionEngine, stop_event: asyncio.Event) -> None:
    while not stop_event.is_set():
        await engine.step(1.0 / 60.0)
        await asyncio.sleep(1.0 / 120.0)


def _make_engine(time_scale: float = 10.0) -> tuple[WorldState, GrblMotionEngine]:
    rack = VirtualRackConfig()
    rack.simulation.time_scale = time_scale
    machine = MachineConfig()
    world = WorldState(rack, machine)
    adapters = DeviceAdapterManager()
    router = TouchRouter(world, adapters)
    engine = GrblMotionEngine(world, router)
    return world, engine


async def test_grbl_handshake_move_and_realtime_status() -> None:
    world, engine = _make_engine(time_scale=20.0)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()
    stop_ev = asyncio.Event()
    sim_task = asyncio.create_task(_run_sim_loop(engine, stop_ev))

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        banner = await asyncio.wait_for(reader.readline(), timeout=2.0)
        assert b"Grbl 1.1h" in banner

        writer.write(b"G21\nG90\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"

        writer.write(b"M3 S1000\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert world.gantry.z_down is True

        writer.write(b"?")
        await writer.drain()
        status = (await asyncio.wait_for(reader.readline(), timeout=2.0)).decode("ascii")
        assert "MPos:" in status
        assert ",-5.000|" in status

        writer.write(b"G1 X100 Y50 F6000\n")
        await writer.drain()
        resp = await asyncio.wait_for(reader.readline(), timeout=3.0)
        assert resp == b"ok\r\n"
        assert abs(world.gantry.x_mm - 100.0) < 1e-3
        assert abs(world.gantry.y_mm - 50.0) < 1e-3

        writer.write(b"M5\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert world.gantry.z_down is False

        writer.close()
        await writer.wait_closed()
    finally:
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()


async def test_grbl_realtime_hold_and_soft_reset_fast() -> None:
    world, engine = _make_engine(time_scale=1.0)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()
    stop_ev = asyncio.Event()
    sim_task = asyncio.create_task(_run_sim_loop(engine, stop_ev))

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        await asyncio.wait_for(reader.readline(), timeout=2.0)

        writer.write(b"M3 S1000\nG1 X300 Y300 F600\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        await asyncio.sleep(0.05)

        t0 = time.perf_counter()
        writer.write(b"!")
        await writer.drain()
        await asyncio.sleep(0.02)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 100.0
        assert world.gantry.status == "Hold"
        assert world.gantry.z_down is False

        writer.write(b"\x18")
        await writer.drain()
        reset_banner = await asyncio.wait_for(reader.readline(), timeout=1.0)
        assert b"Grbl 1.1h" in reset_banner
        assert world.gantry.status == "Idle"
        assert world.gantry.z_down is False

        writer.close()
        await writer.wait_closed()
    finally:
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()


async def test_grbl_fault_injection_timeout_and_alarm() -> None:
    world, engine = _make_engine(time_scale=20.0)

    world.faults.grbl_timeout_next = True
    assert await engine.execute_line("G21") is None
    assert world.faults.grbl_timeout_next is False

    world.faults.grbl_alarm_after_lines = 2
    assert await engine.execute_line("G21") == "ok\r\n"
    assert await engine.execute_line("G90") == "ALARM:1\r\n"
    assert world.gantry.status == "Alarm"
    assert await engine.execute_line("G0 X10 Y10") == "error:9\r\n"
    assert await engine.execute_line("$X") == "ok\r\n"
    assert world.gantry.status == "Idle"


async def test_grbl_homing_dwell_coolant_and_unknown() -> None:
    world, engine = _make_engine(time_scale=50.0)
    stop_ev = asyncio.Event()
    sim_task = asyncio.create_task(_run_sim_loop(engine, stop_ev))
    try:
        assert await engine.execute_line("M8") == "ok\r\n"
        assert world.gantry.z_down is True
        assert await engine.execute_line("M9") == "ok\r\n"
        assert world.gantry.z_down is False
        assert await engine.execute_line("G0 X50 Y60") == "ok\r\n"
        assert await engine.execute_line("G4 P0.05") == "ok\r\n"
        assert await engine.execute_line("$H") == "ok\r\n"
        assert abs(world.gantry.x_mm) < 1e-3
        assert await engine.execute_line("G999") == "error:20\r\n"
    finally:
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task


async def test_external_soft_reset_mid_move_keeps_worker_alive() -> None:
    world, engine = _make_engine(time_scale=1.0)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()
    stop_ev = asyncio.Event()
    sim_task = asyncio.create_task(_run_sim_loop(engine, stop_ev))

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        await asyncio.wait_for(reader.readline(), timeout=2.0)

        writer.write(b"M3 S1000\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"

        writer.write(b"G1 X300 Y300 F600\n")
        await writer.drain()

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            if world.gantry.status == "Run" and world.gantry.z_down:
                break
            await asyncio.sleep(0.01)
        assert world.gantry.status == "Run"
        assert world.gantry.z_down is True

        await engine.soft_reset()
        assert world.gantry.z_down is False
        assert world.gantry.status == "Idle"

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            if world.gcode_logs and world.gcode_logs[-1].response == "<ABORTED>":
                break
            await asyncio.sleep(0.01)
        assert world.gcode_logs[-1].response == "<ABORTED>"

        writer.write(b"G0 X10 Y20\n")
        await writer.drain()
        resp = await asyncio.wait_for(reader.readline(), timeout=2.0)
        assert resp == b"ok\r\n"
        assert abs(world.gantry.x_mm - 10.0) < 1e-3
        assert abs(world.gantry.y_mm - 20.0) < 1e-3

        writer.close()
        await writer.wait_closed()
    finally:
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()


async def test_tcp_disconnect_mid_move_auto_resets_and_lifts_z() -> None:
    world, engine = _make_engine(time_scale=1.0)
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()
    stop_ev = asyncio.Event()
    sim_task = asyncio.create_task(_run_sim_loop(engine, stop_ev))

    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        await asyncio.wait_for(reader.readline(), timeout=2.0)

        writer.write(b"M3 S1000\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"

        writer.write(b"G1 X300 Y300 F600\n")
        await writer.drain()

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            if world.gantry.status == "Run" and world.gantry.z_down:
                break
            await asyncio.sleep(0.01)
        assert world.grbl_connected is True
        assert world.gantry.z_down is True

        writer.close()
        await writer.wait_closed()

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            if (
                not world.grbl_connected
                and not world.gantry.z_down
                and world.gantry.status == "Idle"
            ):
                break
            await asyncio.sleep(0.01)

        assert world.grbl_connected is False
        assert world.gantry.z_down is False
        assert world.gantry.status == "Idle"
    finally:
        stop_ev.set()
        sim_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim_task
        await server.stop()


async def test_fault_line_counter_reset_direct_and_via_api() -> None:
    world, engine = _make_engine(time_scale=20.0)
    assert await engine.execute_line("G21") == "ok\r\n"
    assert await engine.execute_line("G90") == "ok\r\n"

    engine.reset_line_counter()
    world.faults.grbl_alarm_after_lines = 2
    assert await engine.execute_line("G21") == "ok\r\n"
    assert await engine.execute_line("G90") == "ALARM:1\r\n"

    app = create_app(start_grbl_server=False, start_sim_loop=False)
    app_engine: GrblMotionEngine = app.state.grbl_engine
    assert await app_engine.execute_line("G21") == "ok\r\n"
    assert await app_engine.execute_line("G90") == "ok\r\n"

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
    ) as client:
        resp = await client.post(
            "/api/faults",
            json={"grbl_alarm_after_lines": 2},
        )
        assert resp.status_code == 200

    assert await app_engine.execute_line("G21") == "ok\r\n"
    assert await app_engine.execute_line("G90") == "ALARM:1\r\n"

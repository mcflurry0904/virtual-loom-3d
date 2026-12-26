"""Tests for virtual GRBL 1.1h TCP server, 60Hz interpolation, and fault injection."""

from __future__ import annotations

import asyncio
import contextlib
import socket
import sys
import threading
import time
from collections.abc import AsyncIterator
from statistics import median

import httpx
import pytest

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.base import TouchAction
from virtual_loom.app import _simulation_loop, create_app
from virtual_loom.grbl_server import GrblMotionEngine, GrblTcpServer
from virtual_loom.schemas import MachineConfig, SlotConfig, SlotPose, VirtualRackConfig
from virtual_loom.stage_bus import StageBus
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


def _make_engine(time_scale: float = 10.0) -> tuple[WorldState, GrblMotionEngine]:
    rack = VirtualRackConfig()
    rack.simulation.time_scale = time_scale
    machine = MachineConfig()
    world = WorldState(rack, machine)
    adapters = DeviceAdapterManager()
    router = TouchRouter(world, adapters)
    engine = GrblMotionEngine(world, router)
    return world, engine


@contextlib.asynccontextmanager
async def _running_simulation(engine: GrblMotionEngine) -> AsyncIterator[None]:
    task = asyncio.create_task(_simulation_loop(engine, engine.world, StageBus()))
    try:
        async with asyncio.timeout(5.0):
            yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@contextlib.asynccontextmanager
async def _running_server(engine: GrblMotionEngine) -> AsyncIterator[GrblTcpServer]:
    server = GrblTcpServer(engine, host="127.0.0.1", port=0)
    await server.start()
    try:
        async with _running_simulation(engine):
            yield server
    finally:
        await server.stop()


@pytest.mark.parametrize("duration", [0.1, 0.3])
async def test_realtime_dwell_duration(duration: float) -> None:
    _, engine = _make_engine(time_scale=1.0)
    samples = []
    async with _running_simulation(engine):
        await asyncio.sleep(0.01)  # start between samples
        for _ in range(3):
            start = time.perf_counter()
            assert await engine.execute_line(f"G4 P{duration}") == "ok\r\n"
            samples.append(time.perf_counter() - start)
    # Isolate occasional host descheduling from systematic timer drift.
    assert median(samples) == pytest.approx(duration, abs=0.015), samples


async def test_realtime_continuous_short_moves_and_dwell() -> None:
    world, engine = _make_engine(time_scale=1.0)
    samples = []
    async with _running_simulation(engine):
        for direction in (1, -1, 1):
            origin = world.gantry.x_mm
            start = time.perf_counter()
            await engine.execute_line(f"G0 X{origin + direction * 15}")  # 50 ms
            for x in range(16, 36):  # 20 segments of 10 ms each
                await engine.execute_line(f"G1 X{origin + direction * x} F6000")
            await engine.execute_line("G4 P0.05")
            samples.append(time.perf_counter() - start)
            assert world.gantry.x_mm == origin + direction * 35
    assert median(samples) == pytest.approx(0.300, abs=0.015), samples


async def test_high_frequency_moves_and_dwell_repeat_without_timer_backlog() -> None:
    world, engine = _make_engine(time_scale=20)
    samples = []
    async with _running_simulation(engine):
        for index in range(11):
            direction = 1 if index % 2 == 0 else -1
            origin = world.gantry.x_mm
            start = time.perf_counter()
            async with asyncio.timeout(1):
                for i in range(1, 101):  # 0.5 ms per segment with time_scale=20
                    cmd = f"G1 X{origin + direction * i} F6000"
                    assert await engine.execute_line(cmd) == "ok\r\n"
                assert await engine.execute_line("G4 P0.5") == "ok\r\n"
            samples.append(time.perf_counter() - start)
            assert world.gantry.x_mm == origin + direction * 100
            assert world.gantry.status == "Idle"
    assert median(samples) == pytest.approx(0.075, abs=0.015), samples


async def test_stop_interrupts_pending_wait_and_is_idempotent() -> None:
    _, engine = _make_engine()
    wait = asyncio.create_task(engine.wait_for_step(time.perf_counter() + 5))
    await asyncio.sleep(0)
    start = time.perf_counter()
    engine.stop()
    engine.stop()
    await asyncio.wait_for(wait, timeout=1)
    assert time.perf_counter() - start < 1


@pytest.mark.skipif(sys.platform != "win32", reason="Windows timer worker")
async def test_windows_timer_interrupts_long_wait_and_joins_on_cancel() -> None:
    world, engine = _make_engine(time_scale=1)
    world.rack_config.simulation.tick_hz = 1
    async with _running_simulation(engine):
        await asyncio.sleep(0.02)
        async with asyncio.timeout(0.5):
            for _ in range(10):
                await asyncio.sleep(0)  # arm the idle 1 s deadline before each interrupt
                assert await engine.execute_line("G4 P0.002") == "ok\r\n"
        workers = [t for t in threading.enumerate() if t.name.startswith("grbl-timer")]
        assert len(workers) == 1
        await asyncio.sleep(0.01)
        start = time.perf_counter()
    assert time.perf_counter() - start < 0.5
    assert not workers[0].is_alive()


async def test_quantized_ticks_carry_time_between_moves(monkeypatch: pytest.MonkeyPatch) -> None:
    world, engine = _make_engine(time_scale=1.0)
    now = 1000.0
    monkeypatch.setattr(time, "perf_counter", lambda: now)
    first = asyncio.create_task(engine.execute_line("G1 X2 F6000"))
    await asyncio.sleep(0)
    now += 0.03125
    await engine.step()
    assert await asyncio.wait_for(first, 1.0) == "ok\r\n"
    second = asyncio.create_task(engine.execute_line("G1 X10"))
    await asyncio.sleep(0)
    now += 0.03125
    await engine.step()
    assert world.gantry.x_mm == pytest.approx(6.25)
    now += 0.038
    await engine.step()
    assert await asyncio.wait_for(second, 1.0) == "ok\r\n"
    assert world.gantry.x_mm == 10.0


@pytest.mark.parametrize("late_wake", [True, False], ids=["timer", "dispatch"])
@pytest.mark.parametrize(
    ("scale", "lag"),
    [
        (1.0, 0.080),
        (0.5, 0.016),  # Under half a 40 ms move, but over the 15 ms wall-clock cap.
        (2.0, 0.006),  # Under 15 ms, but over half a 10 ms move.
    ],
)
async def test_stall_does_not_compress_following_moves(
    monkeypatch: pytest.MonkeyPatch, late_wake: bool, scale: float, lag: float
) -> None:
    world, engine = _make_engine(time_scale=scale)
    now = 1000.0
    monkeypatch.setattr(time, "perf_counter", lambda: now)
    first = asyncio.create_task(engine.execute_line("G1 X2 F6000"))
    await asyncio.sleep(0)
    now += 0.020 / scale + 1e-9
    if late_wake:
        now += lag
    await engine.step()
    assert await asyncio.wait_for(first, 1) == "ok\r\n"
    if not late_wake:
        now += lag

    # Six 20 ms segments with varying feed. Check velocity within each segment,
    # not just the total time (which would hide a burst of instant completions).
    for distance in (1, 2, 3, 3, 2, 1):
        start = world.gantry.x_mm
        cmd = f"G1 X{start + distance} F{distance * 3000}"
        move = asyncio.create_task(engine.execute_line(cmd))
        await asyncio.sleep(0)
        now += 0.010 / scale
        await engine.step()
        assert world.gantry.x_mm == pytest.approx(start + distance / 2)
        assert world.gantry.status == "Run"
        now += 0.010 / scale + 1e-9
        await engine.step()
        assert await asyncio.wait_for(move, 1) == "ok\r\n"
        assert world.gantry.x_mm == start + distance
        assert world.gcode_logs[-1].duration_ms == pytest.approx(20 / scale)


async def test_tap_contact_excludes_engage_and_release_dwells() -> None:
    events: list[tuple[TouchAction, float]] = []

    async def record(slot_id: str, action: TouchAction, u: int, v: int, pointer: int) -> None:
        events.append((action, time.perf_counter()))

    rack = VirtualRackConfig(slots=[SlotConfig(slot_id="phone", pose=SlotPose(center_mm=(0, 0)))])
    world = WorldState(rack, MachineConfig())
    adapters = DeviceAdapterManager(touch_listener=record)
    await adapters.start_all(world.list_slots())
    engine = GrblMotionEngine(world, TouchRouter(world, adapters))
    engage, contact = [], []
    try:
        async with _running_simulation(engine):
            for _ in range(3):
                events.clear()
                start = time.perf_counter()
                assert await engine.execute_line("M3 S1000") == "ok\r\n"
                assert not world.gantry.z_down and not events
                await engine.execute_line("G4 P0.025")
                assert world.gantry.z_down
                await engine.execute_line("G4 P0.100")
                assert await engine.execute_line("M5") == "ok\r\n"
                assert world.gantry.z_down  # still retracting
                await engine.execute_line("G4 P0.025")
                assert not world.gantry.z_down
                assert [action for action, _ in events] == ["down", "up"]
                engage.append(events[0][1] - start)
                contact.append(events[1][1] - events[0][1])
    finally:
        await adapters.stop_all()
    assert median(engage) == pytest.approx(0.025, abs=0.015), engage
    assert median(contact) == pytest.approx(0.100, abs=0.015), contact


async def test_scaled_actuator_delays_and_emergency_lift() -> None:
    world, engine = _make_engine(time_scale=2.0)
    world.machine_config.z_actuator.engage_delay_ms = 40
    world.machine_config.z_actuator.release_delay_ms = 60
    await engine.execute_line("M3")
    await engine.step(0.019)
    assert not world.gantry.z_down
    await engine.step(0.002)
    assert world.gantry.z_down
    await engine.execute_line("M5")
    await engine.step(0.029)
    assert world.gantry.z_down
    await engine.step(0.002)
    assert not world.gantry.z_down

    for stop in (engine.feed_hold, engine.soft_reset):
        await engine.execute_line("M3")
        await stop()
        engine.cycle_start()
        await engine.step(0.1)
        assert not world.gantry.z_down  # pending engagement was cancelled
        await engine.execute_line("M3")
        await engine.step(0.1)
        assert world.gantry.z_down
        await stop()
        assert not world.gantry.z_down
        engine.cycle_start()


async def test_actuator_reversal_and_repeated_commands() -> None:
    world, engine = _make_engine(time_scale=1.0)
    await engine.execute_line("M3")
    await engine.step(0.010)
    await engine.execute_line("M5")
    await engine.step(0.030)
    assert not world.gantry.z_down

    await engine.execute_line("M3")
    await engine.step(0.020)
    await engine.execute_line("M3")
    await engine.step(0.006)
    assert world.gantry.z_down
    await engine.execute_line("M5")
    await engine.soft_reset()
    assert not world.gantry.z_down
    await engine.step(0.030)
    assert not world.gantry.z_down


async def test_hold_does_not_count_paused_time_toward_dwell() -> None:
    world, engine = _make_engine(time_scale=1.0)
    dwell = asyncio.create_task(engine.execute_line("G4 P0.1"))
    await asyncio.sleep(0)
    await engine.step(0.040)
    await engine.feed_hold()
    await engine.step(1.0)
    engine.cycle_start()
    await engine.step(0.050)
    assert world.gantry.status == "Run"
    await engine.step(0.011)
    assert await asyncio.wait_for(dwell, 1.0) == "ok\r\n"


async def test_grbl_explicitly_enables_tcp_nodelay(monkeypatch: pytest.MonkeyPatch) -> None:
    _, engine = _make_engine()
    spawn = GrblTcpServer._spawn_client

    def accept_with_nagle(
        server: GrblTcpServer, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        # asyncio can set NODELAY itself. Exercise the server even on those loops.
        sock = writer.get_extra_info("socket")
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 0)
        spawn(server, reader, writer)

    monkeypatch.setattr(GrblTcpServer, "_spawn_client", accept_with_nagle)
    async with _running_server(engine) as server:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        try:
            assert b"Grbl 1.1h" in await reader.readline()
            assert server._active_writer is not None
            sock = server._active_writer.get_extra_info("socket")
            assert sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY) == 1
        finally:
            writer.close()
            await writer.wait_closed()


async def test_grbl_handshake_move_and_realtime_status() -> None:
    world, engine = _make_engine(time_scale=20.0)
    async with _running_server(engine) as server:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        banner = await asyncio.wait_for(reader.readline(), timeout=2.0)
        assert b"Grbl 1.1h" in banner

        writer.write(b"G21\nG90\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"

        writer.write(b"M3 S1000\nG4 P0.025\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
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

        writer.write(b"M5\nG4 P0.025\n")
        await writer.drain()
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert await asyncio.wait_for(reader.readline(), timeout=2.0) == b"ok\r\n"
        assert world.gantry.z_down is False

        writer.close()
        await writer.wait_closed()


async def test_grbl_realtime_hold_and_soft_reset_fast() -> None:
    world, engine = _make_engine(time_scale=1.0)
    async with _running_server(engine) as server:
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


async def test_alarm_survives_realtime_hold_and_cycle_start() -> None:
    world, engine = _make_engine()
    async with _running_server(engine) as server:
        reader, writer = await asyncio.open_connection("127.0.0.1", server.bound_port)
        try:
            await reader.readline()
            world.faults.grbl_alarm_after_lines = 1
            writer.write(b"G21\n")
            assert await reader.readline() == b"ALARM:1\r\n"
            writer.write(b"!?~?M8\nG1 X10\n$X\nG90\n")
            for _ in range(2):
                assert (await reader.readline()).startswith(b"<Alarm|MPos:")
            assert await reader.readline() == b"error:9\r\n"
            assert await reader.readline() == b"error:9\r\n"
            assert await reader.readline() == b"ok\r\n"
            assert await reader.readline() == b"ok\r\n"
            assert not world.gantry.z_down and world.gantry.x_mm == 0
            assert world.gantry.status == "Idle"
        finally:
            writer.close()
            await writer.wait_closed()


async def test_tcp_takeover_aborts_motion_and_queue_before_new_banner() -> None:
    world, engine = _make_engine(time_scale=1)
    async with _running_server(engine) as server:
        old, first = await asyncio.open_connection("127.0.0.1", server.bound_port)
        await old.readline()
        first.write(b"M8\nG1 X200 F60\nM8\nG1 X300\n")
        assert await old.readline() == b"ok\r\n"
        while world.gantry.status != "Run":
            await asyncio.sleep(0)
        assert world.gantry.z_down
        new, second = await asyncio.open_connection("127.0.0.1", server.bound_port)
        try:
            assert b"Grbl 1.1h" in await new.readline()
            assert world.grbl_connected
            assert world.gantry.status == "Idle"
            assert not world.gantry.z_down
            assert world.gantry.feedrate == 0
            assert await old.read() == b""
            second.write(b"G1 X3 F6000\nG4 P0.02\n")
            assert await new.readline() == b"ok\r\n"
            assert await new.readline() == b"ok\r\n"
            assert world.gantry.x_mm == 3
            assert not world.gantry.z_down
        finally:
            first.close()
            second.close()
            await asyncio.gather(first.wait_closed(), second.wait_closed())


async def test_grbl_homing_dwell_coolant_and_unknown() -> None:
    world, engine = _make_engine(time_scale=50.0)
    async with _running_simulation(engine):
        assert await engine.execute_line("M8") == "ok\r\n"
        assert world.gantry.z_down is True
        assert await engine.execute_line("M9") == "ok\r\n"
        assert world.gantry.z_down is False
        assert await engine.execute_line("G0 X50 Y60") == "ok\r\n"
        assert await engine.execute_line("G4 P0.05") == "ok\r\n"
        assert await engine.execute_line("$H") == "ok\r\n"
        assert abs(world.gantry.x_mm) < 1e-3
        assert await engine.execute_line("G999") == "error:20\r\n"


async def test_external_soft_reset_mid_move_keeps_worker_alive() -> None:
    world, engine = _make_engine(time_scale=1.0)
    async with _running_server(engine) as server:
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


async def test_tcp_disconnect_mid_move_auto_resets_and_lifts_z() -> None:
    world, engine = _make_engine(time_scale=1.0)
    async with _running_server(engine) as server:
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

"""Stage delivery failures must not take down motion or other clients."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import WebSocket, WebSocketDisconnect

from virtual_loom.app import _simulation_loop, create_app
from virtual_loom.grbl_server import GrblMotionEngine
from virtual_loom.stage_bus import StageBus


@pytest.mark.parametrize("binary", [False, True])
@pytest.mark.parametrize("error", [WebSocketDisconnect, RuntimeError, OSError, ValueError])
async def test_bad_socket_is_logged_and_removed(
    binary: bool, error: type[Exception], caplog: pytest.LogCaptureFixture
) -> None:
    bus = StageBus()
    broken = AsyncMock(spec=WebSocket)
    healthy = AsyncMock(spec=WebSocket)
    bus.add(broken)
    bus.add(healthy)
    if binary:
        broken.send_bytes.side_effect = error()
        await bus.broadcast_bytes(b"one")
        await bus.broadcast_bytes(b"two")
        broken.send_bytes.assert_awaited_once()
        assert healthy.send_bytes.await_count == 2
        healthy.send_bytes.assert_awaited_with(b"two")
    else:
        broken.send_json.side_effect = error()
        await bus.broadcast_json({"sample": 1})
        await bus.broadcast_json({"sample": 2})
        broken.send_json.assert_awaited_once()
        assert healthy.send_json.await_count == 2
        healthy.send_json.assert_awaited_with({"sample": 2})
    assert "Removed failed stage socket" in caplog.text


async def test_simulation_survives_disconnects_and_callback_failure() -> None:
    app = create_app(start_grbl_server=False, start_sim_loop=False)
    engine: GrblMotionEngine = app.state.grbl_engine
    bus: StageBus = app.state.stage_bus
    received = asyncio.Event()
    healthy = AsyncMock(spec=WebSocket)
    broken = [AsyncMock(spec=WebSocket) for _ in range(2)]
    broken[0].send_json.side_effect = WebSocketDisconnect()
    broken[1].send_json.side_effect = RuntimeError("ASGI transport closed")
    for ws in [*broken, healthy]:
        bus.add(ws)

    async def record(data: dict[str, object]) -> None:
        if data["type"] == "state_tick":
            received.set()

    healthy.send_json.side_effect = record
    original = engine.on_tick
    assert original is not None

    async def fail_once() -> None:
        engine.on_tick = original
        raise RuntimeError("transient tick callback error")

    engine.on_tick = fail_once
    loop = asyncio.create_task(_simulation_loop(engine, engine.world, bus))
    try:
        async with asyncio.timeout(2):
            await received.wait()
            assert await engine.execute_line("G1 X2 F6000") == "ok\r\n"
            received.clear()
            await received.wait()
        assert engine.world.gantry.x_mm == 2
        assert not loop.done()
        for ws in broken:
            ws.send_json.assert_awaited_once()
    finally:
        loop.cancel()
        with pytest.raises(asyncio.CancelledError):
            await loop


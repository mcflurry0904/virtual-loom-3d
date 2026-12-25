"""FastAPI application factory and asyncio simulation lifespan."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.base import TouchAction
from virtual_loom.camera_hub import CameraHub
from virtual_loom.config import resolve_cog_twin_dir, resolve_frontend_dist_dir
from virtual_loom.grbl_server import GrblMotionEngine, GrblTcpServer
from virtual_loom.routes import (
    cameras_router,
    cog_router,
    faults_router,
    mock_phone_router,
    power_router,
    slots_router,
    stage_ws_router,
)
from virtual_loom.routes.mock_phone import MockPhoneHub
from virtual_loom.schemas import GCodeLogEntry, MachineConfig, VirtualRackConfig
from virtual_loom.stage_bus import StageBus
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState

logger = logging.getLogger(__name__)


def create_app(
    rack_config: VirtualRackConfig | None = None,
    machine_config: MachineConfig | None = None,
    start_grbl_server: bool = True,
    start_sim_loop: bool = True,
    frontend_dist_dir: Path | None = None,
    cog_twin_dir: Path | None = None,
) -> FastAPI:
    """Create and configure the virtual-loom-3d FastAPI application."""
    rack_cfg = rack_config or VirtualRackConfig()
    machine_cfg = machine_config or MachineConfig()

    world = WorldState(rack_cfg, machine_cfg)
    stage_bus = StageBus()
    mock_phone_hub = MockPhoneHub()
    camera_hub = CameraHub(tuple(world.cameras.keys()) or ("sentry", "hand"))

    async def on_touch_event(
        slot_id: str, action: TouchAction, u: int, v: int, pointer_id: int
    ) -> None:
        # Timestamp once, before either WebSocket broadcast can suspend.
        touch = {
            "ts_ms": time.time() * 1000.0,
            "action": action,
            "u": u,
            "v": v,
            "pointer_id": pointer_id,
        }
        await stage_bus.broadcast_json(
            {"type": "mock_phone_touch", "slot_id": slot_id, **touch}
        )
        await mock_phone_hub.broadcast(slot_id, {"type": "touch", **touch})

    adapters = DeviceAdapterManager(touch_listener=on_touch_event)
    touch_router = TouchRouter(world, adapters)

    async def on_tick() -> None:
        await stage_bus.broadcast_json(
            {
                "type": "state_tick",
                "ts_ms": int(time.time() * 1000),
                "grbl_connected": world.grbl_connected,
                "gantry": world.gantry.model_dump(),
                "active_slot": world.active_slot,
                "touch_uv": list(world.touch_uv) if world.touch_uv is not None else None,
            }
        )

    async def on_log(entry: GCodeLogEntry) -> None:
        await stage_bus.broadcast_json({"type": "gcode_log", **entry.model_dump()})

    grbl_engine = GrblMotionEngine(
        world=world,
        touch_router=touch_router,
        on_tick=on_tick,
        on_log=on_log,
    )
    grbl_server = GrblTcpServer(
        grbl_engine,
        host=rack_cfg.server.host,
        port=rack_cfg.server.grbl_tcp_port,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await adapters.start_all(world.list_slots())
        if start_grbl_server:
            await grbl_server.start()

        sim_task: asyncio.Task[None] | None = None
        if start_sim_loop:
            sim_task = asyncio.create_task(_simulation_loop(grbl_engine, world, stage_bus))

        try:
            yield
        finally:
            if sim_task is not None:
                sim_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await sim_task
            if start_grbl_server:
                await grbl_server.stop()
            await adapters.stop_all()

    app = FastAPI(title="virtual-loom-3d", version="0.1.0", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.state.world = world
    app.state.adapters = adapters
    app.state.stage_bus = stage_bus
    app.state.mock_phone_hub = mock_phone_hub
    app.state.camera_hub = camera_hub
    app.state.touch_router = touch_router
    app.state.grbl_engine = grbl_engine
    app.state.grbl_server = grbl_server
    app.state.cog_twin_dir = resolve_cog_twin_dir(cog_twin_dir, rack_cfg.cog_twin_dir)

    app.include_router(slots_router)
    app.include_router(power_router)
    app.include_router(cameras_router)
    app.include_router(cog_router)
    app.include_router(faults_router)
    app.include_router(stage_ws_router)
    app.include_router(mock_phone_router)

    @app.get("/health")
    async def health() -> dict[str, object]:
        return {
            "status": "ok",
            "grbl_port": grbl_server.bound_port,
            "grbl_connected": world.grbl_connected,
        }

    dist_dir = frontend_dist_dir if frontend_dist_dir is not None else resolve_frontend_dist_dir()
    if dist_dir is not None and (dist_dir / "index.html").is_file():
        app.state.frontend_dist_dir = dist_dir
        app.mount("/", StaticFiles(directory=str(dist_dir), html=True), name="frontend")
    else:
        app.state.frontend_dist_dir = None

    return app


async def _simulation_loop(
    engine: GrblMotionEngine,
    world: WorldState,
    stage_bus: StageBus,
) -> None:
    period = 1.0 / max(1, world.rack_config.simulation.tick_hz)
    next_tick = last_power = time.perf_counter()
    try:
        while True:
            try:
                await engine.wait_for_step(next_tick)
            except Exception:
                logger.exception("Simulation timer failed, retrying at the next sample")
                await asyncio.sleep(period)

            now = time.perf_counter()
            publish = now >= next_tick
            if publish:
                # Keep the original cadence, skipping missed frames after a long stall.
                next_tick += (1 + int((now - next_tick) / period)) * period
            try:
                await engine.step(publish=publish)
            except Exception:
                logger.exception("Simulation step failed")
                await asyncio.sleep(period)

            if now - last_power >= 1.0:
                elapsed = now - last_power
                last_power = now
                try:
                    world.step_power_thermal(elapsed)
                    await stage_bus.broadcast_json(
                        {"type": "power_tick", **world.get_power_summary().model_dump()}
                    )
                except Exception:
                    logger.exception("Power update failed")
            # Give the GRBL worker a chance to start a queued segment before sleeping.
            await asyncio.sleep(0)
    finally:
        engine.stop()

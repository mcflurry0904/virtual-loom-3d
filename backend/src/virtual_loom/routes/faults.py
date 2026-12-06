"""REST routes for fault injection."""

from __future__ import annotations

from fastapi import APIRouter, Request

from virtual_loom.grbl_server import GrblMotionEngine
from virtual_loom.schemas import FaultConfig
from virtual_loom.stage_bus import StageBus
from virtual_loom.world import WorldState

router = APIRouter(prefix="/api/faults", tags=["faults"])


def _get_world(request: Request) -> WorldState:
    return request.app.state.world  # type: ignore[no-any-return]


def _get_bus(request: Request) -> StageBus:
    return request.app.state.stage_bus  # type: ignore[no-any-return]


def _get_grbl_engine(request: Request) -> GrblMotionEngine:
    return request.app.state.grbl_engine  # type: ignore[no-any-return]


@router.get("", response_model=FaultConfig)
async def get_faults(request: Request) -> FaultConfig:
    return _get_world(request).faults


@router.post("", response_model=FaultConfig)
async def set_faults(request: Request, payload: FaultConfig) -> FaultConfig:
    world = _get_world(request)
    world.faults = payload.model_copy()
    _get_grbl_engine(request).reset_line_counter()
    await _get_bus(request).broadcast_json(
        {"type": "faults_updated", "faults": world.faults.model_dump()}
    )
    return world.faults

"""REST routes for power and thermal state."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from virtual_loom.schemas import PowerPatchRequest, PowerSlotState, PowerSummary
from virtual_loom.stage_bus import StageBus
from virtual_loom.world import WorldState

router = APIRouter(prefix="/api/power", tags=["power"])


def _get_world(request: Request) -> WorldState:
    return request.app.state.world  # type: ignore[no-any-return]


def _get_bus(request: Request) -> StageBus:
    return request.app.state.stage_bus  # type: ignore[no-any-return]


@router.get("", response_model=PowerSummary)
async def get_power(request: Request) -> PowerSummary:
    return _get_world(request).get_power_summary()


@router.patch("/{slot_id}", response_model=PowerSlotState)
async def patch_power_slot(
    request: Request, slot_id: str, payload: PowerPatchRequest
) -> PowerSlotState:
    world = _get_world(request)
    updated = world.set_slot_charging(slot_id, payload.charging)
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Slot '{slot_id}' not found")
    await _get_bus(request).broadcast_json(
        {"type": "power_tick", **world.get_power_summary().model_dump()}
    )
    return updated

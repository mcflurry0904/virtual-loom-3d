"""REST routes for slot management and phones.yaml export."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.magic_cloth import MagicClothAdapter
from virtual_loom.schemas import (
    SlotCreateRequest,
    SlotPatchRequest,
    SlotState,
    SlotUpsertRequest,
)
from virtual_loom.stage_bus import StageBus
from virtual_loom.world import WorldState

router = APIRouter(prefix="/api/slots", tags=["slots"])


def _get_world(request: Request) -> WorldState:
    return request.app.state.world  # type: ignore[no-any-return]


def _get_adapters(request: Request) -> DeviceAdapterManager:
    return request.app.state.adapters  # type: ignore[no-any-return]


def _get_bus(request: Request) -> StageBus:
    return request.app.state.stage_bus  # type: ignore[no-any-return]


def _slots_payload(world: WorldState) -> dict[str, object]:
    return {"type": "slots_updated", "slots": [s.model_dump() for s in world.list_slots()]}


@router.get("", response_model=list[SlotState])
async def list_slots(request: Request) -> list[SlotState]:
    return _get_world(request).list_slots()


@router.get("/export-phones-yaml")
async def export_phones_yaml(request: Request) -> Response:
    yaml_text = _get_world(request).export_phones_yaml()
    return Response(content=yaml_text, media_type="text/yaml")


@router.post("", response_model=SlotState, status_code=201)
async def create_slot(request: Request, payload: SlotCreateRequest) -> SlotState:
    world = _get_world(request)
    adapters = _get_adapters(request)
    bus = _get_bus(request)
    async with adapters.lock:
        if world.get_slot(payload.slot_id) is not None:
            raise HTTPException(status_code=409, detail=f"Slot '{payload.slot_id}' already exists")
        try:
            slot = world.create_slot(payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        await adapters.ensure_slot(slot)
        slots_payload = _slots_payload(world)
    await bus.broadcast_json(slots_payload)
    return slot


@router.put("/{slot_id}", response_model=SlotState)
async def upsert_slot(
    request: Request, slot_id: str, payload: SlotUpsertRequest
) -> SlotState:
    world = _get_world(request)
    adapters = _get_adapters(request)
    bus = _get_bus(request)
    async with adapters.lock:
        try:
            slot = world.upsert_slot(slot_id, payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        await adapters.ensure_slot(slot)
        slots_payload = _slots_payload(world)
    await bus.broadcast_json(slots_payload)
    return slot


@router.patch("/{slot_id}", response_model=SlotState)
async def patch_slot(
    request: Request, slot_id: str, payload: SlotPatchRequest
) -> SlotState:
    world = _get_world(request)
    adapters = _get_adapters(request)
    bus = _get_bus(request)
    async with adapters.lock:
        try:
            slot = world.patch_slot(slot_id, payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=f"Slot '{slot_id}' not found") from exc
        await adapters.ensure_slot(slot)
        slots_payload = _slots_payload(world)
    await bus.broadcast_json(slots_payload)
    return slot


@router.post("/{slot_id}/screen-frame")
async def push_screen_frame(request: Request, slot_id: str) -> dict[str, int | str]:
    jpeg = await request.body()
    if not jpeg or not jpeg.startswith(b"\xff\xd8"):
        raise HTTPException(status_code=422, detail="Expected non-empty JPEG payload")
    world = _get_world(request)
    adapters = _get_adapters(request)
    bus = _get_bus(request)
    slots_payload: dict[str, object] | None = None
    frame_packet: bytes | None = None
    async with adapters.lock:
        slot = world.get_slot(slot_id)
        if slot is None:
            raise HTTPException(status_code=404, detail=f"Slot '{slot_id}' not found")
        adapter = adapters.get(slot_id)
        if not isinstance(adapter, MagicClothAdapter):
            raise HTTPException(
                status_code=409,
                detail=f"Slot '{slot_id}' is not using magic_cloth adapter",
            )
        became_connected = not adapter.connected or not slot.adapter_connected
        adapter.connected = True
        adapter.error = None
        adapter.set_latest_frame_jpeg(jpeg)
        if became_connected:
            slot.adapter_connected = True
            slot.adapter_error = None
            slots_payload = _slots_payload(world)
        if bus.has_clients:
            frame_packet = bus.screen_frame(slot.slot_index, jpeg)
    if slots_payload is not None:
        await bus.broadcast_json(slots_payload)
    if frame_packet is not None:
        await bus.broadcast_bytes(frame_packet)
    return {"status": "ok", "slot_id": slot_id, "bytes": len(jpeg)}


@router.delete("/{slot_id}")
async def delete_slot(request: Request, slot_id: str) -> dict[str, str]:
    world = _get_world(request)
    adapters = _get_adapters(request)
    bus = _get_bus(request)
    async with adapters.lock:
        if not world.delete_slot(slot_id):
            raise HTTPException(status_code=404, detail=f"Slot '{slot_id}' not found")
        await adapters.remove_slot(slot_id)
        slots_payload = _slots_payload(world)
    await bus.broadcast_json(slots_payload)
    return {"status": "deleted", "slot_id": slot_id}

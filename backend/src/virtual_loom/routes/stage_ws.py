"""WebSocket /ws/stage handler for 3D stage synchronization and binary camera frames."""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.camera_hub import CameraHub
from virtual_loom.stage_bus import StageBus, unpack_binary_frame
from virtual_loom.world import WorldState

router = APIRouter(tags=["stage"])

_CAM_CHANNEL_MAP: dict[int, str] = {0: "sentry", 1: "hand"}


@router.websocket("/ws/stage")
async def stage_websocket(websocket: WebSocket) -> None:
    await websocket.accept()
    world: WorldState = websocket.app.state.world
    bus: StageBus = websocket.app.state.stage_bus
    hub: CameraHub = websocket.app.state.camera_hub
    adapters: DeviceAdapterManager = websocket.app.state.adapters

    try:
        # Send the channel map before subscribing, including for a static display
        # which may not produce another screenshot until the next gesture.
        async with adapters.lock, asyncio.timeout(1):
            is_producer = bus.claim_producer_role(websocket)
            init_payload = world.build_world_init_payload()
            init_payload["capture_active"] = is_producer
            await websocket.send_json(init_payload)
            # Prime the cache before allowing concurrent broadcasts to this
            # socket. No simulated motion waits for these sends.
            for slot in world.list_slots():
                if slot.adapter_type in ("android_emulator", "magic_cloth") and slot.adapter_connected:
                    adapter = adapters.get(slot.slot_id)
                    jpeg = adapter.get_latest_frame_jpeg() if adapter else None
                    if jpeg:
                        await websocket.send_bytes(bus.screen_frame(slot.slot_index, jpeg))
            bus.add(websocket)
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            text_data = message.get("text")
            if text_data is not None:
                import json

                with contextlib.suppress(Exception):
                    payload: dict[str, Any] = json.loads(text_data)
                    await _handle_json_message(payload, world, bus, adapters)
                continue

            bytes_data = message.get("bytes")
            if bytes_data is not None:
                with contextlib.suppress(ValueError):
                    frame = unpack_binary_frame(bytes_data)
                    if frame.frame_kind == 1:
                        prev_producer = bus.camera_producer
                        if not bus.record_producer_frame(websocket):
                            continue
                        if (
                            bus.camera_producer is websocket
                            and prev_producer is not None
                            and prev_producer is not websocket
                        ):
                            await bus.send_json_to(
                                prev_producer, {"type": "capture_role", "active": False}
                            )
                            await bus.send_json_to(
                                websocket, {"type": "capture_role", "active": True}
                            )
                        cam_id = _CAM_CHANNEL_MAP.get(frame.channel_id)
                        if cam_id is not None:
                            existing = hub.get_frame(cam_id)
                            if (
                                existing is None
                                or existing.is_placeholder
                                or frame.frame_id > existing.frame_id
                            ):
                                safe_frame_id = frame.frame_id
                            else:
                                safe_frame_id = existing.frame_id + 1
                            g = world.gantry
                            gantry_pos = f"{g.x_mm:.3f},{g.y_mm:.3f},{1 if g.z_down else 0}"
                            await hub.update_frame(
                                cam_id=cam_id,
                                frame_id=safe_frame_id,
                                ts_ms=frame.ts_ms,
                                gantry_pos=gantry_pos,
                                jpeg_bytes=frame.payload,
                            )
    except TimeoutError:
        await websocket.close(code=1013)
    except WebSocketDisconnect:
        pass
    finally:
        promoted = bus.unregister_client(websocket)
        if promoted is not None:
            with contextlib.suppress(Exception):
                await bus.send_json_to(promoted, {"type": "capture_role", "active": True})


async def _handle_json_message(
    payload: dict[str, Any],
    world: WorldState,
    bus: StageBus,
    adapters: DeviceAdapterManager,
) -> None:
    msg_type = payload.get("type")
    # Retained for external weaver acceptance scripts (acceptance*.py, brain_cases.py).
    if msg_type == "mock_mode_change":
        slot_id = str(payload.get("slot_id", ""))
        mode = payload.get("mode")
        async with adapters.lock:
            slot = world.get_slot(slot_id)
            if slot and slot.adapter_type == "web_mock" and mode in ("target_grid", "feed_scroll"):
                updated = slot.model_copy(update={"mock_mode": mode})
                world.slots[slot_id] = updated
                await adapters.ensure_slot(updated)
                await bus.broadcast_json(
                    {
                        "type": "slots_updated",
                        "slots": [s.model_dump() for s in world.list_slots()],
                    }
                )

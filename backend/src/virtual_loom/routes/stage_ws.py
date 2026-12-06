"""WebSocket /ws/stage handler for 3D stage synchronization and binary camera frames."""

from __future__ import annotations

import contextlib
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.camera_hub import CameraHub
from virtual_loom.grbl_server import GrblMotionEngine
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
    engine: GrblMotionEngine = websocket.app.state.grbl_engine
    adapters: DeviceAdapterManager = websocket.app.state.adapters

    bus.add(websocket)
    try:
        await websocket.send_json(world.build_world_init_payload())
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            text_data = message.get("text")
            if text_data is not None:
                import json

                with contextlib.suppress(Exception):
                    payload: dict[str, Any] = json.loads(text_data)
                    await _handle_json_message(
                        payload, world, bus, engine, adapters
                    )
                continue

            bytes_data = message.get("bytes")
            if bytes_data is not None:
                with contextlib.suppress(ValueError):
                    frame = unpack_binary_frame(bytes_data)
                    if frame.frame_kind == 1:
                        cam_id = _CAM_CHANNEL_MAP.get(frame.channel_id)
                        if cam_id is not None:
                            g = world.gantry
                            gantry_pos = f"{g.x_mm:.3f},{g.y_mm:.3f},{1 if g.z_down else 0}"
                            await hub.update_frame(
                                cam_id=cam_id,
                                frame_id=frame.frame_id,
                                ts_ms=frame.ts_ms,
                                gantry_pos=gantry_pos,
                                jpeg_bytes=frame.payload,
                            )
    except WebSocketDisconnect:
        pass
    finally:
        bus.remove(websocket)


async def _handle_json_message(
    payload: dict[str, Any],
    world: WorldState,
    bus: StageBus,
    engine: GrblMotionEngine,
    adapters: DeviceAdapterManager,
) -> None:
    msg_type = payload.get("type")
    if msg_type == "slot_pose_dragged":
        slot_id = str(payload.get("slot_id", ""))
        center = payload.get("center_mm")
        yaw_deg = float(payload.get("yaw_deg", 0.0))
        if isinstance(center, list) and len(center) == 2:
            updated = world.drag_slot_pose(
                slot_id,
                (float(center[0]), float(center[1])),
                yaw_deg,
            )
            if updated is not None:
                await bus.broadcast_json(
                    {
                        "type": "slots_updated",
                        "slots": [s.model_dump() for s in world.list_slots()],
                    }
                )
    elif msg_type == "emergency_stop":
        await engine.soft_reset()
    elif msg_type == "mock_mode_change":
        slot_id = str(payload.get("slot_id", ""))
        mode = payload.get("mode")
        if mode in ("target_grid", "feed_scroll"):
            slot = world.get_slot(slot_id)
            if slot is not None:
                world.slots[slot_id] = slot.model_copy(update={"mock_mode": mode})
                adapter = adapters.get(slot_id)
                if isinstance(adapter, WebMockAdapter):
                    adapter.mode = mode
                await bus.broadcast_json(
                    {
                        "type": "slots_updated",
                        "slots": [s.model_dump() for s in world.list_slots()],
                    }
                )

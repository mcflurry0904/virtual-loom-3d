"""REST routes for dual virtual cameras (signaling, JPEG snapshot, MJPEG stream, config)."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from virtual_loom.camera_hub import CameraHub
from virtual_loom.schemas import CameraConfigPatch, CameraInfo, CameraListResponse
from virtual_loom.stage_bus import StageBus
from virtual_loom.world import WorldState

router = APIRouter(prefix="/api/cameras", tags=["cameras"])


def _get_world(request: Request) -> WorldState:
    return request.app.state.world  # type: ignore[no-any-return]


def _get_hub(request: Request) -> CameraHub:
    return request.app.state.camera_hub  # type: ignore[no-any-return]


def _get_bus(request: Request) -> StageBus:
    return request.app.state.stage_bus  # type: ignore[no-any-return]


@router.get("", response_model=CameraListResponse)
async def list_cameras(request: Request) -> CameraListResponse:
    world = _get_world(request)
    origin = request.base_url
    if origin.hostname == "0.0.0.0":
        origin = origin.replace(hostname="127.0.0.1")
    base = str(origin).rstrip("/")
    cams = [
        CameraInfo(
            cam_id=cam_id,
            role=cam.role,
            resolution=cam.resolution,
            snapshot_url=f"{base}/api/cameras/{cam_id}/snapshot.jpg",
            mjpeg_url=f"{base}/api/cameras/{cam_id}/stream.mjpg",
        )
        for cam_id, cam in world.cameras.items()
    ]
    return CameraListResponse(cameras=cams)


@router.get("/{cam_id}/snapshot.jpg")
async def get_snapshot(request: Request, cam_id: str) -> Response:
    frame = _get_hub(request).get_frame(cam_id)
    if frame is None:
        raise HTTPException(status_code=404, detail=f"Camera '{cam_id}' not found")
    headers = {
        "Cache-Control": "no-store",
        "X-Loom-Frame-Id": str(frame.frame_id),
        "X-Loom-Timestamp-Ms": str(frame.ts_ms),
        "X-Loom-Gantry-Pos": frame.gantry_pos,
    }
    if frame.is_placeholder:
        headers["X-Loom-Frame-Placeholder"] = "1"
    return Response(content=frame.jpeg_bytes, media_type="image/jpeg", headers=headers)


@router.get("/{cam_id}/stream.mjpg")
async def stream_mjpeg(request: Request, cam_id: str) -> StreamingResponse:
    hub = _get_hub(request)
    if hub.get_frame(cam_id) is None:
        raise HTTPException(status_code=404, detail=f"Camera '{cam_id}' not found")
    return StreamingResponse(
        hub.mjpeg_stream(cam_id),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


@router.patch("/{cam_id}/config")
async def patch_camera_config(
    request: Request, cam_id: str, payload: CameraConfigPatch
) -> dict[str, object]:
    world = _get_world(request)
    cam = world.cameras.get(cam_id)
    if cam is None:
        raise HTTPException(status_code=404, detail=f"Camera '{cam_id}' not found")
    updates = payload.model_dump(exclude_none=True)
    updated = cam.model_copy(update=updates)
    world.cameras[cam_id] = updated
    await _get_bus(request).broadcast_json(
        {
            "type": "camera_config_updated",
            "cam_id": cam_id,
            "config": updated.model_dump(),
        }
    )
    return {"cam_id": cam_id, "config": updated.model_dump()}

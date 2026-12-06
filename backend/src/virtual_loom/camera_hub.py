"""Non-blocking dual virtual camera frame cache and MJPEG stream generator."""

from __future__ import annotations

import asyncio
import io
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass

from PIL import Image, ImageDraw


@dataclass
class CameraFrame:
    """Latest cached JPEG frame for one virtual camera."""

    frame_id: int
    ts_ms: int
    gantry_pos: str
    jpeg_bytes: bytes
    is_placeholder: bool = False


def _make_placeholder_jpeg(cam_id: str, width: int = 640, height: int = 360) -> bytes:
    img = Image.new("RGB", (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([1, 1, width - 2, height - 2], outline=(229, 231, 235), width=2)
    draw.text(
        (24, height // 2 - 10),
        f"virtual-loom-3d | camera '{cam_id}' waiting for Three.js stage...",
        fill=(107, 114, 128),
    )
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    return buf.getvalue()


class CameraHub:
    """In-memory frame cache for sentry and hand cameras."""

    def __init__(self, cam_ids: tuple[str, ...] = ("sentry", "hand")) -> None:
        self._frames: dict[str, CameraFrame] = {}
        self._conditions: dict[str, asyncio.Condition] = {}
        now_ms = int(time.time() * 1000)
        for cid in cam_ids:
            self._frames[cid] = CameraFrame(
                frame_id=0,
                ts_ms=now_ms,
                gantry_pos="0.000,0.000,0",
                jpeg_bytes=_make_placeholder_jpeg(cid),
                is_placeholder=True,
            )
            self._conditions[cid] = asyncio.Condition()

    def get_frame(self, cam_id: str) -> CameraFrame | None:
        return self._frames.get(cam_id)

    async def update_frame(
        self,
        cam_id: str,
        frame_id: int,
        ts_ms: int,
        gantry_pos: str,
        jpeg_bytes: bytes,
    ) -> None:
        if cam_id not in self._conditions:
            self._conditions[cam_id] = asyncio.Condition()
        self._frames[cam_id] = CameraFrame(
            frame_id=frame_id,
            ts_ms=ts_ms,
            gantry_pos=gantry_pos,
            jpeg_bytes=jpeg_bytes,
            is_placeholder=False,
        )
        cond = self._conditions[cam_id]
        async with cond:
            cond.notify_all()

    async def mjpeg_stream(self, cam_id: str) -> AsyncIterator[bytes]:
        cond = self._conditions.get(cam_id)
        if cond is None:
            return
        last_id = -1
        while True:
            frame = self._frames.get(cam_id)
            if frame is not None and frame.frame_id != last_id:
                last_id = frame.frame_id
                header = (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(frame.jpeg_bytes)}\r\n\r\n".encode("ascii")
                )
                yield header + frame.jpeg_bytes + b"\r\n"
            async with cond:
                try:
                    await asyncio.wait_for(cond.wait(), timeout=1.0)
                except TimeoutError:
                    # Re-emit latest frame on idle timeout so clients stay alive
                    last_id = -1

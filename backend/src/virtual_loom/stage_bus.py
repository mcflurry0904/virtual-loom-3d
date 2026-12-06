"""WebSocket /ws/stage broadcast bus and 20-byte little-endian binary framing."""

from __future__ import annotations

import contextlib
import struct
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket

# uint8 frame_kind, uint8 channel_id, uint16 reserved, uint32 frame_id, uint64 ts_ms, uint32 flags
HEADER_STRUCT = struct.Struct("<BBHIQI")
HEADER_SIZE = HEADER_STRUCT.size  # 20 bytes


@dataclass(frozen=True)
class BinaryFrame:
    """Decoded 20-byte header + JPEG payload."""

    frame_kind: int
    channel_id: int
    frame_id: int
    ts_ms: int
    flags: int
    payload: bytes


def pack_binary_frame(
    frame_kind: int,
    channel_id: int,
    frame_id: int,
    ts_ms: int,
    payload: bytes,
    flags: int = 0,
) -> bytes:
    """Pack a 20-byte little-endian header followed by raw JPEG bytes."""
    header = HEADER_STRUCT.pack(
        frame_kind & 0xFF,
        channel_id & 0xFF,
        0,
        frame_id & 0xFFFFFFFF,
        ts_ms & 0xFFFFFFFFFFFFFFFF,
        flags & 0xFFFFFFFF,
    )
    return header + payload


def unpack_binary_frame(data: bytes) -> BinaryFrame:
    """Unpack a 20-byte little-endian header + payload."""
    if len(data) < HEADER_SIZE:
        raise ValueError(f"Binary frame too short: {len(data)} < {HEADER_SIZE}")
    frame_kind, channel_id, _reserved, frame_id, ts_ms, flags = HEADER_STRUCT.unpack_from(
        data, 0
    )
    return BinaryFrame(
        frame_kind=frame_kind,
        channel_id=channel_id,
        frame_id=frame_id,
        ts_ms=ts_ms,
        flags=flags,
        payload=data[HEADER_SIZE:],
    )


class StageBus:
    """Manages active /ws/stage WebSocket connections."""

    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()

    def add(self, ws: WebSocket) -> None:
        self._clients.add(ws)

    def remove(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def broadcast_json(self, payload: dict[str, Any]) -> None:
        if not self._clients:
            return
        dead: list[WebSocket] = []
        for ws in list(self._clients):
            try:
                await ws.send_json(payload)
            except (RuntimeError, OSError):
                dead.append(ws)
        for ws in dead:
            self._clients.discard(ws)

    async def broadcast_bytes(self, data: bytes) -> None:
        if not self._clients:
            return
        dead: list[WebSocket] = []
        for ws in list(self._clients):
            try:
                await ws.send_bytes(data)
            except (RuntimeError, OSError):
                dead.append(ws)
        for ws in dead:
            with contextlib.suppress(Exception):
                self._clients.discard(ws)

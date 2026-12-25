"""WebSocket /ws/stage broadcast bus and 20-byte little-endian binary framing."""

from __future__ import annotations

import asyncio
import logging
import struct
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

logger = logging.getLogger(__name__)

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
        await self._broadcast(payload)

    async def broadcast_bytes(self, data: bytes) -> None:
        await self._broadcast(data)

    async def _broadcast(self, data: dict[str, Any] | bytes) -> None:
        for ws in tuple(self._clients):
            try:
                # A half-open transport may stall without raising a disconnect.
                async with asyncio.timeout(1.0):
                    if isinstance(data, bytes):
                        await ws.send_bytes(data)
                    else:
                        await ws.send_json(data)
            except Exception as exc:
                self.remove(ws)
                if isinstance(exc, (WebSocketDisconnect, OSError, RuntimeError)):
                    logger.warning("Removed failed stage socket %r (%r)", ws, exc)
                else:
                    logger.exception("Removed failed stage socket %r", ws)

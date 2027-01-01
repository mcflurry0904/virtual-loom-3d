"""WebSocket /ws/stage broadcast bus and 20-byte little-endian binary framing."""

from __future__ import annotations

import asyncio
import logging
import struct
import time
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

logger = logging.getLogger(__name__)

# uint8 frame_kind, uint8 channel_id, uint16 reserved, uint32 frame_id, uint64 ts_ms, uint32 flags
HEADER_STRUCT = struct.Struct("<BBHIQI")
HEADER_SIZE = HEADER_STRUCT.size  # 20 bytes
Message = dict[str, Any] | bytes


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
        self._client_order: list[WebSocket] = []
        self._camera_producer: WebSocket | None = None
        self._producer_last_frame_at: float = 0.0
        self._frame_id = 0
        self._queues: dict[WebSocket, asyncio.Queue[Message]] = {}
        self._writers: dict[WebSocket, asyncio.Task[None]] = {}

    @property
    def has_clients(self) -> bool:
        return bool(self._clients)

    @property
    def camera_producer(self) -> WebSocket | None:
        return self._camera_producer

    def claim_producer_role(self, ws: WebSocket) -> bool:
        """Elect the first connected client as the sticky camera producer."""
        if self._camera_producer is None:
            self._camera_producer = ws
            self._producer_last_frame_at = time.monotonic()
            return True
        return ws is self._camera_producer

    def record_producer_frame(self, ws: WebSocket, stale_after_s: float = 3.0) -> bool:
        """Accept frame_kind=1 only from the elected producer, failing over if silent."""
        now = time.monotonic()
        if ws is self._camera_producer:
            self._producer_last_frame_at = now
            return True
        if self._camera_producer is None or (
            now - self._producer_last_frame_at > stale_after_s and ws in self._clients
        ):
            self._camera_producer = ws
            self._producer_last_frame_at = now
            return True
        return False

    def screen_frame(self, slot_index: int, jpeg: bytes) -> bytes:
        # Share the sequence across adapters so retargeting never rewinds it.
        self._frame_id = (self._frame_id + 1) & 0xFFFFFFFF
        return pack_binary_frame(2, slot_index, self._frame_id, time.time_ns() // 1_000_000, jpeg)

    def add(self, ws: WebSocket) -> None:
        self._clients.add(ws)
        if ws not in self._client_order:
            self._client_order.append(ws)

    def remove(self, ws: WebSocket) -> None:
        self._clients.discard(ws)
        if ws in self._client_order:
            self._client_order.remove(ws)
        self._queues.pop(ws, None)
        writer = self._writers.pop(ws, None)
        if writer and writer is not asyncio.current_task():
            writer.cancel()

    def unregister_client(self, ws: WebSocket) -> WebSocket | None:
        """Remove a client and return the newly elected producer, if failover occurred."""
        was_producer = ws is self._camera_producer
        self.remove(ws)
        if was_producer:
            if self._client_order:
                self._camera_producer = self._client_order[0]
                self._producer_last_frame_at = time.monotonic()
                return self._camera_producer
            self._camera_producer = None
            self._producer_last_frame_at = 0.0
        return None

    async def send_json_to(self, ws: WebSocket, payload: dict[str, Any]) -> None:
        queue = self._queues.get(ws)
        if queue is None:
            await self._send(ws, payload)
        elif queue.full():
            self.remove(ws)
        else:
            queue.put_nowait(payload)

    def _start_writer(self, ws: WebSocket) -> None:
        # A JPEG can fill the transport's write buffer. Once a client subscribes
        # to screens, serialize *all* its messages off the simulation task so
        # the following state_tick never waits for drain() either.
        queue: asyncio.Queue[Message] = asyncio.Queue(maxsize=80)
        self._queues[ws] = queue
        self._writers[ws] = asyncio.create_task(self._write(ws, queue))

    async def _write(self, ws: WebSocket, queue: asyncio.Queue[Message]) -> None:
        try:
            while ws in self._clients:
                await self._send(ws, await queue.get())
        finally:
            # On overflow/timeout let the browser reconnect and get a fresh
            # world_init instead of delivering an unbounded history.
            with suppress(RuntimeError, OSError, WebSocketDisconnect, TimeoutError):
                async with asyncio.timeout(1):
                    await ws.close(code=1013)

    async def broadcast_json(self, payload: dict[str, Any]) -> None:
        await self._broadcast(payload)

    async def broadcast_bytes(self, data: bytes) -> None:
        await self._broadcast(data)

    async def _broadcast(self, data: Message) -> None:
        for ws in tuple(self._clients):
            if ws not in self._queues and isinstance(data, bytes) and data[:1] == b"\x02":
                self._start_writer(ws)
            queue = self._queues.get(ws)
            if queue is None:
                await self._send(ws, data)
            elif queue.full():
                self.remove(ws)
            else:
                queue.put_nowait(data)

    async def _send(self, ws: WebSocket, data: Message) -> None:
        try:
            # A half-open transport may stall without raising a disconnect.
            async with asyncio.timeout(1.0):
                if isinstance(data, bytes):
                    await ws.send_bytes(data)
                else:
                    await ws.send_json(data)
        except Exception as exc:
            self.remove(ws)
            if isinstance(exc, (WebSocketDisconnect, OSError, RuntimeError, TimeoutError)):
                logger.warning("Removed failed stage socket %r (%r)", ws, exc)
            else:
                logger.exception("Removed failed stage socket %r", ws)

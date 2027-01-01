"""Continuous touch and live display over the Android Emulator gRPC controller."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from contextlib import aclosing, suppress

import grpc

from virtual_loom.adapters._proto import emulator_controller_pb2 as pb
from virtual_loom.adapters._proto.emulator_controller_pb2_grpc import EmulatorControllerStub
from virtual_loom.adapters.base import TouchAction
from virtual_loom.adapters.emulator_auth import discover_token
from virtual_loom.adapters.emulator_screen import Metadata, display_size, encode_frame, screenshots
from virtual_loom.schemas import normalize_grpc_target
from virtual_loom.stage_bus import StageBus

logger = logging.getLogger(__name__)
StatusListener = Callable[[str, bool, str | None], Awaitable[None]]


def _error_summary(exc: Exception) -> str:
    if isinstance(exc, grpc.aio.AioRpcError):
        code = exc.code()
        reason = {
            grpc.StatusCode.UNAVAILABLE: "emulator unavailable",
            grpc.StatusCode.UNAUTHENTICATED: "check the local emulator token",
            grpc.StatusCode.PERMISSION_DENIED: "controller access denied",
            grpc.StatusCode.DEADLINE_EXCEEDED: "controller timed out",
        }.get(code, "controller RPC failed")
        return f"gRPC {code.name}: {reason}"
    # Never include metadata or an exception dump in a public status message.
    return f"Android display or touch failed ({type(exc).__name__})"


class AndroidEmulatorAdapter:
    """One supervised session per slot. The GRBL producer never awaits I/O."""

    adapter_type = "android_emulator"

    def __init__(
        self,
        slot_id: str,
        adapter_target: str = "",
        adb_serial: str | None = None,
        *,
        grpc_endpoint: str | None = None,
        screen_resolution: tuple[int, int] = (1080, 2400),
        slot_index: int = 0,
        bus: StageBus | None = None,
        on_status: StatusListener | None = None,
    ) -> None:
        self.slot_id = slot_id
        self.slot_index = slot_index
        self.adapter_target = normalize_grpc_target(adapter_target or grpc_endpoint or "")
        self.adb_serial = adb_serial
        self.screen_resolution = screen_resolution
        self.connected = False
        self.error: str | None = None
        self._bus = bus
        self._on_status = on_status
        self._task: asyncio.Task[None] | None = None
        self._latest: bytes | None = None
        self._activity = asyncio.Event()
        self._display = (0, 0)
        self._queue: asyncio.Queue[pb.Touch] = asyncio.Queue(maxsize=64)
        self._held: dict[int, pb.Touch] = {}
        self._metadata: Metadata = ()

    async def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name=f"android:{self.slot_id}")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        self.connected = False
        self._latest = None

    def get_latest_frame_jpeg(self) -> bytes | None:
        return self._latest

    async def inject_touch(self, action: TouchAction, u: int, v: int, pointer_id: int = 0) -> None:
        if not self.connected:
            return
        self._activity.set()
        sw, sh = self.screen_resolution
        dw, dh = self._display
        # Map at sample time, before a possible profile change. SDK fields 5
        # and 6 are contact diameters (a 5 px radius on each axis).
        touch = pb.Touch(
            x=min(dw - 1, max(0, round(u * dw / sw))),
            y=min(dh - 1, max(0, round(v * dh / sh))),
            identifier=pointer_id,
            pressure=0 if action == "up" else 100,
            touch_major=10,
            touch_minor=10,
        )
        if self._queue.full():
            # A stalled transport must never replay a backlog of stale gestures.
            # Abort the gesture and release every possibly pressed identifier.
            self._discard_pending()
            for held in self._held.values():
                self._queue.put_nowait(pb.Touch(identifier=held.identifier, x=held.x, y=held.y))
            return
        self._queue.put_nowait(touch)

    def _discard_pending(self) -> None:
        while not self._queue.empty():
            self._queue.get_nowait()

    async def _send_touches(self, stub: EmulatorControllerStub) -> None:
        while True:
            touch = await self._queue.get()
            if touch.pressure:
                # An RPC timeout can occur *after* the guest has accepted down.
                self._held[touch.identifier] = touch
            await stub.sendTouch(
                pb.TouchEvent(touches=[touch]), metadata=self._metadata, timeout=0.4
            )
            if not touch.pressure:
                self._held.pop(touch.identifier, None)

    async def _release_all(self, stub: EmulatorControllerStub) -> None:
        if self._held:
            releases = [
                pb.Touch(identifier=t.identifier, x=t.x, y=t.y) for t in self._held.values()
            ]
            await stub.sendTouch(
                pb.TouchEvent(touches=releases), metadata=self._metadata, timeout=0.35
            )
            self._held.clear()

    async def _status(self, connected: bool, error: str | None) -> None:
        if (connected, error) == (self.connected, self.error):
            return
        self.connected, self.error = connected, error
        if error:
            logger.warning("Android %s: %s, reconnecting", self.slot_id, error)
        if self._on_status:
            await self._on_status(self.slot_id, connected, error)

    def _viewing(self) -> bool:
        return self._bus is None or self._bus.has_clients

    async def _capture(self, stub: EmulatorControllerStub) -> None:
        frames = screenshots(stub, self._metadata, self._viewing, self._activity)
        async with aclosing(frames) as stream:
            async for frame in stream:
                if not frame.image:
                    raise ValueError("Android display inactive")
                self._latest = await asyncio.to_thread(encode_frame, frame)
                await self._status(True, None)
                if self._bus and self._bus.has_clients:
                    packet = self._bus.screen_frame(self.slot_index, self._latest)
                    await self._bus.broadcast_bytes(packet)

    async def _session(self, stub: EmulatorControllerStub) -> None:
        self._display = await display_size(stub, self._metadata)
        await self._release_all(stub)  # Retry any unacknowledged up before new input.
        sender = asyncio.create_task(self._send_touches(stub))
        capture = asyncio.create_task(self._capture(stub))
        try:
            done, _ = await asyncio.wait((sender, capture), return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            sender.cancel()
            capture.cancel()
            await asyncio.gather(sender, capture, return_exceptions=True)
            with suppress(grpc.RpcError, TimeoutError):
                await self._release_all(stub)
            self._discard_pending()

    async def _run(self) -> None:
        delay = 0.25
        while True:
            started = time.monotonic()
            try:
                token = await asyncio.to_thread(
                    discover_token, self.adapter_target, self.adb_serial
                )
                self._metadata = (("authorization", f"Bearer {token}"),) if token else ()
                async with grpc.aio.insecure_channel(
                    self.adapter_target.removeprefix("grpc://"),
                    options=(("grpc.max_receive_message_length", 64 * 1024 * 1024),),
                ) as channel:
                    await self._session(EmulatorControllerStub(channel))
                raise ConnectionError("Emulator stream closed")
            except (grpc.RpcError, OSError, ValueError, RuntimeError) as exc:
                self._latest = None
                await self._status(False, _error_summary(exc))
                if time.monotonic() - started > 10:
                    delay = 0.25
                await asyncio.sleep(delay)
                delay = min(5.0, delay * 2)

"""Virtual screen and touch adapter backed by Magic Cloth HTTP provider."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import suppress

import httpx

from virtual_loom.adapters.base import TouchAction
from virtual_loom.schemas import normalize_http_target
from virtual_loom.stage_bus import StageBus

logger = logging.getLogger(__name__)
StatusListener = Callable[[str, bool, str | None], Awaitable[None]]


class MagicClothAdapter:
    """Bridges a Magic Cloth provider's virtual screen & touch endpoints into /ws/stage."""

    adapter_type = "magic_cloth"

    def __init__(
        self,
        slot_id: str,
        adapter_target: str = "",
        *,
        screen_resolution: tuple[int, int] = (1080, 2400),
        slot_index: int = 0,
        bus: StageBus | None = None,
        on_status: StatusListener | None = None,
    ) -> None:
        self.slot_id = slot_id
        self.slot_index = slot_index
        self.adapter_target = normalize_http_target(adapter_target)
        self.screen_resolution = screen_resolution
        self.connected = False
        self.error: str | None = None
        self._bus = bus
        self._on_status = on_status
        self._latest: bytes | None = None
        self._queue: asyncio.Queue[tuple[TouchAction, int, int, tuple[int, int]]] = asyncio.Queue(
            maxsize=64
        )
        self._held: tuple[int, int, tuple[int, int]] | None = None
        self._task: asyncio.Task[None] | None = None
        self._client = httpx.AsyncClient(timeout=2.0, trust_env=False)

    async def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name=f"magic_cloth:{self.slot_id}")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        await self._client.aclose()
        self._discard_pending()
        self._held = None
        self.connected = False
        self._latest = None

    def get_latest_frame_jpeg(self) -> bytes | None:
        return self._latest

    def set_latest_frame_jpeg(self, jpeg: bytes) -> None:
        self._latest = jpeg

    async def push_frame(self, jpeg: bytes) -> None:
        self._latest = jpeg
        await self._set_status(True, None)
        if self._bus and self._bus.has_clients:
            packet = self._bus.screen_frame(self.slot_index, jpeg)
            await self._bus.broadcast_bytes(packet)

    async def _set_status(self, connected: bool, error: str | None) -> None:
        if (connected, error) == (self.connected, self.error):
            return
        self.connected = connected
        self.error = error
        if self._on_status is not None:
            await self._on_status(self.slot_id, connected, error)

    def _discard_pending(self) -> None:
        while not self._queue.empty():
            self._queue.get_nowait()

    async def inject_touch(
        self,
        action: TouchAction,
        u: int,
        v: int,
        pointer_id: int = 0,
    ) -> None:
        _ = pointer_id
        item = (action, u, v, self.screen_resolution)
        if self._queue.full():
            self._discard_pending()
            if action == "up":
                self._queue.put_nowait(item)
            elif self._held is not None:
                self._queue.put_nowait(("up", *self._held))
                if action == "down":
                    self._queue.put_nowait(item)
            elif action == "down":
                self._queue.put_nowait(item)
            return
        self._queue.put_nowait(item)

    async def _fetch_initial_frame(self) -> None:
        if self._latest is not None:
            return
        url = f"{self.adapter_target}/api/v1/slots/{self.slot_id}/screen.jpg"
        for _ in range(5):
            if self._latest is not None:
                return
            try:
                resp = await self._client.get(url)
                if resp.status_code == 200 and resp.content.startswith(b"\xff\xd8"):
                    await self.push_frame(resp.content)
                    return
                if resp.status_code == 404:
                    return
            except httpx.HTTPError as exc:
                logger.debug("MagicCloth %s initial fetch failed: %s", self.slot_id, exc)
            await asyncio.sleep(0.5)

    async def _run(self) -> None:
        await self._fetch_initial_frame()
        url = f"{self.adapter_target}/api/v1/slots/{self.slot_id}/touch"
        while True:
            action, u, v, (sw, sh) = await self._queue.get()
            if action in ("down", "move"):
                self._held = (u, v, (sw, sh))
            try:
                resp = await self._client.post(
                    url,
                    json={"action": action, "u": u, "v": v, "width": sw, "height": sh},
                )
                if action == "up" and resp.status_code < 500:
                    self._held = None
                if resp.status_code == 200 and resp.content.startswith(b"\xff\xd8"):
                    await self.push_frame(resp.content)
                elif resp.status_code >= 400:
                    await self._set_status(False, f"HTTP {resp.status_code}")
            except httpx.HTTPError as exc:
                await self._set_status(False, f"magic-cloth touch failed ({type(exc).__name__})")

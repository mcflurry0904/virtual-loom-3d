"""TouchRouter: maps gantry (X, Y, Z) to slot pixel (u, v) with paired down/move/up."""

from __future__ import annotations

import random
import time

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.base import DeviceAdapter, TouchAction
from virtual_loom.geometry import world_mm_to_pixel
from virtual_loom.world import WorldState

# Leave a millisecond of headroom for quantized WebSocket epoch timestamps.
_MIN_MOVE_INTERVAL_SEC = 0.005


class TouchRouter:
    """Translates 60Hz gantry state into paired down/move/up touch events."""

    def __init__(
        self,
        world: WorldState,
        adapters: DeviceAdapterManager,
        rng: random.Random | None = None,
    ) -> None:
        self.world = world
        self.adapters = adapters
        self._rng = rng or random.Random()
        self.active_slot_id: str | None = None
        self.last_uv: tuple[int, int] | None = None
        self._sent_uv: tuple[int, int] | None = None
        self._contact: DeviceAdapter | None = None
        self._next_move_at = 0.0

    async def update(
        self,
        x_mm: float,
        y_mm: float,
        z_down: bool,
    ) -> tuple[str | None, tuple[int, int] | None]:
        if not z_down:
            await self._release_active()
            self.world.active_slot = None
            self.world.touch_uv = None
            return None, None

        hit_slot_id: str | None = None
        hit_uv: tuple[int, int] | None = None
        for slot in self.world.slots.values():
            uv = world_mm_to_pixel(
                slot.pose,
                slot.physical_size_mm,
                slot.screen_resolution,
                x_mm,
                y_mm,
                slot.bezel_mm,
            )
            if uv is not None:
                hit_slot_id = slot.slot_id
                hit_uv = uv
                break

        if hit_slot_id is None or hit_uv is None:
            await self._release_active()
            self.world.active_slot = None
            self.world.touch_uv = None
            return None, None

        self.world.active_slot = hit_slot_id
        self.world.touch_uv = hit_uv

        drop_rate = self.world.faults.touch_drop_rate
        if drop_rate > 0.0 and self._rng.random() < drop_rate:
            return hit_slot_id, hit_uv

        adapter = self.adapters.get(hit_slot_id)
        if self.active_slot_id != hit_slot_id or self._contact is not adapter:
            await self._release_active()
            self.active_slot_id = hit_slot_id
            self._contact = adapter

        # A frame and a segment boundary can sample the same contact back to back.
        # Keep the newest hit for up, even if it is too early to send another move.
        self.last_uv = hit_uv
        now = time.perf_counter()
        if adapter is not None and (
            self._sent_uv is None or (hit_uv != self._sent_uv and now >= self._next_move_at)
        ):
            action: TouchAction = "down" if self._sent_uv is None else "move"
            self._sent_uv = hit_uv
            self._next_move_at = now + _MIN_MOVE_INTERVAL_SEC
            await adapter.inject_touch(action, hit_uv[0], hit_uv[1], 0)

        return hit_slot_id, hit_uv

    async def _release_active(self) -> None:
        # A realtime stop can arrive while an up event is being broadcast.
        adapter, uv = self._contact, self.last_uv
        self._contact = None
        self.active_slot_id = None
        self.last_uv = None
        had_contact = self._sent_uv is not None
        self._sent_uv = None
        if had_contact and adapter is not None and uv is not None:
            await adapter.inject_touch("up", uv[0], uv[1], 0)

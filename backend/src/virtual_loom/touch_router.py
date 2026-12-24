"""TouchRouter: maps gantry (X, Y, Z) to slot pixel (u, v) with paired down/move/up."""

from __future__ import annotations

import random

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.geometry import world_mm_to_pixel
from virtual_loom.world import WorldState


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
        if self.active_slot_id != hit_slot_id:
            await self._release_active()
            self.active_slot_id = hit_slot_id
            self.last_uv = hit_uv
            if adapter is not None:
                await adapter.inject_touch("down", hit_uv[0], hit_uv[1], 0)
        elif self.last_uv != hit_uv:
            self.last_uv = hit_uv
            if adapter is not None:
                await adapter.inject_touch("move", hit_uv[0], hit_uv[1], 0)

        return hit_slot_id, hit_uv

    async def _release_active(self) -> None:
        # A realtime stop can arrive while an up event is being broadcast.
        slot_id, uv = self.active_slot_id, self.last_uv
        self.active_slot_id = None
        self.last_uv = None
        if slot_id is not None and uv is not None:
            adapter = self.adapters.get(slot_id)
            if adapter is not None:
                await adapter.inject_touch("up", uv[0], uv[1], 0)

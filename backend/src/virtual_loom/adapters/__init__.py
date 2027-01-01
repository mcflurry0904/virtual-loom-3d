"""Device adapter manager."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from virtual_loom.adapters.base import DeviceAdapter
from virtual_loom.adapters.magic_cloth import MagicClothAdapter
from virtual_loom.adapters.web_mock import TouchListener, WebMockAdapter
from virtual_loom.schemas import SlotState
from virtual_loom.stage_bus import StageBus

if TYPE_CHECKING:
    from virtual_loom.adapters.android_stub import AndroidEmulatorAdapter


def _load_android() -> type[AndroidEmulatorAdapter]:
    # Keep native gRPC loading off the motion loop, including the first hot swap.
    from virtual_loom.adapters.android_stub import AndroidEmulatorAdapter

    return AndroidEmulatorAdapter


class DeviceAdapterManager:
    """Manages DeviceAdapter instances for all active slots."""

    def __init__(
        self, touch_listener: TouchListener | None = None, bus: StageBus | None = None
    ) -> None:
        self.lock = asyncio.Lock()
        self._bus = bus
        self._slots: dict[str, SlotState] = {}
        self._adapters: dict[str, DeviceAdapter] = {}
        self._touch_listener = touch_listener

    def set_touch_listener(self, listener: TouchListener) -> None:
        self._touch_listener = listener
        for adapter in self._adapters.values():
            if isinstance(adapter, WebMockAdapter):
                adapter.add_listener(listener)

    def get(self, slot_id: str) -> DeviceAdapter | None:
        return self._adapters.get(slot_id)

    async def _on_status(self, slot_id: str, connected: bool, error: str | None) -> None:
        payload: dict[str, object] | None = None
        async with self.lock:
            slot = self._slots.get(slot_id)
            if slot is None:
                return
            slot.adapter_connected = connected
            slot.adapter_error = error
            if self._bus:
                payload = {
                    "type": "slots_updated",
                    "slots": [s.model_dump() for s in self._slots.values()],
                }
        if self._bus and payload is not None:
            await self._bus.broadcast_json(payload)

    async def ensure_slot(self, slot: SlotState) -> DeviceAdapter:
        self._slots[slot.slot_id] = slot
        existing = self._adapters.get(slot.slot_id)
        if isinstance(existing, WebMockAdapter) and slot.adapter_type == "web_mock":
            existing.screen_resolution = slot.screen_resolution
            existing.mode = slot.mock_mode
            return existing

        adapter: DeviceAdapter
        if slot.adapter_type == "android_emulator":
            android = await asyncio.to_thread(_load_android)

            if (
                isinstance(existing, android)
                and existing.adapter_target == slot.adapter_target
                and existing.adb_serial == slot.adb_serial
            ):
                existing.screen_resolution = slot.screen_resolution
                slot.adapter_connected = existing.connected
                slot.adapter_error = existing.error
                return existing
            adapter = android(
                slot_id=slot.slot_id,
                adapter_target=slot.adapter_target,
                adb_serial=slot.adb_serial,
                screen_resolution=slot.screen_resolution,
                slot_index=slot.slot_index,
                bus=self._bus,
                on_status=self._on_status,
            )
        elif slot.adapter_type == "magic_cloth":
            if (
                isinstance(existing, MagicClothAdapter)
                and existing.adapter_target == slot.adapter_target
            ):
                existing.screen_resolution = slot.screen_resolution
                slot.adapter_connected = existing.connected
                slot.adapter_error = existing.error
                return existing
            adapter = MagicClothAdapter(
                slot_id=slot.slot_id,
                adapter_target=slot.adapter_target,
                screen_resolution=slot.screen_resolution,
                slot_index=slot.slot_index,
                bus=self._bus,
                on_status=self._on_status,
            )
        else:
            mock = WebMockAdapter(
                slot_id=slot.slot_id,
                screen_resolution=slot.screen_resolution,
                mode=slot.mock_mode,
            )
            if self._touch_listener is not None:
                mock.add_listener(self._touch_listener)
            adapter = mock

        if existing is not None:
            self._adapters.pop(slot.slot_id)
            await existing.stop()
        await adapter.start()
        self._adapters[slot.slot_id] = adapter
        return adapter

    async def remove_slot(self, slot_id: str) -> None:
        self._slots.pop(slot_id, None)
        adapter = self._adapters.pop(slot_id, None)
        if adapter is not None:
            await adapter.stop()

    async def start_all(self, slots: list[SlotState]) -> None:
        for slot in slots:
            await self.ensure_slot(slot)

    async def stop_all(self) -> None:
        for slot_id in list(self._adapters.keys()):
            await self.remove_slot(slot_id)

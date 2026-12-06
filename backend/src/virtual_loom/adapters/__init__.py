"""Device adapter manager."""

from __future__ import annotations

from virtual_loom.adapters.android_stub import AndroidEmulatorAdapter
from virtual_loom.adapters.base import DeviceAdapter
from virtual_loom.adapters.web_mock import TouchListener, WebMockAdapter
from virtual_loom.schemas import SlotState


class DeviceAdapterManager:
    """Manages DeviceAdapter instances for all active slots."""

    def __init__(self, touch_listener: TouchListener | None = None) -> None:
        self._adapters: dict[str, DeviceAdapter] = {}
        self._touch_listener = touch_listener

    def set_touch_listener(self, listener: TouchListener) -> None:
        self._touch_listener = listener
        for adapter in self._adapters.values():
            if isinstance(adapter, WebMockAdapter):
                adapter.add_listener(listener)

    def get(self, slot_id: str) -> DeviceAdapter | None:
        return self._adapters.get(slot_id)

    async def ensure_slot(self, slot: SlotState) -> DeviceAdapter:
        existing = self._adapters.get(slot.slot_id)
        if existing is not None and existing.adapter_type == slot.adapter_type:
            if isinstance(existing, WebMockAdapter):
                existing.screen_resolution = slot.screen_resolution
                existing.mode = slot.mock_mode
            return existing

        if existing is not None:
            await existing.stop()

        adapter: DeviceAdapter
        if slot.adapter_type == "android_emulator":
            adapter = AndroidEmulatorAdapter(
                slot_id=slot.slot_id,
                adapter_target=slot.adapter_target,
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

        await adapter.start()
        self._adapters[slot.slot_id] = adapter
        return adapter

    async def remove_slot(self, slot_id: str) -> None:
        adapter = self._adapters.pop(slot_id, None)
        if adapter is not None:
            await adapter.stop()

    async def start_all(self, slots: list[SlotState]) -> None:
        for slot in slots:
            await self.ensure_slot(slot)

    async def stop_all(self) -> None:
        for slot_id in list(self._adapters.keys()):
            await self.remove_slot(slot_id)

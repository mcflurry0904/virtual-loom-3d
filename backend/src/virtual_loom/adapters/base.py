"""DeviceAdapter protocol for virtual phones and external emulators."""

from __future__ import annotations

from typing import Literal, Protocol

TouchAction = Literal["down", "move", "up"]


class DeviceAdapter(Protocol):
    """Unified async interface for virtual phone targets."""

    slot_id: str
    adapter_type: str

    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def inject_touch(
        self,
        action: TouchAction,
        u: int,
        v: int,
        pointer_id: int = 0,
    ) -> None: ...
    def get_latest_frame_jpeg(self) -> bytes | None: ...

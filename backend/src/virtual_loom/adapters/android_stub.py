"""Android emulator adapter stub (scrcpy / gRPC streaming only; adb shell input forbidden)."""

from __future__ import annotations

import logging

from virtual_loom.adapters.base import TouchAction

logger = logging.getLogger(__name__)


class AndroidEmulatorAdapter:
    """Skeleton adapter for Android emulators via continuous stream protocols.

    NOTE: Calling `adb shell input tap/swipe` is strictly forbidden by project rules.
    Production implementations must use scrcpy control socket or Android Emulator gRPC.
    """

    adapter_type: str = "android_emulator"

    def __init__(
        self,
        slot_id: str,
        adapter_target: str = "",
        adb_serial: str | None = None,
        scrcpy_port: int | None = None,
        grpc_endpoint: str | None = None,
    ) -> None:
        self.slot_id = slot_id
        self.adapter_target = adapter_target
        self.adb_serial = adb_serial
        self.scrcpy_port = scrcpy_port
        self.grpc_endpoint = grpc_endpoint
        self._connected = False

    async def start(self) -> None:
        logger.warning(
            "AndroidEmulatorAdapter(%s) initialized in stub mode (target=%s); "
            "connect scrcpy/gRPC stream for live device control.",
            self.slot_id,
            self.adapter_target or self.grpc_endpoint or f"scrcpy:{self.scrcpy_port}",
        )
        self._connected = False

    async def stop(self) -> None:
        self._connected = False

    async def inject_touch(
        self,
        action: TouchAction,
        u: int,
        v: int,
        pointer_id: int = 0,
    ) -> None:
        # Intentionally never shells out to `adb shell input`.
        _ = (action, u, v, pointer_id)

    def get_latest_frame_jpeg(self) -> bytes | None:
        return None

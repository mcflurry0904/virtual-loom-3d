"""Built-in HTML/Canvas + Pillow mock phone adapter."""

from __future__ import annotations

import io
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Literal, SupportsIndex, overload

from PIL import Image, ImageDraw

from virtual_loom.adapters.base import TouchAction

TouchListener = Callable[[str, TouchAction, int, int, int], Awaitable[None]]
MockMode = Literal["target_grid", "feed_scroll"]
TouchEvent = tuple[TouchAction, int, int, int]


class _TouchHistory(deque[TouchEvent]):
    """Bounded history with the previous list's slice and comparison semantics."""

    @overload
    def __getitem__(self, index: SupportsIndex, /) -> TouchEvent: ...

    @overload
    def __getitem__(self, index: slice, /) -> list[TouchEvent]: ...

    def __getitem__(self, index: SupportsIndex | slice, /) -> TouchEvent | list[TouchEvent]:
        if isinstance(index, slice):
            return list(self)[index]
        return super().__getitem__(index)

    def __eq__(self, other: object) -> bool:
        if isinstance(other, list):
            return list(self) == other
        return super().__eq__(other)

    def __ne__(self, other: object) -> bool:
        return not self == other


class WebMockAdapter:
    """Lightweight in-process mock phone with white-background target/feed rendering."""

    adapter_type: str = "web_mock"

    def __init__(
        self,
        slot_id: str,
        screen_resolution: tuple[int, int] = (1080, 2400),
        mode: MockMode = "target_grid",
    ) -> None:
        self.slot_id = slot_id
        self._screen_resolution = screen_resolution
        self._mode = mode
        self.tap_count: int = 0
        self.scroll_y: float = 0.0
        self.liked_cards: set[int] = set()
        self.strokes: deque[list[tuple[int, int]]] = deque(maxlen=20)
        self.events = _TouchHistory(maxlen=2000)
        self.active_pointer: tuple[int, int] | None = None
        self._listeners: list[TouchListener] = []
        self._last_frame: bytes | None = None
        self._dirty: bool = True

    @property
    def screen_resolution(self) -> tuple[int, int]:
        return self._screen_resolution

    @screen_resolution.setter
    def screen_resolution(self, value: tuple[int, int]) -> None:
        if self._screen_resolution != value:
            self._screen_resolution = value
            self._dirty = True

    @property
    def mode(self) -> MockMode:
        return self._mode

    @mode.setter
    def mode(self, value: MockMode) -> None:
        if self._mode != value:
            self._mode = value
            self._dirty = True

    def add_listener(self, listener: TouchListener) -> None:
        self._listeners.append(listener)

    def remove_listener(self, listener: TouchListener) -> None:
        if listener in self._listeners:
            self._listeners.remove(listener)

    async def start(self) -> None:
        self._dirty = True

    async def stop(self) -> None:
        self.active_pointer = None

    async def inject_touch(
        self,
        action: TouchAction,
        u: int,
        v: int,
        pointer_id: int = 0,
    ) -> None:
        self.events.append((action, u, v, pointer_id))
        if action == "down":
            self.active_pointer = (u, v)
            self.strokes.append([(u, v)])
        elif action == "move":
            if self.active_pointer is not None and self.mode == "feed_scroll":
                dy = v - self.active_pointer[1]
                self.scroll_y = max(0.0, self.scroll_y - dy)
            self.active_pointer = (u, v)
            if self.strokes:
                pts = self.strokes[-1]
                pts.append((u, v))
                if len(pts) > 50:
                    del pts[: len(pts) - 50]
            else:
                self.strokes.append([(u, v)])
        elif action == "up":
            self.tap_count += 1
            self.active_pointer = None

        self._dirty = True
        for listener in list(self._listeners):
            await listener(self.slot_id, action, u, v, pointer_id)

    def get_latest_frame_jpeg(self) -> bytes | None:
        if not self._dirty and self._last_frame is not None:
            return self._last_frame

        # Render a crisp scaled-down white-background preview
        w, h = 360, 800
        res_w, res_h = self.screen_resolution
        sx = w / max(1, res_w)
        sy = h / max(1, res_h)

        img = Image.new("RGB", (w, h), (255, 255, 255))
        draw = ImageDraw.Draw(img)

        if self.mode == "target_grid":
            for i in range(1, 3):
                gx = int(w * i / 3)
                draw.line([(gx, 0), (gx, h)], fill=(229, 231, 235), width=1)
            for j in range(1, 5):
                gy = int(h * j / 5)
                draw.line([(0, gy), (w, gy)], fill=(229, 231, 235), width=1)
            draw.ellipse([w // 2 - 40, h // 2 - 40, w // 2 + 40, h // 2 + 40], outline=(203, 213, 225), width=2)
        else:
            offset = int(self.scroll_y * sy) % 160
            for idx in range(6):
                y0 = 24 + idx * 140 - offset
                draw.rectangle([16, y0, w - 16, y0 + 120], outline=(209, 213, 219), fill=(249, 250, 251))

        for stroke in self.strokes:
            if len(stroke) >= 2:
                scaled = [(int(px * sx), int(py * sy)) for px, py in stroke]
                draw.line(scaled, fill=(37, 99, 235), width=3)

        if self.active_pointer is not None:
            ax = int(self.active_pointer[0] * sx)
            ay = int(self.active_pointer[1] * sy)
            draw.ellipse([ax - 8, ay - 8, ax + 8, ay + 8], fill=(220, 38, 38))

        draw.text((12, 12), f"{self.slot_id} | taps={self.tap_count}", fill=(17, 24, 39))

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85)
        self._last_frame = buf.getvalue()
        self._dirty = False
        return self._last_frame

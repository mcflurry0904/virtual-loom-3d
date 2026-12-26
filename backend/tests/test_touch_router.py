"""Tests for TouchRouter paired down/move/up and rotated slot hit detection."""

from __future__ import annotations

import asyncio
import random
import time
from itertools import pairwise

import pytest

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.base import TouchAction
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.schemas import (
    MachineConfig,
    SlotConfig,
    SlotPose,
    VirtualRackConfig,
)
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


def _make_world_with_slot(yaw_deg: float = 0.0) -> tuple[WorldState, DeviceAdapterManager]:
    rack = VirtualRackConfig(
        slots=[
            SlotConfig(
                slot_id="phone_01",
                pose=SlotPose(center_mm=(100.0, 100.0), yaw_deg=yaw_deg),
                physical_size_mm=(80.0, 160.0, 8.0),
                screen_resolution=(800, 1600),
            )
        ]
    )
    world = WorldState(rack, MachineConfig())
    adapters = DeviceAdapterManager()
    return world, adapters


async def test_touch_router_down_move_up_and_boundary_exit(monkeypatch: pytest.MonkeyPatch) -> None:
    now = 0.0
    monkeypatch.setattr(time, "perf_counter", lambda: now)
    world, adapters = _make_world_with_slot(yaw_deg=0.0)
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    mock = adapters.get("phone_01")
    assert isinstance(mock, WebMockAdapter)

    # Press at center -> down
    slot_id, uv = await router.update(100.0, 100.0, True)
    assert slot_id == "phone_01"
    assert uv == (400, 800)

    # Move inside screen -> move
    now += 1 / 60
    await router.update(110.0, 110.0, True)
    # Move outside screen -> immediate up (no sticky touch)
    slot_id2, uv2 = await router.update(200.0, 200.0, True)
    assert slot_id2 is None
    assert uv2 is None

    actions = [ev[0] for ev in mock.events]
    assert actions == ["down", "move", "up"]


async def test_tick_and_endpoint_moves_share_one_interval(monkeypatch: pytest.MonkeyPatch) -> None:
    now = 0.0
    monkeypatch.setattr(time, "perf_counter", lambda: now)
    world, adapters = _make_world_with_slot()
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    mock = adapters.get("phone_01")
    assert isinstance(mock, WebMockAdapter)
    samples: list[tuple[TouchAction, float]] = []

    async def record(slot: str, action: TouchAction, u: int, v: int, pointer: int) -> None:
        samples.append((action, now))

    mock.add_listener(record)
    await router.update(100, 100, True)
    for frame in range(61):
        # A tick and a nearby endpoint, sometimes in the same clock tick.
        now = frame / 60
        await router.update(100 + frame * 0.5, 100, True)
        now += (frame % 4) / 1000
        await router.update(100 + frame * 0.5 + 0.2, 100, True)
    assert samples[0] == ("down", 0)
    assert len(samples) - 1 == 60
    for (_, previous), (action, current) in pairwise(samples):
        assert action == "move"
        assert current - previous >= 0.004

    # Release at the latest physical hit even when that move was suppressed.
    assert world.touch_uv == (702, 800)
    now += 0.001
    await router.update(130.2, 100, False)
    assert mock.events[-1] == ("up", 702, 800, 0)
    await router.update(100, 100, True)
    await router.update(100, 100, False)
    assert samples[-3:] == [("up", now), ("down", now), ("up", now)]


async def test_skipped_move_can_be_sampled_again_at_rest(monkeypatch: pytest.MonkeyPatch) -> None:
    now = 0.0
    monkeypatch.setattr(time, "perf_counter", lambda: now)
    world, adapters = _make_world_with_slot()
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    mock = adapters.get("phone_01")
    assert isinstance(mock, WebMockAdapter)
    await router.update(100, 100, True)
    now += 0.001
    await router.update(101, 100, True)
    assert len(mock.events) == 1
    now += 1 / 60
    await router.update(101, 100, True)
    now += 1 / 60
    await router.update(101, 100, True)
    assert mock.events == [("down", 400, 800, 0), ("move", 410, 800, 0)]


async def test_stop_during_release_broadcast_does_not_duplicate_up() -> None:
    world, adapters = _make_world_with_slot()
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters)
    mock = adapters.get("phone_01")
    assert isinstance(mock, WebMockAdapter)
    await router.update(100.0, 100.0, True)

    async def broadcast(slot: str, action: TouchAction, u: int, v: int, pointer: int) -> None:
        await asyncio.sleep(0)

    mock.add_listener(broadcast)
    await asyncio.gather(router.update(100, 100, False), router.update(100, 100, False))
    assert [event[0] for event in mock.events] == ["down", "up"]


async def test_touch_router_rotated_15_deg_and_drop_rate() -> None:
    world, adapters = _make_world_with_slot(yaw_deg=15.0)
    await adapters.start_all(world.list_slots())
    router = TouchRouter(world, adapters, rng=random.Random(42))
    mock = adapters.get("phone_01")
    assert isinstance(mock, WebMockAdapter)

    slot_id, uv = await router.update(100.0, 100.0, True)
    assert slot_id == "phone_01"
    assert uv == (400, 800)
    await router.update(100.0, 100.0, False)
    assert [ev[0] for ev in mock.events] == ["down", "up"]

    # touch_drop_rate = 1.0 drops events
    mock.events.clear()
    world.faults.touch_drop_rate = 1.0
    await router.update(100.0, 100.0, True)
    assert mock.events == []

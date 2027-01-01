"""Tests for MagicClothAdapter, screen-frame push, producer election, and index cache policy."""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import WebSocket
from fastapi.testclient import TestClient

from virtual_loom.adapters.magic_cloth import MagicClothAdapter
from virtual_loom.app import create_app
from virtual_loom.schemas import (
    CameraConfig,
    MachineConfig,
    SlotConfig,
    SlotPose,
    VirtualRackConfig,
)
from virtual_loom.stage_bus import StageBus, pack_binary_frame, unpack_binary_frame


def _make_app(frontend_dist_dir: Path | None = None):
    rack = VirtualRackConfig(
        cameras={
            "sentry": CameraConfig(role="overhead_sentry"),
            "hand": CameraConfig(role="eye_in_hand"),
        },
        slots=[
            SlotConfig(
                slot_id="phone_01",
                pose=SlotPose(center_mm=(56.0, 100.0), yaw_deg=0.0),
            )
        ],
    )
    return create_app(
        rack_config=rack,
        machine_config=MachineConfig(),
        start_grbl_server=False,
        start_sim_loop=False,
        frontend_dist_dir=frontend_dist_dir,
    )


def test_magic_cloth_screen_frame_push_and_replay(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(MagicClothAdapter, "_fetch_initial_frame", AsyncMock(return_value=None))
    fake_jpeg = b"\xff\xd8\xff\xe0MAGIC_CLOTH_FRAME\xff\xd9"
    with TestClient(_make_app()) as client:
        # web_mock slot rejects screen-frame with 409
        r_conflict = client.post(
            "/api/slots/phone_01/screen-frame",
            content=fake_jpeg,
            headers={"Content-Type": "image/jpeg"},
        )
        assert r_conflict.status_code == 409

        # Invalid payload rejected with 422
        assert (
            client.post("/api/slots/phone_01/screen-frame", content=b"not-a-jpeg").status_code == 422
        )

        # Switch slot to magic_cloth
        patched = client.patch(
            "/api/slots/phone_01",
            json={"adapter_type": "magic_cloth", "adapter_target": "http://127.0.0.1:8795"},
        )
        assert patched.status_code == 200
        assert patched.json()["adapter_type"] == "magic_cloth"

        with client.websocket_connect("/ws/stage") as ws:
            init_msg = ws.receive_json()
            assert init_msg["type"] == "world_init"
            assert init_msg["capture_active"] is True

            r_ok = client.post(
                "/api/slots/phone_01/screen-frame",
                content=fake_jpeg,
                headers={"Content-Type": "image/jpeg"},
            )
            assert r_ok.status_code == 200
            assert r_ok.json()["bytes"] == len(fake_jpeg)

            upd = ws.receive_json()
            assert upd["type"] == "slots_updated"
            assert upd["slots"][0]["adapter_connected"] is True

            frame_bytes = ws.receive_bytes()
            frame = unpack_binary_frame(frame_bytes)
            assert frame.frame_kind == 2
            assert frame.channel_id == 0
            assert frame.payload == fake_jpeg

        # Reconnecting WS receives cached magic_cloth frame immediately
        with client.websocket_connect("/ws/stage") as ws2:
            init_msg = ws2.receive_json()
            assert init_msg["type"] == "world_init"
            replay = unpack_binary_frame(ws2.receive_bytes())
            assert replay.frame_kind == 2
            assert replay.payload == fake_jpeg


def test_dual_stage_ws_producer_election_and_failover() -> None:
    jpeg_a = b"\xff\xd8\xff\xe0FRAME_A\xff\xd9"
    jpeg_b = b"\xff\xd8\xff\xe0FRAME_B\xff\xd9"
    jpeg_c = b"\xff\xd8\xff\xe0FRAME_C\xff\xd9"
    with TestClient(_make_app()) as client, client.websocket_connect("/ws/stage") as ws1:
        init1 = ws1.receive_json()
        assert init1["capture_active"] is True

        ws1.send_bytes(pack_binary_frame(1, 0, 10, 1000, jpeg_a))
        with client.websocket_connect("/ws/stage") as ws2:
            init2 = ws2.receive_json()
            assert init2["capture_active"] is False

            # ws2 frame_kind=1 must be ignored while ws1 is the sticky producer
            ws2.send_bytes(pack_binary_frame(1, 0, 1, 1001, jpeg_b))
            snap = client.get("/api/cameras/sentry/snapshot.jpg")
            assert snap.content == jpeg_a
            assert snap.headers.get("X-Loom-Frame-Id") == "10"

            # Close ws1 -> ws2 is promoted and receives capture_role
            ws1.close()
            role = ws2.receive_json()
            assert role == {"type": "capture_role", "active": True}

            # ws2 sends frame_id=2 (< 10) -> server enforces monotonic frame_id=11
            ws2.send_bytes(pack_binary_frame(1, 0, 2, 1002, jpeg_c))
            snap2 = client.get("/api/cameras/sentry/snapshot.jpg")
            assert snap2.content == jpeg_c
            assert snap2.headers.get("X-Loom-Frame-Id") == "11"


def test_index_html_has_no_store_cache_control(tmp_path: Path) -> None:
    (tmp_path / "index.html").write_text("<html><body>ok</body></html>", encoding="utf-8")
    with TestClient(_make_app(frontend_dist_dir=tmp_path)) as client:
        r = client.get("/")
        assert r.status_code == 200
        assert r.headers.get("Cache-Control") == "no-store"


async def test_magic_cloth_fetch_initial_frame_mocked(monkeypatch: pytest.MonkeyPatch) -> None:
    real_sleep = asyncio.sleep

    async def fast_sleep(_seconds: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(asyncio, "sleep", fast_sleep)
    fake_jpeg = b"\xff\xd8\xff\xe0INIT_FRAME\xff\xd9"

    # 1. Transient failure followed by 200 JPEG succeeds and notifies bus/status
    attempts = 0

    def handler_retry(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        assert str(request.url) == "http://127.0.0.1:8795/api/v1/slots/phone_01/screen.jpg"
        if attempts == 1:
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(200, content=fake_jpeg)

    bus = StageBus()
    viewer = AsyncMock(spec=WebSocket)
    bus.add(viewer)
    status = AsyncMock()
    adapter = MagicClothAdapter(
        "phone_01", "http://127.0.0.1:8795", slot_index=3, bus=bus, on_status=status
    )
    await adapter._client.aclose()
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler_retry), timeout=2.0, trust_env=False
    )
    try:
        await adapter._fetch_initial_frame()
        assert attempts == 2
        assert adapter.connected is True
        assert adapter.get_latest_frame_jpeg() == fake_jpeg
        status.assert_awaited_once_with("phone_01", True, None)
        async with asyncio.timeout(1.0):
            while viewer.send_bytes.await_count == 0:
                await asyncio.sleep(0.005)
        packet = unpack_binary_frame(viewer.send_bytes.await_args.args[0])
        assert packet.frame_kind == 2
        assert packet.channel_id == 3
        assert packet.payload == fake_jpeg
    finally:
        await adapter.stop()
        bus.remove(viewer)

    # 2. 404 stops immediately without retrying 5 times
    calls_404 = 0

    def handler_404(request: httpx.Request) -> httpx.Response:
        nonlocal calls_404
        calls_404 += 1
        return httpx.Response(404)

    adapter_404 = MagicClothAdapter("phone_01", "http://127.0.0.1:8795")
    await adapter_404._client.aclose()
    adapter_404._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler_404), timeout=2.0, trust_env=False
    )
    try:
        await adapter_404._fetch_initial_frame()
        assert calls_404 == 1
        assert adapter_404.connected is False
        assert adapter_404.get_latest_frame_jpeg() is None
    finally:
        await adapter_404.stop()


async def test_magic_cloth_touch_queue_overflow_drains_and_releases_held(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(MagicClothAdapter, "_fetch_initial_frame", AsyncMock(return_value=None))
    adapter = MagicClothAdapter("phone_01", "http://127.0.0.1:8795", screen_resolution=(1000, 2000))
    down_entered = asyncio.Event()
    release_post = asyncio.Event()
    recorded: list[dict[str, object]] = []

    async def fake_post(url: str, *, json: dict[str, object]) -> httpx.Response:
        recorded.append(json)
        if json["action"] == "down":
            down_entered.set()
            await release_post.wait()
        return httpx.Response(200, content=b"\xff\xd8\xff\xd9")

    monkeypatch.setattr(adapter._client, "post", fake_post)
    await adapter.start()
    try:
        await adapter.inject_touch("down", 100, 200)
        await asyncio.wait_for(down_entered.wait(), timeout=1.0)

        # Fill queue to capacity (64) with stale moves, then trigger overflow
        for i in range(64):
            await adapter.inject_touch("move", 100 + i, 200 + i)
        assert adapter._queue.full()
        await adapter.inject_touch("move", 999, 999)

        # Queue should be drained and hold only a single clean "up" for the held pointer
        assert adapter._queue.qsize() == 1
        release_post.set()
        async with asyncio.timeout(1.0):
            while len(recorded) < 2 or adapter._held is not None:
                await asyncio.sleep(0.005)
        assert [item["action"] for item in recorded] == ["down", "up"]
        assert recorded[1] == {"action": "up", "u": 100, "v": 200, "width": 1000, "height": 2000}
    finally:
        release_post.set()
        await adapter.stop()


async def test_magic_cloth_broadcasts_release_adapters_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(MagicClothAdapter, "_fetch_initial_frame", AsyncMock(return_value=None))
    app = _make_app()
    fake_jpeg = b"\xff\xd8\xff\xe0LOCK_TEST\xff\xd9"
    broadcast_started = asyncio.Event()
    release_broadcast = asyncio.Event()

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client,
    ):
        resp = await client.patch(
            "/api/slots/phone_01",
            json={"adapter_type": "magic_cloth", "adapter_target": "http://127.0.0.1:8795"},
        )
        assert resp.status_code == 200

        slow_ws = AsyncMock(spec=WebSocket)

        async def stalled_send(*args: object) -> None:
            broadcast_started.set()
            await release_broadcast.wait()

        slow_ws.send_json.side_effect = stalled_send
        slow_ws.send_bytes.side_effect = stalled_send
        app.state.stage_bus.add(slow_ws)

        push_task = asyncio.create_task(
            client.post(
                "/api/slots/phone_01/screen-frame",
                content=fake_jpeg,
                headers={"Content-Type": "image/jpeg"},
            )
        )
        try:
            await asyncio.wait_for(broadcast_started.wait(), timeout=1.0)
            assert not app.state.adapters.lock.locked()
            async with asyncio.timeout(0.5):
                async with app.state.adapters.lock:
                    pass
        finally:
            release_broadcast.set()
            app.state.stage_bus.remove(slow_ws)
            push_resp = await push_task
            assert push_resp.status_code == 200

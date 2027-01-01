"""Tests for MagicClothAdapter, screen-frame push, producer election, and index cache policy."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from virtual_loom.app import create_app
from virtual_loom.schemas import (
    CameraConfig,
    MachineConfig,
    SlotConfig,
    SlotPose,
    VirtualRackConfig,
)
from virtual_loom.stage_bus import pack_binary_frame, unpack_binary_frame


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


def test_magic_cloth_screen_frame_push_and_replay() -> None:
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

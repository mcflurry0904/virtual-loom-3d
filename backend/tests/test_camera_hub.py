"""Tests for CameraHub, /ws/stage binary framing, and MJPEG streaming."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from virtual_loom.app import create_app
from virtual_loom.camera_hub import CameraHub
from virtual_loom.schemas import (
    CameraConfig,
    MachineConfig,
    SlotConfig,
    SlotPose,
    VirtualRackConfig,
)
from virtual_loom.stage_bus import pack_binary_frame


@pytest.mark.parametrize(
    ("request_origin", "expected"),
    [
        ("https://rack.example:9898", "https://rack.example:9898"),
        ("http://0.0.0.0:8770", "http://127.0.0.1:8770"),
    ],
)
def test_list_cameras_uses_request_origin_for_wildcard_bind(
    request_origin: str, expected: str
) -> None:
    rack = VirtualRackConfig(cameras={"sentry": CameraConfig(role="overhead_sentry")})
    rack.server.host = "0.0.0.0"
    app = create_app(rack_config=rack, start_grbl_server=False, start_sim_loop=False)
    with TestClient(app, base_url=request_origin) as client:
        camera = client.get("/api/cameras").json()["cameras"][0]
        base = f"{expected}/api/cameras/sentry"
        assert camera["snapshot_url"] == f"{base}/snapshot.jpg"
        assert camera["mjpeg_url"] == f"{base}/stream.mjpg"
        assert client.get(camera["snapshot_url"]).status_code == 200


def _make_client() -> TestClient:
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
    app = create_app(
        rack_config=rack,
        machine_config=MachineConfig(),
        start_grbl_server=False,
        start_sim_loop=False,
    )
    return TestClient(app)


def test_camera_placeholder_and_ws_binary_upload() -> None:
    with _make_client() as client:
        # Before any frame arrives, placeholder is returned
        r0 = client.get("/api/cameras/sentry/snapshot.jpg")
        assert r0.status_code == 200
        assert r0.headers.get("X-Loom-Frame-Placeholder") == "1"
        assert "X-Loom-Gantry-Pos" in r0.headers

        fake_jpeg = b"\xff\xd8\xff\xe0FAKE_JPEG_DATA\xff\xd9"
        packet = pack_binary_frame(
            frame_kind=1,
            channel_id=0,
            frame_id=42,
            ts_ms=1765012345678,
            payload=fake_jpeg,
        )

        with client.websocket_connect("/ws/stage") as ws:
            init_msg = ws.receive_json()
            assert init_msg["type"] == "world_init"
            mock = client.app.state.adapters.get("phone_01")
            original = mock.get_latest_frame_jpeg()

            ws.send_bytes(packet)
            ws.send_json(
                {
                    "type": "mock_mode_change",
                    "slot_id": "phone_01",
                    "mode": "feed_scroll",
                }
            )
            upd = ws.receive_json()
            assert upd["type"] == "slots_updated"
            assert upd["slots"][0]["mock_mode"] == "feed_scroll"
            assert mock.get_latest_frame_jpeg() != original

        r1 = client.get("/api/cameras/sentry/snapshot.jpg")
        assert r1.status_code == 200
        assert r1.content == fake_jpeg
        assert r1.headers.get("X-Loom-Frame-Id") == "42"
        assert r1.headers.get("X-Loom-Timestamp-Ms") == "1765012345678"
        assert r1.headers.get("X-Loom-Frame-Placeholder") is None


async def test_camera_hub_mjpeg_stream() -> None:
    hub = CameraHub(("sentry",))
    await hub.update_frame("sentry", 1, 1000, "10.000,20.000,0", b"JPEG_1")
    stream = hub.mjpeg_stream("sentry")
    chunk = await anext(stream)
    assert b"--frame\r\nContent-Type: image/jpeg" in chunk
    assert b"JPEG_1" in chunk

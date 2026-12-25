"""Tests for REST gateway APIs (/api/slots, /api/power, /api/cameras, /api/faults)."""

from __future__ import annotations

import html
import json
import time
from pathlib import Path

import yaml
from fastapi.testclient import TestClient

from virtual_loom.app import create_app
from virtual_loom.routes.mock_phone import _render_mock_phone_html
from virtual_loom.schemas import (
    CameraConfig,
    MachineConfig,
    SlotConfig,
    SlotPose,
    VirtualRackConfig,
)
from virtual_loom.world import WorldState


def _make_client() -> TestClient:
    rack = VirtualRackConfig(
        cameras={
            "sentry": CameraConfig(role="overhead_sentry", resolution=(1280, 720)),
            "hand": CameraConfig(role="eye_in_hand", resolution=(960, 540)),
        },
        slots=[
            SlotConfig(
                slot_id="phone_01",
                pose=SlotPose(center_mm=(56.0, 100.0), yaw_deg=0.0),
                charging=False,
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


def test_init_stations_require_both_mount_and_profile() -> None:
    pose = SlotPose(center_mm=(0, 0))
    rack = VirtualRackConfig(slots=[
        SlotConfig(slot_id="mounted", pose=pose, station_mm=(0, 0), profile_id="a"),
        SlotConfig(slot_id="empty", pose=pose, station_mm=(1, 2)),
        SlotConfig(slot_id="loose", pose=pose, profile_id="b"),
    ])
    init = WorldState(rack, MachineConfig()).build_world_init_payload()
    assert init["stations"] == {"mounted": "a"}


def test_mock_phone_escapes_slot_id_in_html_and_script() -> None:
    slot_id = '"&</script><div>` ${1+2}'
    page = _render_mock_phone_html(slot_id, 1080, 2400)
    assert html.escape(slot_id) in page
    assert page.count("</script>") == 1
    literal = page.split("const slotId = ", 1)[1].split(";\n", 1)[0]
    assert json.loads(literal) == slot_id
    assert "encodeURIComponent(slotId)" in page


def test_mock_phone_ignores_bad_messages_and_keeps_connection() -> None:
    with (
        _make_client() as client,
        client.websocket_connect("/ws/mock-phone/phone_01") as phone,
    ):
        phone.send_bytes(b"binary")
        phone.send_text("{")
        phone.send_json([])
        pointer = {"type": "pointer", "action": "down", "v": 34}
        phone.send_json(pointer)
        for bad in ("bad", True, None, [], {}):
            phone.send_json({**pointer, "u": bad})
        phone.send_text('{"type":"pointer","action":"down","u":1,"v":1e999}')
        phone.send_json({**pointer, "u": 12})
        event = phone.receive_json()
        assert (event["type"], event["u"], event["v"]) == ("touch", 12, 34)


def test_touch_websockets_share_server_epoch_timestamp() -> None:
    with (
        _make_client() as client,
        client.websocket_connect("/ws/stage") as stage,
        client.websocket_connect("/ws/mock-phone/phone_01") as phone,
    ):
        assert stage.receive_json()["type"] == "world_init"
        for action in ("down", "move", "up"):
            before = time.time() * 1000.0
            phone.send_json({"type": "pointer", "action": action, "u": 12, "v": 34})
            touch = phone.receive_json()
            mirrored = stage.receive_json()
            assert isinstance(touch["ts_ms"], (int, float))
            assert before <= touch["ts_ms"] <= time.time() * 1000.0
            assert touch == {
                "type": "touch", "action": action, "u": 12, "v": 34,
                "pointer_id": 0, "ts_ms": touch["ts_ms"],
            }
            assert mirrored == {**touch, "type": "mock_phone_touch", "slot_id": "phone_01"}


def test_slots_crud_upsert_and_export_yaml() -> None:
    with _make_client() as client:
        r = client.get("/api/slots")
        assert r.status_code == 200
        assert len(r.json()) == 1

        # PUT upsert new slot
        r_put = client.put(
            "/api/slots/phone_02",
            json={
                "model_name": "Generic-6.7-inch",
                "pose": {"center_mm": [146.0, 100.0], "yaw_deg": 5.0},
            },
        )
        assert r_put.status_code == 200
        assert r_put.json()["slot_id"] == "phone_02"

        # PATCH slot
        r_patch = client.patch(
            "/api/slots/phone_02",
            json={"pose": {"center_mm": [150.0, 105.0], "yaw_deg": 0.0}},
        )
        assert r_patch.status_code == 200
        assert r_patch.json()["pose"]["center_mm"] == [150.0, 105.0]

        # Export phones.yaml
        r_yaml = client.get("/api/slots/export-phones-yaml")
        assert r_yaml.status_code == 200
        parsed = yaml.safe_load(r_yaml.text)
        assert isinstance(parsed["phones"], dict)
        assert len(parsed["phones"]) == 2
        assert set(parsed["phones"].keys()) == {"phone_01", "phone_02"}
        phone_01 = parsed["phones"]["phone_01"]
        assert "screen_resolution" in phone_01
        assert "safe_margin_mm" in phone_01
        assert len(phone_01["calibration_points"]["pixel"]) == 4
        assert len(phone_01["calibration_points"]["physical_mm"]) == 4

        # DELETE slot
        r_del = client.delete("/api/slots/phone_02")
        assert r_del.status_code == 200
        assert client.delete("/api/slots/phone_02").status_code == 404


def test_patch_slot_preserves_pose_drifted_on_non_pose_patch() -> None:
    with _make_client() as client:
        # Mark slot as drifted (simulating physical drag)
        r_drift = client.patch("/api/slots/phone_01", json={"pose_drifted": True})
        assert r_drift.status_code == 200
        assert r_drift.json()["pose_drifted"] is True

        # Non-pose patches must preserve pose_drifted=True
        r_mock = client.patch("/api/slots/phone_01", json={"mock_mode": "feed_scroll"})
        assert r_mock.status_code == 200
        assert r_mock.json()["mock_mode"] == "feed_scroll"
        assert r_mock.json()["pose_drifted"] is True

        r_model = client.patch("/api/slots/phone_01", json={"model_name": "Test-Phone"})
        assert r_model.status_code == 200
        assert r_model.json()["model_name"] == "Test-Phone"
        assert r_model.json()["pose_drifted"] is True

        # Updating pose clears pose_drifted to False
        r_pose = client.patch(
            "/api/slots/phone_01",
            json={"pose": {"center_mm": [56.0, 100.0], "yaw_deg": 0.0}},
        )
        assert r_pose.status_code == 200
        assert r_pose.json()["pose_drifted"] is False


def test_power_faults_cameras_and_mock_phone() -> None:
    with _make_client() as client:
        r_pow = client.get("/api/power")
        assert r_pow.status_code == 200
        assert r_pow.json()["fan_rpm"] == 0
        assert r_pow.json()["slots"]["phone_01"]["charging"] is False

        r_tog = client.patch("/api/power/phone_01", json={"charging": True})
        assert r_tog.status_code == 200
        assert r_tog.json()["charging"] is True

        r_flt = client.post(
            "/api/faults",
            json={"grbl_timeout_next": True, "grbl_alarm_after_lines": 5, "touch_drop_rate": 0.2},
        )
        assert r_flt.status_code == 200
        assert client.get("/api/faults").json()["touch_drop_rate"] == 0.2

        r_cam = client.get("/api/cameras")
        assert r_cam.status_code == 200
        cams = {c["cam_id"]: c for c in r_cam.json()["cameras"]}
        assert cams["sentry"]["snapshot_url"].endswith("/api/cameras/sentry/snapshot.jpg")

        r_cfg = client.patch("/api/cameras/sentry/config", json={"glare_enabled": True, "noise_level": 0.15})
        assert r_cfg.status_code == 200
        assert r_cfg.json()["config"]["glare_enabled"] is True

        r_mock = client.get("/mock-phone/phone_01")
        assert r_mock.status_code == 200
        assert "Mock Phone - phone_01" in r_mock.text


def test_serves_built_frontend_dist_without_shadowing_apis(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    (dist_dir / "index.html").write_text("<html><body>virtual-loom-ui</body></html>", encoding="utf-8")

    app = create_app(
        rack_config=VirtualRackConfig(),
        machine_config=MachineConfig(),
        start_grbl_server=False,
        start_sim_loop=False,
        frontend_dist_dir=dist_dir,
    )
    with TestClient(app) as client:
        r_ui = client.get("/")
        assert r_ui.status_code == 200
        assert "virtual-loom-ui" in r_ui.text

        r_health = client.get("/health")
        assert r_health.status_code == 200
        assert r_health.json()["status"] == "ok"

        r_slots = client.get("/api/slots")
        assert r_slots.status_code == 200

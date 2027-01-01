"""Fixed vise stations, active display calibration and profile replacement."""

from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.app import create_app
from virtual_loom.config import load_virtual_rack_config
from virtual_loom.geometry import (
    build_calibration_points,
    calibration_to_body,
    world_mm_to_pixel,
)
from virtual_loom.schemas import SlotPose
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState


@pytest.fixture
def world() -> WorldState:
    return WorldState(*load_virtual_rack_config(
        Path(__file__).resolve().parents[2] / "config" / "virtual_rack.yaml"
    ))


def test_station_is_not_the_device_centre(world: WorldState) -> None:
    models = ["iphone_16_pro", "android_budget_67", "android_flagship_63", "legacy_compact_16_9"]
    slots = world.list_slots()
    assert len(slots) == 8
    for i, profile in enumerate([0, 1, 2, 3, 2, 3, 0, 1]):
        slot = slots[i]
        assert slot.profile_id == models[profile]
        x, z = (44 + 104 * (i % 4), 88 if i < 4 else 312)
        assert slot.station_mm == (x, z)
        w, h, _ = slot.physical_size_mm
        assert slot.pose.center_mm == pytest.approx((x - 40 + w / 2, z + 86 - h / 2))
    assert slots[1].calibration_points.physical_mm == [
        [110.6, 9.2], [181.9, 9.2], [181.9, 166.2], [110.6, 166.2]
    ]


async def test_budget_touch_rejects_chin_and_maps_active_display(world: WorldState) -> None:
    router = TouchRouter(world, DeviceAdapterManager())
    assert await router.update(146.25, 87.7, True) == ("phone_02", (360, 800))
    assert await router.update(110.6, 9.2, True) == ("phone_02", (0, 0))
    assert await router.update(181.9, 166.2, True) == ("phone_02", (719, 1599))
    for x, y in [(146, 169), (146, 8), (109, 90), (183, 90)]:
        assert await router.update(x, y, True) == (None, None)


def test_asymmetric_rotated_screen_round_trip() -> None:
    pose = SlotPose(center_mm=(50, 80), yaw_deg=90)
    bezel = (3.2, 2.6, 7.8, 2.6)
    size = (76.5, 168.0, 8.9)
    cal = build_calibration_points(pose, size, (720, 1600), bezel)
    assert calibration_to_body(cal, 8.9, bezel) == (pose, size)
    assert world_mm_to_pixel(pose, size, (720, 1600), 52.3, 80, bezel) == (360, 800)


def test_swap_keeps_station_and_exports_display(world: WorldState) -> None:
    app = create_app(world.rack_config, world.machine_config,
                     start_grbl_server=False, start_sim_loop=False)
    with TestClient(app) as client, client.websocket_connect("/ws/stage") as ws:
        init = ws.receive_json()
        assert len(world.rack_config.device_profiles) == 4
        assert "device_profiles" not in init
        url = "/api/slots/phone_01"
        for key, profile in world.rack_config.device_profiles.items():
            resp = client.patch(url, json={"profile_id": key})
            assert resp.status_code == 200
            slot = resp.json()
            assert ws.receive_json()["slots"][0] == slot
            assert slot["station_mm"] == [44, 88]
            w, h, _ = profile.body_size_mm
            assert slot["pose"]["center_mm"] == pytest.approx([4 + w / 2, 174 - h / 2])
            t, r, b, left = profile.bezel_mm
            exported = yaml.safe_load(client.get("/api/slots/export-phones-yaml").text)
            phone = exported["phones"]["phone_01"]
            assert phone["screen_resolution"] == list(profile.screen_resolution)
            assert phone["calibration_points"] == slot["calibration_points"]
            points = phone["calibration_points"]["physical_mm"]
            assert points[0] == pytest.approx([4 + left, 174 - h + t])
            assert points[2] == pytest.approx([4 + w - r, 174 - b])
            assert client.patch(url, json={"calibration_points": phone["calibration_points"]}).json()[
                "physical_size_mm"
            ] == list(profile.body_size_mm)
            ws.receive_json()
        assert client.patch(url, json={"profile_id": "unknown"}).status_code == 422
        assert client.delete(url).status_code == 200
        restored = client.post("/api/slots", json={"slot_id": "phone_01", "profile_id": "iphone_16_pro"})
        assert restored.json()["station_mm"] == [44, 88]


def test_calibration_put_preserves_profile_bezel_appearance_and_thickness(
    world: WorldState,
) -> None:
    app = create_app(
        world.rack_config, world.machine_config, start_grbl_server=False, start_sim_loop=False
    )
    with TestClient(app) as client:
        slots = {s["slot_id"]: s for s in client.get("/api/slots").json()}
        p2 = slots["phone_02"]
        assert p2["profile_id"] == "android_budget_67"
        assert p2["bezel_mm"] == [3.2, 2.6, 7.8, 2.6]
        assert p2["physical_size_mm"] == [76.5, 168.0, 8.9]

        # Gateway calibration PUT omits pose, physical_size_mm, profile_id, and bezel_mm.
        put_resp = client.put(
            "/api/slots/phone_02",
            json={
                "model_name": p2["model_name"],
                "screen_resolution": p2["screen_resolution"],
                "safe_margin_mm": p2["safe_margin_mm"],
                "calibration_points": p2["calibration_points"],
            },
        )
        assert put_resp.status_code == 200
        updated = put_resp.json()
        assert updated["profile_id"] == "android_budget_67"
        assert updated["bezel_mm"] == [3.2, 2.6, 7.8, 2.6]
        assert updated["corner_radius_mm"] == 5.0
        assert updated["cutout"] == "waterdrop"
        assert updated["finish"] == "#647D91"
        assert updated["physical_size_mm"] == pytest.approx([76.5, 168.0, 8.9])
        assert updated["pose"]["center_mm"] == pytest.approx(p2["pose"]["center_mm"])
        assert updated["pose"]["yaw_deg"] == pytest.approx(p2["pose"]["yaw_deg"])

        # Drifted calibration points preserve appearance/bezel/thickness, but clear profile_id.
        shifted_cal = {
            "pixel": p2["calibration_points"]["pixel"],
            "physical_mm": [[x + 2.0, y] for x, y in p2["calibration_points"]["physical_mm"]],
        }
        drifted_resp = client.put(
            "/api/slots/phone_02",
            json={
                "model_name": p2["model_name"],
                "screen_resolution": p2["screen_resolution"],
                "calibration_points": shifted_cal,
            },
        )
        assert drifted_resp.status_code == 200
        drifted = drifted_resp.json()
        assert drifted["profile_id"] is None
        assert drifted["bezel_mm"] == [3.2, 2.6, 7.8, 2.6]
        assert drifted["corner_radius_mm"] == 5.0
        assert drifted["cutout"] == "waterdrop"
        assert drifted["finish"] == "#647D91"
        assert drifted["physical_size_mm"] == pytest.approx([76.5, 168.0, 8.9])
        assert drifted["pose"]["center_mm"] == pytest.approx(
            [p2["pose"]["center_mm"][0] + 2.0, p2["pose"]["center_mm"][1]]
        )

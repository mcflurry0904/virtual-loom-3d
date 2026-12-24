"""Tests for geometry transforms and YAML config loading."""

from __future__ import annotations

from math import radians, tan
from pathlib import Path

import pytest
from typer.testing import CliRunner

from virtual_loom.cli import app as cli_app
from virtual_loom.config import load_virtual_rack_config, resolve_rack_config_path
from virtual_loom.geometry import (
    build_calibration_points,
    corners_to_pose,
    pose_to_corners,
    world_mm_to_pixel,
)
from virtual_loom.schemas import SlotPose


@pytest.mark.parametrize("yaw_deg", [0.0, 15.0, -30.0, 90.0])
def test_pose_corners_roundtrip(yaw_deg: float) -> None:
    center = (120.5, 185.25)
    width = 72.0
    height = 160.0

    corners = pose_to_corners(center, yaw_deg, width, height)
    rec_center, rec_yaw, rec_w, rec_h = corners_to_pose(corners)

    assert abs(rec_center[0] - center[0]) < 1e-4
    assert abs(rec_center[1] - center[1]) < 1e-4
    assert abs(rec_yaw - yaw_deg) < 1e-4
    assert abs(rec_w - width) < 1e-4
    assert abs(rec_h - height) < 1e-4


def test_world_mm_to_pixel_unrotated() -> None:
    pose = SlotPose(center_mm=(56.0, 100.0), yaw_deg=0.0)
    size = (72.0, 160.0, 8.2)
    res = (1080, 2400)

    # Center -> (540, 1200)
    assert world_mm_to_pixel(pose, size, res, 56.0, 100.0) == (540, 1200)
    # Top-left corner (56 - 36 = 20, 100 - 80 = 20) -> (0, 0)
    assert world_mm_to_pixel(pose, size, res, 20.0, 20.0) == (0, 0)
    # Bottom-right corner (92, 180) -> clamped to (1079, 2399)
    assert world_mm_to_pixel(pose, size, res, 92.0, 180.0) == (1079, 2399)
    # Outside bounds -> None
    assert world_mm_to_pixel(pose, size, res, 19.9, 100.0) is None
    assert world_mm_to_pixel(pose, size, res, 56.0, 180.1) is None


def test_world_mm_to_pixel_rotated_90_and_15() -> None:
    # 90 deg clockwise: local +X (top-right) points along world +Y (down)
    pose90 = SlotPose(center_mm=(100.0, 100.0), yaw_deg=90.0)
    size = (80.0, 160.0, 8.0)
    res = (800, 1600)

    # World (100, 140) is +40mm in world Y -> local +40mm in X (right edge, middle Y)
    uv = world_mm_to_pixel(pose90, size, res, 100.0, 140.0)
    assert uv is not None
    assert uv[0] == 799
    assert abs(uv[1] - 800) <= 1

    # 15 deg: check corners map back to expected pixels
    pose15 = SlotPose(center_mm=(150.0, 150.0), yaw_deg=15.0)
    cal = build_calibration_points(pose15, size, res)
    tl = cal.physical_mm[0]
    br = cal.physical_mm[2]
    assert world_mm_to_pixel(pose15, size, res, tl[0], tl[1]) == (0, 0)
    assert world_mm_to_pixel(pose15, size, res, br[0], br[1]) == (799, 1599)


def test_load_virtual_rack_config() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    rack_path = repo_root / "config" / "virtual_rack.yaml"
    rack_cfg, machine_cfg = load_virtual_rack_config(rack_path)

    assert rack_cfg.server.http_port == 8770
    assert rack_cfg.server.grbl_tcp_port == 8761
    assert machine_cfg.machine.work_area_mm.x_max == 400.0
    assert len(rack_cfg.slots) == 8


@pytest.mark.parametrize("name", ["virtual_rack.yaml", "presets/matrix_8.yaml"])
def test_sentry_includes_vise_extents_with_five_percent_margin(name: str) -> None:
    rack, _ = load_virtual_rack_config(Path(__file__).resolve().parents[2] / "config" / name)
    camera = rack.cameras["sentry"]
    assert camera.position_mm == (200, 200, 460)
    assert camera.look_at_mm == (200, 200, 0)
    width, height = camera.resolution
    assert width / height == pytest.approx(16 / 9)
    cx, cy, elevation = camera.position_mm
    # Project the fully open v2 vise envelope at the maximum screen height.
    half_height = (elevation - 15) * tan(radians(camera.fov_deg / 2))
    for slot in rack.slots:
        assert slot.station_mm is not None
        x, y = slot.station_mm
        assert abs(x - cx) + 50 <= 0.9 * half_height * width / height
        assert max(abs(y - 108 - cy), abs(y + 104 - cy)) <= 0.9 * half_height


def test_resolve_rack_config_path_and_presets(monkeypatch: pytest.MonkeyPatch) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    backend_dir = repo_root / "backend"
    monkeypatch.delenv("VIRTUAL_LOOM_CONFIG", raising=False)

    # Default from repo root
    monkeypatch.chdir(repo_root)
    assert resolve_rack_config_path() == (repo_root / "config" / "virtual_rack.yaml").resolve()

    # Default from backend/ subdir
    monkeypatch.chdir(backend_dir)
    assert resolve_rack_config_path() == (repo_root / "config" / "virtual_rack.yaml").resolve()

    # Preset matrix_8 from backend/ subdir
    preset_path = resolve_rack_config_path(preset="matrix_8")
    assert preset_path == (repo_root / "config" / "presets" / "matrix_8.yaml").resolve()
    rack_cfg, _ = load_virtual_rack_config(preset_path)
    assert len(rack_cfg.slots) == 8

    # Env var override
    monkeypatch.setenv("VIRTUAL_LOOM_CONFIG", str(preset_path))
    assert resolve_rack_config_path() == preset_path

    # Mutual exclusion
    with pytest.raises(ValueError, match="Cannot specify both"):
        resolve_rack_config_path(config=preset_path, preset="matrix_8")


def test_cli_validate_config_zero_args_and_preset(monkeypatch: pytest.MonkeyPatch) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    monkeypatch.chdir(repo_root / "backend")
    monkeypatch.delenv("VIRTUAL_LOOM_CONFIG", raising=False)
    runner = CliRunner()

    res_default = runner.invoke(cli_app, ["validate-config"])
    assert res_default.exit_code == 0
    assert "slots=8" in res_default.stdout

    res_preset = runner.invoke(cli_app, ["validate-config", "--preset", "matrix_8"])
    assert res_preset.exit_code == 0
    assert "slots=8" in res_preset.stdout

    res_conflict = runner.invoke(
        cli_app,
        ["validate-config", "--config", "../config/virtual_rack.yaml", "--preset", "matrix_8"],
    )
    assert res_conflict.exit_code == 2

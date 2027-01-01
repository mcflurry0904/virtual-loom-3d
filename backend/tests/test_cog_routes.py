"""The optional CAD export must not interfere with the rack or the built UI."""

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from virtual_loom import config
from virtual_loom.app import create_app
from virtual_loom.cli import app


def _client(directory: Path | None = None) -> TestClient:
    return TestClient(create_app(
        start_grbl_server=False, start_sim_loop=False, cog_twin_dir=directory,
    ))


def _export(directory: Path) -> Path:
    directory.mkdir(parents=True)
    data = {
        "schema_version": "2.0.0", "unit": "mm", "up_axis": "Y",
        "anchor_bindings": {"slot": {
            "phone_lift_mm": 4.5,
            "stations": [{"slot_id": "phone_01", "position_mm": [44, 0, 88]}],
            "clamp_kinematics": {"hardware_local": [{"name": "knob", "diameter_mm": 7}]},
        }},
        "drivetrain": {"motor": "17HS4401", "belt": {"planes_y_mm": [124, 168]}},
        "wiring": {"reference_xy_mm": [200, 200], "umbilical_flat": {
            "clip_instance": "y_rail_harness_clip_1", "motion_xy_coefficients": [[0.5, 1]],
        }},
        "optics": {
            "hand_carriage_mm": [0, -68, 45.203864],
            "hand_cam_mount_face_carriage_mm": [0, -40.4, 45.203864],
            "hand_cam_standoff_mm": 4,
            "sentry_frame_mm": [200, 460, 200],
        },
        "parts": [{"glb_path": "deck.glb"}],
    }
    (directory / "manifest.json").write_text(json.dumps(data), encoding="utf-8")
    (directory / "deck.glb").write_bytes(b"glTF-1")
    return directory


def test_manifest_and_models_are_read_afresh(tmp_path: Path) -> None:
    directory = _export(tmp_path / "twin")
    manifest = directory / "manifest.json"
    original = json.loads(manifest.read_text(encoding="utf-8"))
    with _client(directory) as client:
        response = client.get("/api/cog/manifest")
        assert response.status_code == 200
        assert response.json() == {**original, "available": True}
        assert response.headers["cache-control"] == "no-cache"
        assert json.loads(manifest.read_text(encoding="utf-8")) == original
        model = client.get("/api/cog/assets/deck.glb")
        assert model.status_code == 200
        assert model.headers["content-type"] == "model/gltf-binary"
        assert model.headers["cache-control"] == "no-cache"
        assert model.content == b"glTF-1"
        assert client.get("/api/cog/assets/missing.glb").status_code == 404

        manifest.write_text("{", encoding="utf-8")
        assert client.get("/api/cog/manifest").json() == {"available": False, "parts": []}
        manifest.write_text('{"parts": [], "revision": 2}', encoding="utf-8")
        (directory / "deck.glb").write_bytes(b"glTF-2")
        assert client.get("/api/cog/manifest").json()["revision"] == 2
        assert client.get("/api/cog/assets/deck.glb").content == b"glTF-2"


def test_discovery_requires_manifest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LOOM_COG_TWIN_DIR", raising=False)
    monkeypatch.setattr(config, "_find_repo_root", lambda: tmp_path / "virtual-loom-3d")
    directory = tmp_path / "loom-cog" / "dist" / "twin"
    directory.mkdir(parents=True)
    (directory / "deck.glb").write_bytes(b"glTF")
    assert config.resolve_cog_twin_dir() is None
    (directory / "manifest.json").write_text('{"parts": []}', encoding="utf-8")
    with _client() as client:
        assert client.get("/api/cog/manifest").json()["available"] is True
    # An explicit missing path must never silently select a different export.
    with _client(tmp_path / "missing") as client:
        response = client.get("/api/cog/manifest")
        assert response.status_code == 200
        assert response.json() == {"available": False, "parts": []}
        assert client.get("/api/cog/assets/deck.glb").status_code == 404
        assert client.get("/health").status_code == 200
        assert client.get("/api/slots").status_code == 200


def test_cog_config_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LOOM_COG_TWIN_DIR", raising=False)
    yaml_dir = _export(tmp_path / "yaml")
    env_dir = _export(tmp_path / "env")
    cli_dir = _export(tmp_path / "cli")
    path = tmp_path / "virtual_rack.yaml"
    path.write_text("machine_config: machine.yaml\ncog_twin_dir: yaml\n", encoding="utf-8")
    (tmp_path / "machine.yaml").write_text("{}", encoding="utf-8")
    rack, machine = config.load_virtual_rack_config(path)
    assert create_app(rack, machine).state.cog_twin_dir == yaml_dir
    monkeypatch.setenv("LOOM_COG_TWIN_DIR", str(env_dir))
    assert create_app(rack, machine).state.cog_twin_dir == env_dir
    with patch("virtual_loom.cli.uvicorn.run") as run:
        result = CliRunner().invoke(app, ["serve", "-c", str(path), "--cog-twin-dir", str(cli_dir)])
        assert result.exit_code == 0, result.output
        assert run.call_args.args[0].state.cog_twin_dir == cli_dir


@pytest.mark.parametrize("name", [
    "%2e%2e%2foutside.glb", "..%5Coutside.glb", "%2Fdeck.glb", "C%3A%5Cdeck.glb",
    "sub%2Fdeck.glb", "manifest.json", "deck.glb.txt", "deck.glb%00.glb",
])
def test_only_single_glb_filenames(tmp_path: Path, name: str) -> None:
    directory = _export(tmp_path / "twin")
    (tmp_path / "outside.glb").write_bytes(b"private")
    (directory / "deck.glb.txt").write_bytes(b"private")
    with _client(directory) as client:
        assert client.get(f"/api/cog/assets/{name}").status_code in (400, 404)


def test_resolved_target_must_stay_in_export(tmp_path: Path) -> None:
    outside = _export(tmp_path / "private")
    directory = tmp_path / "twin"
    directory.mkdir()
    manifest = directory / "manifest.json"
    manifest.write_text('{"parts": []}', encoding="utf-8")
    link = directory / "deck.glb"
    with _client(directory) as client:
        try:
            link.symlink_to(outside / "deck.glb")
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
            # Without Windows symlink privileges, redirect the export directory
            # itself via a junction after startup. Both files must stay private.
            import _winapi

            manifest.unlink()
            directory.rmdir()
            _winapi.CreateJunction(str(outside), str(directory))
            assert client.get("/api/cog/manifest").json() == {"available": False, "parts": []}
        assert link.resolve(strict=True) == outside / "deck.glb"
        assert client.get("/api/cog/assets/deck.glb").status_code == 404

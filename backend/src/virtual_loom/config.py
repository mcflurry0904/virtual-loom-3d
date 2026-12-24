"""YAML configuration loading, auto-discovery, and validation."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml

from virtual_loom.geometry import mounted_profile
from virtual_loom.schemas import DeviceProfile, MachineConfig, VirtualRackConfig


def _read_yaml(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise FileNotFoundError(f"Config file not found: {path}")
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TypeError(f"Config root must be a mapping in {path}")
    return raw


def _find_repo_root() -> Path | None:
    """Walk up from this module to find the repository root containing config/."""
    for parent in Path(__file__).resolve().parents:
        if (parent / "config").is_dir():
            return parent
    return None


def resolve_rack_config_path(
    config: Path | None = None,
    preset: str | None = None,
) -> Path:
    """Resolve virtual_rack.yaml path from --config, --preset, env, or default search."""
    if config is not None and preset is not None:
        raise ValueError("Cannot specify both --config and --preset")

    if config is not None:
        resolved = config.expanduser().resolve()
        if not resolved.exists():
            raise FileNotFoundError(f"Config file not found: {config}")
        return resolved

    repo_root = _find_repo_root()

    if preset is not None:
        name = preset.removesuffix(".yaml")
        candidates = [
            Path.cwd() / "config" / "presets" / f"{name}.yaml",
            Path.cwd().parent / "config" / "presets" / f"{name}.yaml",
        ]
        if repo_root is not None:
            candidates.append(repo_root / "config" / "presets" / f"{name}.yaml")
        for candidate in candidates:
            if candidate.exists():
                return candidate.resolve()
        searched = ", ".join(str(c) for c in candidates)
        raise FileNotFoundError(f"Preset '{preset}' not found (searched: {searched})")

    env_cfg = os.environ.get("VIRTUAL_LOOM_CONFIG", "").strip()
    if env_cfg:
        resolved_env = Path(env_cfg).expanduser().resolve()
        if not resolved_env.exists():
            raise FileNotFoundError(
                f"VIRTUAL_LOOM_CONFIG file not found: {env_cfg}"
            )
        return resolved_env

    default_candidates = [
        Path.cwd() / "config" / "virtual_rack.yaml",
        Path.cwd().parent / "config" / "virtual_rack.yaml",
    ]
    if repo_root is not None:
        default_candidates.append(repo_root / "config" / "virtual_rack.yaml")
    for candidate in default_candidates:
        if candidate.exists():
            return candidate.resolve()

    searched = ", ".join(str(c) for c in default_candidates)
    raise FileNotFoundError(f"Default config virtual_rack.yaml not found (searched: {searched})")


def resolve_frontend_dist_dir() -> Path | None:
    """Locate compiled frontend/dist directory if present."""
    candidates = [
        Path.cwd() / "frontend" / "dist",
        Path.cwd().parent / "frontend" / "dist",
    ]
    repo_root = _find_repo_root()
    if repo_root is not None:
        candidates.append(repo_root / "frontend" / "dist")
    for candidate in candidates:
        if (candidate / "index.html").is_file():
            return candidate.resolve()
    return None


def resolve_cog_twin_dir(
    override: Path | None = None, configured: Path | None = None
) -> Path | None:
    """Select one read-only export, in CLI, environment, YAML, sibling order."""
    env = os.environ.get("LOOM_COG_TWIN_DIR", "").strip()
    directory = override or (Path(env) if env else configured)
    if directory is None:
        root = _find_repo_root() or Path.cwd()
        directory = root.parent / "loom-cog" / "dist" / "twin"
    try:
        directory = directory.expanduser().resolve()
        manifest = directory / "manifest.json"
        if manifest.is_file() and manifest.resolve().parent == directory:
            return directory
    except (OSError, RuntimeError, ValueError):
        pass  # An absent or inaccessible optional export must not prevent startup.
    return None


def _resolve_machine_path(rack_yaml_path: Path, machine_config_ref: str) -> Path:
    ref = Path(machine_config_ref)
    if ref.is_absolute():
        return ref
    candidates: list[Path] = [parent / ref for parent in rack_yaml_path.parents[:4]]
    candidates.append(Path.cwd() / ref)
    repo_root = _find_repo_root()
    if repo_root is not None:
        candidates.append(repo_root / ref)
    for candidate in candidates:
        if candidate.exists():
            return candidate.resolve()
    return candidates[0]


def load_machine_config(path: Path) -> MachineConfig:
    """Load and validate machine.yaml."""
    data = _read_yaml(path)
    return MachineConfig.model_validate(data)


def load_virtual_rack_config(path: Path) -> tuple[VirtualRackConfig, MachineConfig]:
    """Load and validate virtual_rack.yaml along with its referenced machine.yaml."""
    resolved_rack = path.resolve()
    rack_data = _read_yaml(resolved_rack)
    catalog = _resolve_machine_path(resolved_rack, "device_profiles.yaml")
    profiles = {
        key: DeviceProfile.model_validate(data)
        for key, data in _read_yaml(catalog).items()
    } if catalog.is_file() else {}
    rack_data["device_profiles"] = profiles
    for slot in rack_data.get("slots", []):
        if "profile_id" in slot:
            if "station_mm" not in slot:
                raise ValueError("A profiled phone requires station_mm")
            slot.update(mounted_profile(profiles, slot["profile_id"], slot["station_mm"]))
    rack_cfg = VirtualRackConfig.model_validate(rack_data)
    if rack_cfg.cog_twin_dir is not None:
        rack_cfg.cog_twin_dir = resolved_rack.parent / rack_cfg.cog_twin_dir
    machine_path = _resolve_machine_path(resolved_rack, rack_cfg.machine_config)
    machine_cfg = load_machine_config(machine_path)
    return rack_cfg, machine_cfg

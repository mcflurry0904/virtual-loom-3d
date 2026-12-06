"""YAML configuration loading and validation."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from virtual_loom.schemas import MachineConfig, VirtualRackConfig


def _read_yaml(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise FileNotFoundError(f"Config file not found: {path}")
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TypeError(f"Config root must be a mapping in {path}")
    return raw


def _resolve_machine_path(rack_yaml_path: Path, machine_config_ref: str) -> Path:
    ref = Path(machine_config_ref)
    if ref.is_absolute():
        return ref
    candidates = [
        rack_yaml_path.parent / ref,
        rack_yaml_path.parent.parent / ref,
        Path.cwd() / ref,
    ]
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
    rack_cfg = VirtualRackConfig.model_validate(rack_data)
    machine_path = _resolve_machine_path(resolved_rack, rack_cfg.machine_config)
    machine_cfg = load_machine_config(machine_path)
    return rack_cfg, machine_cfg

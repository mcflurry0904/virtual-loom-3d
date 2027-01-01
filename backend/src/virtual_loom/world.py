"""Global physical ground truth, power/thermal state machine, and fault switches."""

from __future__ import annotations

from collections import deque
from typing import Any

import yaml

from virtual_loom.geometry import (
    build_calibration_points,
    calibration_to_body,
    mounted_profile,
    station_to_pose,
)
from virtual_loom.schemas import (
    CameraConfig,
    DeviceProfile,
    FaultConfig,
    GantryState,
    GCodeLogEntry,
    MachineConfig,
    PowerSlotState,
    PowerSummary,
    SlotConfig,
    SlotCreateRequest,
    SlotPatchRequest,
    SlotPose,
    SlotState,
    SlotUpsertRequest,
    VirtualRackConfig,
)


def _slot_from_config(cfg: SlotConfig, slot_index: int) -> SlotState:
    return SlotState(
        **cfg.model_dump(exclude={"initial_battery_pct", "charging", "adapter_target"}),
        slot_index=slot_index,
        adapter_connected=cfg.adapter_type == "web_mock",
        adapter_target=cfg.adapter_target or f"internal://mock-phone/{cfg.slot_id}",
        calibration_points=build_calibration_points(
            cfg.pose, cfg.physical_size_mm, cfg.screen_resolution, cfg.bezel_mm
        ),
    )


class WorldState:
    """Single-event-loop mutable state for the virtual rack."""

    def __init__(
        self,
        rack_config: VirtualRackConfig,
        machine_config: MachineConfig,
    ) -> None:
        self.rack_config = rack_config
        self.machine_config = machine_config
        home = machine_config.machine.home_position_mm
        self.gantry = GantryState(
            x_mm=home[0],
            y_mm=home[1],
            z_down=False,
            feedrate=0.0,
            status="Idle",
        )
        self.grbl_connected: bool = False
        self.slots: dict[str, SlotState] = {}
        self.stations = {
            cfg.slot_id: cfg.station_mm for cfg in rack_config.slots if cfg.station_mm is not None
        }
        self.power_slots: dict[str, PowerSlotState] = {}
        self.fan_rpm: int = rack_config.simulation.default_fan_rpm
        self.ambient_temp_c: float = rack_config.simulation.ambient_temp_c
        self.cameras: dict[str, CameraConfig] = {
            cam_id: cam.model_copy(deep=True)
            for cam_id, cam in rack_config.cameras.items()
        }
        self.faults = FaultConfig()
        self.gcode_logs: deque[GCodeLogEntry] = deque(maxlen=300)
        self.active_slot: str | None = None
        self.touch_uv: tuple[int, int] | None = None

        for index, slot_cfg in enumerate(rack_config.slots):
            self.slots[slot_cfg.slot_id] = _slot_from_config(slot_cfg, index)
            self.power_slots[slot_cfg.slot_id] = PowerSlotState(
                slot_id=slot_cfg.slot_id,
                charging=slot_cfg.charging,
                battery_pct=slot_cfg.initial_battery_pct,
                temp_c=self.ambient_temp_c + (4.0 if slot_cfg.charging else 2.0),
            )

    def list_slots(self) -> list[SlotState]:
        return list(self.slots.values())

    def get_slot(self, slot_id: str) -> SlotState | None:
        return self.slots.get(slot_id)

    def create_slot(self, req: SlotCreateRequest) -> SlotState:
        if req.slot_id in self.slots:
            raise ValueError(f"Slot '{req.slot_id}' already exists")
        return self.upsert_slot(req.slot_id, req)

    def _slot_index(self, slot_id: str) -> int:
        # Keep configured channels reserved even while a station is empty.
        if slot_id in self.slots:
            return self.slots[slot_id].slot_index
        for index, cfg in enumerate(self.rack_config.slots):
            if cfg.slot_id == slot_id:
                return index
        used = {slot.slot_index for slot in self.slots.values()}
        for index in range(len(self.rack_config.slots), 256):
            if index not in used:
                return index
        raise ValueError("No free screen channels in the 8-bit slot index space")

    @staticmethod
    def _matches_profile(
        profile: DeviceProfile,
        station: tuple[float, float] | None,
        size: tuple[float, float, float],
        resolution: tuple[int, int],
        pose: SlotPose,
    ) -> bool:
        if tuple(resolution) != profile.screen_resolution:
            return False
        if any(abs(a - b) > 1e-3 for a, b in zip(size, profile.body_size_mm, strict=True)):
            return False
        if station is not None:
            nominal = station_to_pose(station, profile.body_size_mm)
            if (
                abs(pose.center_mm[0] - nominal.center_mm[0]) > 1e-3
                or abs(pose.center_mm[1] - nominal.center_mm[1]) > 1e-3
                or abs(pose.yaw_deg - nominal.yaw_deg) > 1e-3
            ):
                return False
        return True

    def upsert_slot(self, slot_id: str, req: SlotUpsertRequest) -> SlotState:
        # Adapter-only PUTs must not reset the current device profile or calibration.
        if slot_id in self.slots and req.model_fields_set <= {
            "adapter_type", "adapter_target", "adb_serial", "mock_mode"
        }:
            patch = SlotPatchRequest.model_validate(req.model_dump(exclude_unset=True))
            return self.patch_slot(slot_id, patch)
        existing = self.slots.get(slot_id)
        station = self.stations.get(slot_id, req.station_mm)
        data = req.model_dump(exclude_none=True)
        data["slot_id"] = slot_id
        data["station_mm"] = station
        if existing is not None:
            # Preserve simulator-only adapter fields when a gateway calibration PUT omits them,
            # without carrying target/serial across an adapter_type switch.
            adapter_type = (
                req.adapter_type if "adapter_type" in req.model_fields_set else existing.adapter_type
            )
            data["adapter_type"] = adapter_type
            switching = adapter_type != existing.adapter_type
            if not switching:
                if "adapter_target" not in req.model_fields_set and existing.adapter_target:
                    data["adapter_target"] = existing.adapter_target
                if "adb_serial" not in req.model_fields_set and existing.adb_serial is not None:
                    data["adb_serial"] = existing.adb_serial
            mock_mode = (
                existing.mock_mode if "mock_mode" not in req.model_fields_set else req.mock_mode
            )
            if req.profile_id is None:
                if "model_name" not in req.model_fields_set:
                    data["model_name"] = existing.model_name
                if "screen_resolution" not in req.model_fields_set:
                    data["screen_resolution"] = existing.screen_resolution
                if "safe_margin_mm" not in req.model_fields_set:
                    data["safe_margin_mm"] = existing.safe_margin_mm
                if "physical_size_mm" not in req.model_fields_set:
                    data["physical_size_mm"] = existing.physical_size_mm
                data["bezel_mm"] = existing.bezel_mm
                data["corner_radius_mm"] = existing.corner_radius_mm
                data["cutout"] = existing.cutout
                data["finish"] = existing.finish
        else:
            mock_mode = req.mock_mode
        if req.profile_id is not None:
            if station is None:
                raise ValueError("A profiled phone requires station_mm")
            data.update(mounted_profile(self.rack_config.device_profiles, req.profile_id, station))
        elif req.pose is None and req.calibration_points is not None:
            bezel = existing.bezel_mm if existing is not None else (0.0, 0.0, 0.0, 0.0)
            thickness = (
                req.physical_size_mm[2]
                if existing is None or "physical_size_mm" in req.model_fields_set
                else existing.physical_size_mm[2]
            )
            data["pose"], data["physical_size_mm"] = calibration_to_body(
                req.calibration_points, thickness, bezel
            )
        elif req.pose is None and station is not None:
            data["pose"] = station_to_pose(station, data["physical_size_mm"])
        elif req.pose is None:
            raise ValueError("Either pose or calibration_points must be provided")
        if existing is not None and req.profile_id is None and existing.profile_id is not None:
            profile = self.rack_config.device_profiles.get(existing.profile_id)
            if profile is not None and self._matches_profile(
                profile,
                station,
                tuple(data["physical_size_mm"]),
                tuple(data["screen_resolution"]),
                SlotPose.model_validate(data["pose"]),
            ):
                data["profile_id"] = existing.profile_id
        slot = _slot_from_config(SlotConfig.model_validate(data), self._slot_index(slot_id))
        slot.mock_mode = mock_mode
        slot.pose_drifted = bool(req.pose_drifted)
        if (
            existing is not None
            and slot.adapter_type == existing.adapter_type
            and slot.adapter_target == existing.adapter_target
            and slot.adb_serial == existing.adb_serial
        ):
            slot.adapter_connected = existing.adapter_connected
            slot.adapter_error = existing.adapter_error
        if req.calibration_points is not None and not req.profile_id:
            slot.calibration_points = req.calibration_points
        self.slots[slot_id] = slot
        if station is not None:
            self.stations[slot_id] = station
        self.power_slots.setdefault(
            slot_id,
            PowerSlotState(slot_id=slot_id, temp_c=self.ambient_temp_c + 2.0),
        )
        return slot

    def patch_slot(self, slot_id: str, req: SlotPatchRequest) -> SlotState:
        slot = self.slots[slot_id]
        data = req.model_dump(exclude_none=True)
        adapter_type = req.adapter_type or slot.adapter_type
        switching = adapter_type != slot.adapter_type
        if switching or "adapter_target" in req.model_fields_set:
            default_target = f"internal://mock-phone/{slot_id}" if adapter_type == "web_mock" else ""
            data["adapter_target"] = req.adapter_target or default_target
        if switching or "adb_serial" in req.model_fields_set:
            data["adb_serial"] = req.adb_serial
        if req.profile_id is not None:
            if slot.station_mm is None:
                raise ValueError("A profiled phone requires station_mm")
            if any((req.pose, req.physical_size_mm, req.screen_resolution, req.calibration_points)):
                raise ValueError("A profile change determines its own dimensions and calibration")
            data.update(mounted_profile(
                self.rack_config.device_profiles, req.profile_id, slot.station_mm
            ))
            data["pose_drifted"] = False
        elif req.calibration_points is not None and req.pose is None:
            size = req.physical_size_mm or slot.physical_size_mm
            data["pose"], data["physical_size_mm"] = calibration_to_body(
                req.calibration_points, size[2], slot.bezel_mm
            )
        elif req.physical_size_mm and slot.station_mm and not req.pose:
            data["pose"] = station_to_pose(slot.station_mm, req.physical_size_mm)

        if "pose" in data or req.calibration_points is not None:
            data.setdefault("pose_drifted", False)
        updated = SlotState.model_validate({**slot.model_dump(), **data})
        if (
            switching
            or updated.adapter_target != slot.adapter_target
            or updated.adb_serial != slot.adb_serial
        ):
            updated.adapter_connected = updated.adapter_type == "web_mock"
            updated.adapter_error = None
        if any(key in data for key in ("pose", "physical_size_mm", "screen_resolution")):
            cal = build_calibration_points(
                updated.pose, updated.physical_size_mm, updated.screen_resolution, updated.bezel_mm
            )
            updated.calibration_points = req.calibration_points or cal
        self.slots[slot_id] = updated
        return updated

    def delete_slot(self, slot_id: str) -> bool:
        removed = self.slots.pop(slot_id, None)
        self.power_slots.pop(slot_id, None)
        return removed is not None

    def export_phones_yaml(self) -> str:
        phones_dict: dict[str, Any] = {}
        for slot in self.slots.values():
            cal = slot.calibration_points
            phones_dict[slot.slot_id] = {
                "screen_resolution": list(slot.screen_resolution),
                "calibration_points": {
                    "pixel": cal.pixel,
                    "physical_mm": cal.physical_mm,
                },
                "safe_margin_mm": slot.safe_margin_mm,
            }
        return yaml.safe_dump({"phones": phones_dict}, sort_keys=False, allow_unicode=True)

    def get_power_summary(self) -> PowerSummary:
        return PowerSummary(
            fan_rpm=self.fan_rpm,
            ambient_temp_c=self.ambient_temp_c,
            slots={k: v.model_copy() for k, v in self.power_slots.items()},
        )

    def set_slot_charging(self, slot_id: str, charging: bool) -> PowerSlotState | None:
        state = self.power_slots.get(slot_id)
        if state is None:
            return None
        updated = state.model_copy(update={"charging": charging})
        self.power_slots[slot_id] = updated
        return updated

    def step_power_thermal(self, dt_sec: float = 1.0) -> None:
        # V1 cools passively at zero RPM. Older racks can still specify a fan.
        cooling = max(0.01, 0.05 * self.fan_rpm / 1800.0) * dt_sec
        for slot_id, pstate in list(self.power_slots.items()):
            battery = pstate.battery_pct
            temp = pstate.temp_c
            if pstate.charging:
                battery = min(100.0, battery + 0.05 * dt_sec)
                temp += 0.03 * dt_sec
            else:
                battery = max(0.0, battery - 0.015 * dt_sec)
            if self.active_slot == slot_id:
                temp += 0.04 * dt_sec
            # Relax toward ambient
            target_temp = self.ambient_temp_c + (5.0 if pstate.charging else 1.5)
            temp += (target_temp - temp) * cooling
            self.power_slots[slot_id] = pstate.model_copy(
                update={
                    "battery_pct": round(battery, 2),
                    "temp_c": round(temp, 2),
                }
            )

    def build_world_init_payload(self) -> dict[str, Any]:
        wa = self.machine_config.machine.work_area_mm
        return {
            "type": "world_init",
            "machine": {
                "work_area_mm": {
                    "x_min": wa.x_min,
                    "x_max": wa.x_max,
                    "y_min": wa.y_min,
                    "y_max": wa.y_max,
                }
            },
            "gantry": self.gantry.model_dump(),
            "grbl_connected": self.grbl_connected,
            "slots": [s.model_dump() for s in self.slots.values()],
            "cameras": {cid: cam.model_dump() for cid, cam in self.cameras.items()},
        }

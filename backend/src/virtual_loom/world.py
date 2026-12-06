"""Global physical ground truth, power/thermal state machine, and fault switches."""

from __future__ import annotations

from collections import deque
from typing import Any

import yaml

from virtual_loom.geometry import build_calibration_points, corners_to_pose
from virtual_loom.schemas import (
    CameraConfig,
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


def _slot_from_config(cfg: SlotConfig) -> SlotState:
    cal = build_calibration_points(cfg.pose, cfg.physical_size_mm, cfg.screen_resolution)
    target = cfg.adapter_target or f"internal://mock-phone/{cfg.slot_id}"
    return SlotState(
        slot_id=cfg.slot_id,
        model_name=cfg.model_name,
        adapter_type=cfg.adapter_type,
        adapter_target=target,
        physical_size_mm=cfg.physical_size_mm,
        screen_resolution=cfg.screen_resolution,
        pose=cfg.pose,
        safe_margin_mm=cfg.safe_margin_mm,
        calibration_points=cal,
        pose_drifted=False,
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

        for slot_cfg in rack_config.slots:
            self.slots[slot_cfg.slot_id] = _slot_from_config(slot_cfg)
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
        pose, size = self._resolve_pose_and_size(
            req.pose, req.physical_size_mm, req.calibration_points
        )
        cal = req.calibration_points or build_calibration_points(
            pose, size, req.screen_resolution
        )
        slot = SlotState(
            slot_id=req.slot_id,
            model_name=req.model_name,
            adapter_type=req.adapter_type,
            adapter_target=req.adapter_target or f"internal://mock-phone/{req.slot_id}",
            physical_size_mm=size,
            screen_resolution=req.screen_resolution,
            pose=pose,
            safe_margin_mm=req.safe_margin_mm,
            calibration_points=cal,
            pose_drifted=False,
            mock_mode=req.mock_mode,
        )
        self.slots[req.slot_id] = slot
        self.power_slots.setdefault(
            req.slot_id,
            PowerSlotState(slot_id=req.slot_id, temp_c=self.ambient_temp_c + 2.0),
        )
        return slot

    def upsert_slot(self, slot_id: str, req: SlotUpsertRequest) -> SlotState:
        pose, size = self._resolve_pose_and_size(
            req.pose, req.physical_size_mm, req.calibration_points
        )
        cal = req.calibration_points or build_calibration_points(
            pose, size, req.screen_resolution
        )
        slot = SlotState(
            slot_id=slot_id,
            model_name=req.model_name,
            adapter_type=req.adapter_type,
            adapter_target=req.adapter_target or f"internal://mock-phone/{slot_id}",
            physical_size_mm=size,
            screen_resolution=req.screen_resolution,
            pose=pose,
            safe_margin_mm=req.safe_margin_mm,
            calibration_points=cal,
            pose_drifted=req.pose_drifted if req.pose_drifted is not None else False,
            mock_mode=req.mock_mode,
        )
        self.slots[slot_id] = slot
        self.power_slots.setdefault(
            slot_id,
            PowerSlotState(slot_id=slot_id, temp_c=self.ambient_temp_c + 2.0),
        )
        return slot

    def patch_slot(self, slot_id: str, req: SlotPatchRequest) -> SlotState:
        slot = self.slots.get(slot_id)
        if slot is None:
            raise KeyError(slot_id)

        size = req.physical_size_mm if req.physical_size_mm is not None else slot.physical_size_mm
        res = req.screen_resolution if req.screen_resolution is not None else slot.screen_resolution
        pose = req.pose if req.pose is not None else slot.pose
        cal = slot.calibration_points

        if req.calibration_points is not None:
            cal = req.calibration_points
            if req.pose is None:
                center, yaw_deg, w_mm, h_mm = corners_to_pose(cal.physical_mm)
                pose = SlotPose(center_mm=center, yaw_deg=yaw_deg)
                size = (w_mm, h_mm, size[2])
        elif req.pose is not None or req.physical_size_mm is not None or req.screen_resolution is not None:
            cal = build_calibration_points(pose, size, res)

        updated = slot.model_copy(
            update={
                "model_name": req.model_name if req.model_name is not None else slot.model_name,
                "adapter_type": req.adapter_type if req.adapter_type is not None else slot.adapter_type,
                "adapter_target": req.adapter_target if req.adapter_target is not None else slot.adapter_target,
                "physical_size_mm": size,
                "screen_resolution": res,
                "pose": pose,
                "safe_margin_mm": req.safe_margin_mm if req.safe_margin_mm is not None else slot.safe_margin_mm,
                "calibration_points": cal,
                "pose_drifted": req.pose_drifted if req.pose_drifted is not None else False,
                "mock_mode": req.mock_mode if req.mock_mode is not None else slot.mock_mode,
            }
        )
        self.slots[slot_id] = updated
        return updated

    def delete_slot(self, slot_id: str) -> bool:
        removed = self.slots.pop(slot_id, None)
        self.power_slots.pop(slot_id, None)
        return removed is not None

    def drag_slot_pose(
        self,
        slot_id: str,
        center_mm: tuple[float, float],
        yaw_deg: float,
    ) -> SlotState | None:
        slot = self.slots.get(slot_id)
        if slot is None:
            return None
        updated = slot.model_copy(
            update={
                "pose": SlotPose(center_mm=center_mm, yaw_deg=yaw_deg),
                "pose_drifted": True,
            }
        )
        self.slots[slot_id] = updated
        return updated

    def export_phones_yaml(self) -> str:
        phones_list: list[dict[str, Any]] = []
        for slot in self.slots.values():
            cal = build_calibration_points(
                slot.pose, slot.physical_size_mm, slot.screen_resolution
            )
            phones_list.append(
                {
                    "slot_id": slot.slot_id,
                    "model_name": slot.model_name,
                    "physical_size_mm": list(slot.physical_size_mm),
                    "screen_resolution": list(slot.screen_resolution),
                    "pose": {
                        "center_mm": list(slot.pose.center_mm),
                        "yaw_deg": slot.pose.yaw_deg,
                    },
                    "safe_margin_mm": slot.safe_margin_mm,
                    "calibration_points": {
                        "pixel": cal.pixel,
                        "physical_mm": cal.physical_mm,
                    },
                }
            )
        return yaml.safe_dump({"phones": phones_list}, sort_keys=False, allow_unicode=True)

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
        cooling = max(0.2, self.fan_rpm / 1800.0) * 0.05 * dt_sec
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
            "power": self.get_power_summary().model_dump(),
            "faults": self.faults.model_dump(),
        }

    @staticmethod
    def _resolve_pose_and_size(
        pose: SlotPose | None,
        size: tuple[float, float, float],
        cal: Any,
    ) -> tuple[SlotPose, tuple[float, float, float]]:
        if pose is not None:
            return pose, size
        if cal is not None:
            center, yaw_deg, w_mm, h_mm = corners_to_pose(cal.physical_mm)
            return SlotPose(center_mm=center, yaw_deg=yaw_deg), (w_mm, h_mm, size[2])
        raise ValueError("Either pose or calibration_points must be provided")

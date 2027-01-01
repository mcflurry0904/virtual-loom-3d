"""Pydantic v2 data models for configuration, world state, and REST/WS APIs."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


class WorkArea(BaseModel):
    """Physical work area bounds in millimeters."""

    x_min: float = 0.0
    x_max: float = 400.0
    y_min: float = 0.0
    y_max: float = 400.0


class FeedrateConfig(BaseModel):
    """Feedrate limits in mm/min."""

    rapid_travel: float = 18000.0
    swipe_min: float = 1200.0
    swipe_max: float = 15000.0


class MachineSpec(BaseModel):
    """Machine geometry and speed specification."""

    name: str = "loom-gantry-01"
    work_area_mm: WorkArea = Field(default_factory=WorkArea)
    home_position_mm: tuple[float, float] = (0.0, 0.0)
    feedrate_mm_per_min: FeedrateConfig = Field(default_factory=FeedrateConfig)


class ZActuatorConfig(BaseModel):
    """Z-axis actuator configuration."""

    mode: str = "solenoid_m3"
    down_command: str = "M3 S1000"
    up_command: str = "M5"
    engage_delay_ms: int = 25
    release_delay_ms: int = 25
    max_continuous_on_ms: int = 1500
    min_cooldown_ms: int = 80


class SerialConfig(BaseModel):
    """Serial/TCP connection parameters."""

    port: str = "socket://127.0.0.1:8761"
    baudrate: int = 115200
    timeout_sec: float = 2.0
    command_timeout_sec: float = 10.0


class MachineConfig(BaseModel):
    """Top-level machine.yaml schema."""

    machine: MachineSpec = Field(default_factory=MachineSpec)
    z_actuator: ZActuatorConfig = Field(default_factory=ZActuatorConfig)
    serial: SerialConfig = Field(default_factory=SerialConfig)


class ServerConfig(BaseModel):
    """HTTP/WS and GRBL TCP server ports."""

    host: str = "127.0.0.1"
    http_port: int = 8770
    grbl_tcp_port: int = 8761
    log_level: str = "INFO"


class SimulationConfig(BaseModel):
    """Simulation timing and thermal defaults."""

    tick_hz: int = 60
    time_scale: float = Field(default=1.0, gt=0.0)
    default_fan_rpm: int = 0
    ambient_temp_c: float = 26.0


class CameraConfig(BaseModel):
    """Virtual camera configuration."""

    role: str
    resolution: tuple[int, int] = (1280, 720)
    fps: int = Field(default=10, ge=1, le=60)
    fov_deg: float = Field(default=55.0, gt=5.0, lt=160.0)
    position_mm: tuple[float, float, float] | None = None
    look_at_mm: tuple[float, float, float] | None = None
    offset_from_head_mm: tuple[float, float, float] | None = None
    look_at_offset_mm: tuple[float, float, float] | None = None


class SlotPose(BaseModel):
    """2D physical pose on the workbed (origin top-left, +X right, +Y down, clockwise yaw)."""

    center_mm: tuple[float, float]
    yaw_deg: float = 0.0


class CalibrationPoints(BaseModel):
    """4-point correspondence between pixel coordinates and physical mm coordinates."""

    pixel: list[list[int]]
    physical_mm: list[list[float]]


Bezel = tuple[float, float, float, float]
Cutout = Literal["pill", "waterdrop", "punch_hole", "none"]
AdapterType = Literal["web_mock", "android_emulator", "magic_cloth"]


def normalize_http_target(target: str) -> str:
    """Validate an HTTP(S) base URL for Magic Cloth virtual screens."""
    raw = (target or "http://127.0.0.1:8795").rstrip("/")
    match = re.fullmatch(r"(https?://)([A-Za-z0-9._-]+|\[[0-9a-fA-F:]+\])(?::([0-9]{1,5}))?", raw)
    if not match:
        raise ValueError("Magic Cloth adapter_target must be http(s)://host[:port]")
    port = match[3]
    if port is not None and not 1 <= int(port) <= 65535:
        raise ValueError("Magic Cloth adapter_target port out of range")
    return raw


def normalize_grpc_target(target: str) -> str:
    """Keep credentials, paths and query strings out of public slot addresses."""
    if not target:
        return "grpc://127.0.0.1:8554"
    match = re.fullmatch(r"(?:grpc://)?([A-Za-z0-9._-]+|\[[0-9a-fA-F:]+\]):([0-9]{1,5})", target)
    if not match or not 1 <= int(match[2]) <= 65535:
        raise ValueError("Android adapter_target must be grpc://host:port or host:port")
    return f"grpc://{match[1]}:{int(match[2])}"


class DeviceProfile(BaseModel):
    model_name: str
    body_size_mm: tuple[float, float, float]
    bezel_mm: Bezel
    corner_radius_mm: float
    screen_resolution: tuple[int, int]
    cutout: Cutout
    finish: str


class MountedDevice(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    adapter_type: AdapterType = "web_mock"
    adapter_target: str = ""
    adb_serial: str | None = None
    screen_resolution: tuple[int, int] = (1080, 2400)
    station_mm: tuple[float, float] | None = None
    profile_id: str | None = None
    bezel_mm: Bezel = (0, 0, 0, 0)
    corner_radius_mm: float = 9.0
    cutout: Cutout = "none"
    finish: str = "#64748B"

    @model_validator(mode="after")
    def validate_adapter(self) -> Self:
        if self.adapter_type == "android_emulator":
            self.adapter_target = normalize_grpc_target(self.adapter_target)
            if min(self.screen_resolution) <= 0:
                raise ValueError("Android screen_resolution must have positive dimensions")
        elif self.adapter_type == "magic_cloth":
            self.adapter_target = normalize_http_target(self.adapter_target)
            if min(self.screen_resolution) <= 0:
                raise ValueError("Magic Cloth screen_resolution must have positive dimensions")
        return self


class SlotConfig(MountedDevice):
    """Initial slot entry in virtual_rack.yaml."""

    slot_id: str
    model_name: str = "Generic-6.7-inch"
    physical_size_mm: tuple[float, float, float] = (72.0, 160.0, 8.2)
    pose: SlotPose
    safe_margin_mm: float = 2.0
    initial_battery_pct: float = 80.0
    charging: bool = False


class VirtualRackConfig(BaseModel):
    """Top-level virtual_rack.yaml schema."""

    server: ServerConfig = Field(default_factory=ServerConfig)
    machine_config: str = "config/machine.yaml"
    cog_twin_dir: Path | None = None
    simulation: SimulationConfig = Field(default_factory=SimulationConfig)
    cameras: dict[str, CameraConfig] = Field(default_factory=dict)
    device_profiles: dict[str, DeviceProfile] = Field(default_factory=dict)
    slots: list[SlotConfig] = Field(default_factory=list, max_length=256)


class SlotState(MountedDevice):
    """Runtime slot state exposed over REST and /ws/stage."""

    slot_id: str
    slot_index: int = Field(default=0, ge=0, le=255)
    adapter_connected: bool = False
    adapter_error: str | None = None
    model_name: str = "Generic-6.7-inch"
    physical_size_mm: tuple[float, float, float] = (72.0, 160.0, 8.2)
    pose: SlotPose
    safe_margin_mm: float = 2.0
    calibration_points: CalibrationPoints
    pose_drifted: bool = False
    mock_mode: Literal["target_grid", "feed_scroll"] = "target_grid"


class SlotUpsertRequest(BaseModel):
    """Payload for PUT /api/slots/{slot_id}."""

    profile_id: str | None = None
    station_mm: tuple[float, float] | None = None
    model_name: str = "Generic-6.7-inch"
    adapter_type: AdapterType = "web_mock"
    adapter_target: str | None = None
    adb_serial: str | None = None
    physical_size_mm: tuple[float, float, float] = (72.0, 160.0, 8.2)
    screen_resolution: tuple[int, int] = (1080, 2400)
    pose: SlotPose | None = None
    safe_margin_mm: float = 2.0
    calibration_points: CalibrationPoints | None = None
    mock_mode: Literal["target_grid", "feed_scroll"] = "target_grid"

    pose_drifted: bool | None = None


class SlotCreateRequest(SlotUpsertRequest):
    slot_id: str


class SlotPatchRequest(BaseModel):
    """Partial update payload for PATCH /api/slots/{slot_id}."""

    profile_id: str | None = None
    model_name: str | None = None
    adapter_type: AdapterType | None = None
    adapter_target: str | None = None
    adb_serial: str | None = None
    physical_size_mm: tuple[float, float, float] | None = None
    screen_resolution: tuple[int, int] | None = None
    pose: SlotPose | None = None
    safe_margin_mm: float | None = None
    calibration_points: CalibrationPoints | None = None
    pose_drifted: bool | None = None
    mock_mode: Literal["target_grid", "feed_scroll"] | None = None


class GantryState(BaseModel):
    """Current gantry position and motion state."""

    x_mm: float = 0.0
    y_mm: float = 0.0
    z_down: bool = False
    feedrate: float = 0.0
    status: Literal["Idle", "Run", "Hold", "Alarm"] = "Idle"


class PowerSlotState(BaseModel):
    """Power and thermal state for a single slot."""

    slot_id: str
    charging: bool = False
    battery_pct: float = 80.0
    temp_c: float = 28.0


class PowerSummary(BaseModel):
    """Response for GET /api/power."""

    fan_rpm: int
    ambient_temp_c: float
    slots: dict[str, PowerSlotState]


class PowerPatchRequest(BaseModel):
    """Request for PATCH /api/power/{slot_id}."""

    charging: bool


class CameraInfo(BaseModel):
    """Camera signaling descriptor for GET /api/cameras."""

    cam_id: str
    role: str
    resolution: tuple[int, int]
    snapshot_url: str
    mjpeg_url: str


class CameraListResponse(BaseModel):
    """Response for GET /api/cameras."""

    cameras: list[CameraInfo]


class CameraConfigPatch(BaseModel):
    """Dynamic camera configuration update."""

    resolution: tuple[int, int] | None = None
    fps: int | None = Field(default=None, ge=1, le=60)
    fov_deg: float | None = Field(default=None, gt=5.0, lt=160.0)


class FaultConfig(BaseModel):
    """Fault injection configuration."""

    grbl_timeout_next: bool = False
    grbl_alarm_after_lines: int | None = Field(default=None, ge=1)
    touch_drop_rate: float = Field(default=0.0, ge=0.0, le=1.0)


class GCodeLogEntry(BaseModel):
    """Single executed G-code log record."""

    ts_ms: int
    line: str
    response: str
    duration_ms: float

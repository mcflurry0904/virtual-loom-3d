export interface WorkArea {
  x_min: number;
  x_max: number;
  y_min: number;
  y_max: number;
}

export interface GantryState {
  x_mm: number;
  y_mm: number;
  z_down: boolean;
  feedrate: number;
  status: "Idle" | "Run" | "Hold" | "Alarm";
}

export interface SlotPose {
  center_mm: [number, number];
  yaw_deg: number;
}

export type MockMode = "target_grid" | "feed_scroll";

export interface SlotState {
  station_mm: [number, number] | null;
  profile_id: string | null;
  bezel_mm: [number, number, number, number];
  corner_radius_mm: number;
  cutout: "pill" | "waterdrop" | "punch_hole" | "none";
  finish: string;
  slot_id: string;
  slot_index: number;
  adapter_type: string;
  adapter_target: string;
  adb_serial: string | null;
  adapter_connected: boolean;
  physical_size_mm: [number, number, number];
  screen_resolution: [number, number];
  pose: SlotPose;
  mock_mode: MockMode;
}

export interface CameraConfig {
  role: string;
  resolution: [number, number];
  fps: number;
  fov_deg: number;
  position_mm?: [number, number, number] | null;
  look_at_mm?: [number, number, number] | null;
  offset_from_head_mm?: [number, number, number] | null;
  look_at_offset_mm?: [number, number, number] | null;
}

export interface WorldInitMessage {
  type: "world_init";
  machine: { work_area_mm: WorkArea };
  gantry: GantryState;
  grbl_connected: boolean;
  slots: SlotState[];
  cameras: Record<string, CameraConfig>;
  capture_active?: boolean;
}

export interface StateTickMessage {
  type: "state_tick";
  ts_ms: number;
  grbl_connected: boolean;
  gantry: GantryState;
  active_slot: string | null;
  touch_uv: [number, number] | null;
}

export interface MockPhoneTouchMessage {
  type: "mock_phone_touch";
  slot_id: string;
  action: "down" | "move" | "up";
  u: number;
  v: number;
  pointer_id: number;
}

export type StageServerMessage =
  | WorldInitMessage
  | StateTickMessage
  | MockPhoneTouchMessage
  | { type: "slots_updated"; slots: SlotState[] }
  | { type: "camera_config_updated"; cam_id: string; config: CameraConfig }
  | { type: "capture_role"; active: boolean };

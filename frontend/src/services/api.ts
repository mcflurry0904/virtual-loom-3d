import type {
  CameraConfig,
  FaultConfig,
  PowerSlotState,
  PowerSummary,
  SlotPose,
  SlotState,
} from "../types/protocol";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status} ${res.statusText}: ${text}`);
  }
  return (await res.json()) as T;
}

export const api = {
  listSlots: (): Promise<SlotState[]> => requestJson("/api/slots"),

  createSlot: (payload: {
    slot_id: string;
    model_name?: string;
    physical_size_mm?: [number, number, number];
    screen_resolution?: [number, number];
    pose: SlotPose;
  }): Promise<SlotState> =>
    requestJson("/api/slots", { method: "POST", body: JSON.stringify(payload) }),

  patchSlot: (
    slotId: string,
    payload: Partial<{
      model_name: string;
      physical_size_mm: [number, number, number];
      screen_resolution: [number, number];
      pose: SlotPose;
      pose_drifted: boolean;
      mock_mode: "target_grid" | "feed_scroll";
    }>
  ): Promise<SlotState> =>
    requestJson(`/api/slots/${encodeURIComponent(slotId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  deleteSlot: (slotId: string): Promise<{ status: string; slot_id: string }> =>
    requestJson(`/api/slots/${encodeURIComponent(slotId)}`, { method: "DELETE" }),

  exportPhonesYaml: async (): Promise<string> => {
    const res = await fetch("/api/slots/export-phones-yaml");
    if (!res.ok) throw new Error(`Export failed: ${res.status}`);
    return res.text();
  },

  getPower: (): Promise<PowerSummary> => requestJson("/api/power"),

  setSlotCharging: (slotId: string, charging: boolean): Promise<PowerSlotState> =>
    requestJson(`/api/power/${encodeURIComponent(slotId)}`, {
      method: "PATCH",
      body: JSON.stringify({ charging }),
    }),

  getFaults: (): Promise<FaultConfig> => requestJson("/api/faults"),

  setFaults: (payload: FaultConfig): Promise<FaultConfig> =>
    requestJson("/api/faults", { method: "POST", body: JSON.stringify(payload) }),

  patchCameraConfig: (
    camId: string,
    payload: Partial<Pick<CameraConfig, "resolution" | "fps" | "fov_deg" | "glare_enabled" | "noise_level">>
  ): Promise<{ cam_id: string; config: CameraConfig }> =>
    requestJson(`/api/cameras/${encodeURIComponent(camId)}/config`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
};

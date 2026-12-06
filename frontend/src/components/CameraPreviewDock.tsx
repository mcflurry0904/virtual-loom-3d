import { api } from "../services/api";
import type { CameraConfig } from "../types/protocol";

interface CameraPreviewDockProps {
  open: boolean;
  previews: { sentry?: string; hand?: string };
  cameras: Record<string, CameraConfig>;
}

export function CameraPreviewDock({ open, previews, cameras }: CameraPreviewDockProps) {
  if (!open) return null;

  const sentryCfg = cameras.sentry;
  const handCfg = cameras.hand;

  const toggleGlare = (camId: "sentry" | "hand", checked: boolean) => {
    void api.patchCameraConfig(camId, { glare_enabled: checked });
  };

  const changeNoise = (camId: "sentry" | "hand", noise: number) => {
    void api.patchCameraConfig(camId, { noise_level: noise });
  };

  return (
    <div
      style={{
        position: "absolute",
        top: 12,
        right: 12,
        width: 260,
        background: "var(--bg-page)",
        border: "1px solid var(--border-default)",
        borderRadius: 6,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {(["sentry", "hand"] as const).map((camId) => {
        const cfg = camId === "sentry" ? sentryCfg : handCfg;
        const src = previews[camId];
        return (
          <div key={camId} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 600 }}>
              <span>{camId === "sentry" ? "sentry (高空哨兵)" : "hand (眼在手上)"}</span>
              <span className="mono-num" style={{ color: "var(--text-secondary)", fontWeight: 400 }}>
                {cfg ? `${cfg.resolution[0]}x${cfg.resolution[1]}` : "—"}
              </span>
            </div>
            <div
              style={{
                width: "100%",
                height: 135,
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-default)",
                borderRadius: 4,
                overflow: "hidden",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {src ? (
                <img src={src} alt={camId} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
              ) : (
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>等待渲染帧...</span>
              )}
            </div>
            {cfg && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={cfg.glare_enabled}
                    onChange={(e) => toggleGlare(camId, e.target.checked)}
                  />
                  反光
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  噪点
                  <input
                    type="range"
                    min={0}
                    max={0.5}
                    step={0.05}
                    value={cfg.noise_level}
                    onChange={(e) => changeNoise(camId, Number(e.target.value))}
                    style={{ width: 80 }}
                  />
                </label>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

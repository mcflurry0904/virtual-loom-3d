import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { api } from "../services/api";
import type { CameraConfig } from "../types/protocol";

export interface CameraPreviewDockHandle {
  updatePreview(camId: "sentry" | "hand", url: string): void;
}

interface CameraPreviewDockProps {
  open: boolean;
  cameras: Record<string, CameraConfig>;
}

export const CameraPreviewDock = forwardRef<CameraPreviewDockHandle, CameraPreviewDockProps>(
  function CameraPreviewDock({ open, cameras }, ref) {
    const [error, setError] = useState("");
    const imgRefs = useRef<Record<"sentry" | "hand", HTMLImageElement | null>>({
      sentry: null,
      hand: null,
    });
    const placeholderRefs = useRef<Record<"sentry" | "hand", HTMLSpanElement | null>>({
      sentry: null,
      hand: null,
    });
    const urlsRef = useRef<Record<"sentry" | "hand", string | undefined>>({
      sentry: undefined,
      hand: undefined,
    });

    const revokeAll = () => {
      for (const camId of ["sentry", "hand"] as const) {
        const old = urlsRef.current[camId];
        if (old) {
          URL.revokeObjectURL(old);
          urlsRef.current[camId] = undefined;
        }
      }
    };

    useImperativeHandle(
      ref,
      () => ({
        updatePreview(camId: "sentry" | "hand", url: string) {
          const prev = urlsRef.current[camId];
          if (prev) {
            URL.revokeObjectURL(prev);
          }

          const img = imgRefs.current[camId];
          if (!img) {
            URL.revokeObjectURL(url);
            urlsRef.current[camId] = undefined;
            return;
          }

          urlsRef.current[camId] = url;
          img.src = url;
          img.style.display = "block";
          const placeholder = placeholderRefs.current[camId];
          if (placeholder) {
            placeholder.style.display = "none";
          }
        },
      }),
      []
    );

    useEffect(() => {
      if (!open) {
        revokeAll();
      }
    }, [open]);

    useEffect(() => {
      return () => {
        revokeAll();
      };
    }, []);

    if (!open) return null;

    const sentryCfg = cameras.sentry;
    const handCfg = cameras.hand;

    const updateCamera = async (
      camId: "sentry" | "hand",
      changes: Partial<Pick<CameraConfig, "glare_enabled" | "noise_level">>
    ) => {
      setError("");
      try {
        await api.patchCameraConfig(camId, changes);
      } catch {
        setError(`${camId} 设置更新失败，请检查连接后重试。`);
      }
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
                <img
                  ref={(el) => {
                    imgRefs.current[camId] = el;
                  }}
                  alt={camId}
                  style={{ width: "100%", height: "100%", objectFit: "contain", display: "none" }}
                />
                <span
                  ref={(el) => {
                    placeholderRefs.current[camId] = el;
                  }}
                  style={{ fontSize: 11, color: "var(--text-muted)" }}
                >
                  等待渲染帧...
                </span>
              </div>
              {cfg && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={cfg.glare_enabled}
                      onChange={(e) => void updateCamera(camId, { glare_enabled: e.target.checked })}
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
                      onChange={(e) => void updateCamera(camId, { noise_level: Number(e.target.value) })}
                      style={{ width: 80 }}
                    />
                  </label>
                </div>
              )}
            </div>
          );
        })}
        {error && <span role="alert">{error}</span>}
      </div>
    );
  }
);

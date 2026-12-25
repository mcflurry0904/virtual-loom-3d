import { forwardRef, useImperativeHandle, useRef } from "react";
import type { StateTickMessage, WorldInitMessage } from "../types/protocol";

export interface TopBarHandle {
  updateTick(tick: StateTickMessage | WorldInitMessage): void;
}

interface TopBarProps {
  wsConnected: boolean;
  cameraDockOpen: boolean;
  onToggleCameraDock: () => void;
  onEmergencyStop: () => void;
}

export const TopBar = forwardRef<TopBarHandle, TopBarProps>(function TopBar(
  { wsConnected, cameraDockOpen, onToggleCameraDock, onEmergencyStop },
  ref
) {
  const xRef = useRef<HTMLSpanElement>(null);
  const yRef = useRef<HTMLSpanElement>(null);
  const zRef = useRef<HTMLSpanElement>(null);
  const grblRef = useRef<HTMLSpanElement>(null);
  const hitRef = useRef<HTMLSpanElement>(null);

  useImperativeHandle(ref, () => ({
    updateTick(tick: StateTickMessage | WorldInitMessage) {
      if (xRef.current) xRef.current.textContent = tick.gantry.x_mm.toFixed(2).padStart(6, "0");
      if (yRef.current) yRef.current.textContent = tick.gantry.y_mm.toFixed(2).padStart(6, "0");
      if (zRef.current) {
        const down = tick.gantry.z_down;
        zRef.current.textContent = down ? "Z: 下压" : "Z: 抬起";
        zRef.current.style.background = down ? "var(--status-red-soft)" : "var(--bg-subtle)";
        zRef.current.style.color = down ? "var(--status-red)" : "var(--text-primary)";
        zRef.current.style.borderColor = down ? "#FECACA" : "var(--border-default)";
      }
      if (grblRef.current) {
        grblRef.current.textContent = tick.grbl_connected ? "GRBL :8761 已连接" : "GRBL :8761 未连接";
        grblRef.current.style.color = tick.grbl_connected ? "var(--status-green)" : "var(--text-secondary)";
      }
      if (hitRef.current) {
        hitRef.current.textContent =
          tick.type === "state_tick" && tick.active_slot && tick.touch_uv
            ? `${tick.active_slot} (${tick.touch_uv[0]}, ${tick.touch_uv[1]})`
            : "—";
      }
    },
  }));

  return (
    <header
      style={{
        height: 44,
        background: "var(--bg-page)",
        borderBottom: "1px solid var(--border-default)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 14px",
        flexShrink: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span style={{ fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
          virtual-loom-3d
        </span>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "2px 8px",
            borderRadius: 999,
            border: "1px solid var(--border-default)",
            background: "var(--bg-subtle)",
            fontSize: 12,
            color: wsConnected ? "var(--status-green)" : "var(--text-secondary)",
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: wsConnected ? "var(--status-green)" : "var(--text-muted)",
            }}
          />
          {wsConnected ? "WS 已连接" : "WS 断开"}
        </span>
        <span ref={grblRef} style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          GRBL :8761 未连接
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span className="mono-num" style={{ fontSize: 12 }}>
          X: <span ref={xRef}>000.00</span> mm
        </span>
        <span className="mono-num" style={{ fontSize: 12 }}>
          Y: <span ref={yRef}>000.00</span> mm
        </span>
        <span
          ref={zRef}
          style={{
            padding: "2px 8px",
            borderRadius: 5,
            border: "1px solid var(--border-default)",
            background: "var(--bg-subtle)",
            fontSize: 12,
            fontWeight: 500,
          }}
        >
          Z: 抬起
        </span>
        <span className="mono-num" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
          命中: <span ref={hitRef}>—</span>
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button
          type="button"
          className={`btn ${cameraDockOpen ? "btn-primary" : ""}`}
          onClick={onToggleCameraDock}
        >
          双相机预览
        </button>
        <button type="button" className="btn btn-danger" onClick={onEmergencyStop}>
          急停复位
        </button>
      </div>
    </header>
  );
});

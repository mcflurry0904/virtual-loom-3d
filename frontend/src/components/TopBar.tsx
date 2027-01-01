import { forwardRef, useImperativeHandle, useRef } from "react";
import type { StateTickMessage, WorldInitMessage } from "../types/protocol";

export interface TopBarHandle {
  updateTick(tick: StateTickMessage | WorldInitMessage): void;
}

interface TopBarProps {
  wsConnected: boolean;
}

export const TopBar = forwardRef<TopBarHandle, TopBarProps>(function TopBar(
  { wsConnected },
  ref
) {
  const xRef = useRef<HTMLSpanElement>(null);
  const yRef = useRef<HTMLSpanElement>(null);
  const zRef = useRef<HTMLSpanElement>(null);
  const grblPillRef = useRef<HTMLSpanElement>(null);
  const grblDotRef = useRef<HTMLSpanElement>(null);
  const grblLabelRef = useRef<HTMLSpanElement>(null);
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
      const connected = tick.grbl_connected;
      if (grblPillRef.current) {
        grblPillRef.current.style.color = connected ? "var(--status-green)" : "var(--text-secondary)";
      }
      if (grblDotRef.current) {
        grblDotRef.current.style.background = connected ? "var(--status-green)" : "var(--text-muted)";
      }
      if (grblLabelRef.current) {
        grblLabelRef.current.textContent = connected ? "GRBL :8761 已连接" : "GRBL :8761 未连接";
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
    <header className="top-bar">
      <div className="top-bar-left">
        <span className="top-bar-title">virtual-loom-3d</span>
        <span
          className="status-pill"
          style={{ color: wsConnected ? "var(--status-green)" : "var(--text-secondary)" }}
        >
          <span
            className="status-dot"
            style={{ background: wsConnected ? "var(--status-green)" : "var(--text-muted)" }}
          />
          {wsConnected ? "WS 已连接" : "WS 断开"}
        </span>
        <span
          ref={grblPillRef}
          className="status-pill"
          style={{ color: "var(--text-secondary)" }}
        >
          <span
            ref={grblDotRef}
            className="status-dot"
            style={{ background: "var(--text-muted)" }}
          />
          <span ref={grblLabelRef}>GRBL :8761 未连接</span>
        </span>
      </div>

      <div className="top-bar-center">
        <span className="mono-num">
          X: <span ref={xRef}>000.00</span> mm
        </span>
        <span className="mono-num">
          Y: <span ref={yRef}>000.00</span> mm
        </span>
        <span ref={zRef} className="z-badge">
          Z: 抬起
        </span>
        <span className="mono-num" style={{ color: "var(--text-secondary)" }}>
          命中: <span ref={hitRef}>—</span>
        </span>
      </div>

      <div aria-hidden="true" />
    </header>
  );
});

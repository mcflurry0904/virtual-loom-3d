import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { LoomStage, type SceneStatus, type StageView } from "../scene/LoomStage";

interface StageViewportProps {
  stageRef: React.MutableRefObject<LoomStage | null>;
  children?: React.ReactNode;
}

export function StageViewport({ stageRef, children }: StageViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<SceneStatus>({ phase: "loading" });
  const visible = status.phase === "ready" || status.phase === "degraded";

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    try {
      // Commit canvas visibility before the next animation frame can start a camera readback.
      stageRef.current = new LoomStage(el, next => flushSync(() => setStatus(next)));
    } catch (error) {
      console.error("Stage setup failed", error);
      setStatus({ phase: "error", message: "无法初始化 3D 视口，请检查 WebGL 支持。" });
    }
    return () => {
      stageRef.current?.dispose();
      stageRef.current = null;
    };
  }, [stageRef]);

  return (
    <div className="stage-viewport" data-scene={status.phase} aria-busy={status.phase === "loading"}>
      <div ref={containerRef} className="stage-canvas" style={{ visibility: visible ? "visible" : "hidden" }} />
      {status.phase === "loading" && <div className="stage-message" role="status">正在装配机架…</div>}
      {status.phase === "error" && (
        <div className="stage-message" role="alert">
          {status.message}
          <button type="button" className="btn" onClick={() => window.location.reload()}>重新加载</button>
        </div>
      )}
      {status.phase === "degraded" && (
        <div className="stage-notice" role="status">未找到 Cog 模型，当前显示基础机架。</div>
      )}
      {visible && <StageToolbar stageRef={stageRef} />}
      {visible && children}
    </div>
  );
}

function StageToolbar({ stageRef }: StageViewportProps) {
  return (
    <div
      style={{
        position: "absolute",
        left: 12,
        bottom: 12,
        display: "flex",
        alignItems: "center",
        gap: 6,
        maxWidth: "calc(100% - 24px)",
        flexWrap: "wrap",
        padding: 6,
        background: "var(--bg-page)",
        border: "1px solid var(--border-default)",
        borderRadius: 6,
      }}
    >
      <button type="button" className="btn" onClick={() => stageRef.current?.setView("top")}>
        俯视
      </button>
      <button type="button" className="btn" onClick={() => stageRef.current?.setView("iso")}>
        等轴
      </button>
      <select
        className="btn"
        aria-label="部件特写"
        value=""
        onChange={e => stageRef.current?.setView(e.target.value as StageView)}
      >
        <option value="" disabled>部件特写</option>
        <option value="tool">跟随机头</option>
        <option value="sentry">哨兵镜头</option>
        <option value="wiring">底盘布线</option>
        <option value="controller">开放电控</option>
      </select>
      <button type="button" className="btn" onClick={() => stageRef.current?.clearTrails()}>
        清尾迹
      </button>
    </div>
  );
}

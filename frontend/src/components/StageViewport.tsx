import { useEffect, useRef } from "react";
import { LoomStage } from "../scene/LoomStage";

interface StageViewportProps {
  onStageReady: (stage: LoomStage) => void;
  dragEnabled: boolean;
  onToggleDrag: () => void;
  children?: React.ReactNode;
}

export function StageViewport({
  onStageReady,
  dragEnabled,
  onToggleDrag,
  children,
}: StageViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<LoomStage | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const stage = new LoomStage(el);
    stageRef.current = stage;
    onStageReady(stage);
    return () => {
      stage.dispose();
      stageRef.current = null;
    };
  }, [onStageReady]);

  useEffect(() => {
    stageRef.current?.setDragEnabled(dragEnabled);
  }, [dragEnabled]);

  return (
    <div style={{ position: "relative", flex: 1, height: "100%", background: "var(--bg-viewport)" }}>
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />

      <div
        style={{
          position: "absolute",
          left: 12,
          bottom: 12,
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: 6,
          background: "var(--bg-page)",
          border: "1px solid var(--border-default)",
          borderRadius: 6,
        }}
      >
        <button type="button" className="btn" onClick={() => stageRef.current?.setTopView()}>
          俯视
        </button>
        <button type="button" className="btn" onClick={() => stageRef.current?.setIsometricView()}>
          等轴测
        </button>
        <button type="button" className="btn" onClick={() => stageRef.current?.resetView()}>
          复位视角
        </button>
        <button type="button" className="btn" onClick={() => stageRef.current?.clearTrails()}>
          清尾迹
        </button>
        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            padding: "0 6px",
            fontSize: 12,
            cursor: "pointer",
            userSelect: "none",
          }}
        >
          <input type="checkbox" checked={dragEnabled} onChange={onToggleDrag} />
          允许拖歪手机
        </label>
        {dragEnabled && (
          <span style={{ fontSize: 11, color: "var(--text-secondary)", userSelect: "none" }}>
            拖拽平移 / Shift+拖拽旋转
          </span>
        )}
      </div>

      {children}
    </div>
  );
}

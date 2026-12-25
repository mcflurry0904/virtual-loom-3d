import { useEffect, useRef, useState } from "react";
import type { GCodeLogEntry } from "../../types/protocol";

export type LogRow = GCodeLogEntry & { id: number };

interface LogsTabProps {
  logs: LogRow[];
  onClear: () => void;
}

export function LogsTab({ logs, onClear }: LogsTabProps) {
  const [autoScroll, setAutoScroll] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (autoScroll) {
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [logs, autoScroll]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", gap: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer" }}>
          <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
          自动滚底
        </label>
        <button type="button" className="btn" onClick={onClear}>
          清空日志
        </button>
      </div>

      <div
        style={{
          flex: 1,
          overflowY: "auto",
          border: "1px solid var(--border-default)",
          borderRadius: 6,
          background: "var(--bg-subtle)",
          padding: 8,
          display: "flex",
          flexDirection: "column",
          gap: 4,
        }}
      >
        {logs.length === 0 ? (
          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>暂无 G-code 执行记录</span>
        ) : (
          logs.map((entry) => {
            const isErr = entry.response.startsWith("error") || entry.response.startsWith("ALARM") || entry.response === "<TIMEOUT>";
            return (
              <div
                key={entry.id}
                className="mono-num"
                style={{
                  fontSize: 11,
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 6,
                  paddingBottom: 3,
                  borderBottom: "1px solid var(--border-default)",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {entry.line}
                </span>
                <span style={{ flexShrink: 0, display: "flex", gap: 6 }}>
                  <span style={{ color: isErr ? "var(--status-red)" : "var(--status-green)", fontWeight: 600 }}>
                    {entry.response}
                  </span>
                  <span style={{ color: "var(--text-secondary)" }}>{entry.duration_ms.toFixed(1)}ms</span>
                </span>
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

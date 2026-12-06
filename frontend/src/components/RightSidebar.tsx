import { useState } from "react";

export type SidebarTabId = "slots" | "logs" | "power" | "faults";

interface RightSidebarProps {
  renderTab: (tab: SidebarTabId) => React.ReactNode;
}

const TABS: { id: SidebarTabId; label: string }[] = [
  { id: "slots", label: "槽位" },
  { id: "logs", label: "日志" },
  { id: "power", label: "电源" },
  { id: "faults", label: "故障" },
];

export function RightSidebar({ renderTab }: RightSidebarProps) {
  const [activeTab, setActiveTab] = useState<SidebarTabId>("slots");

  return (
    <aside
      style={{
        width: 340,
        height: "100%",
        background: "var(--bg-page)",
        borderLeft: "1px solid var(--border-default)",
        display: "flex",
        flexDirection: "column",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          borderBottom: "1px solid var(--border-default)",
          background: "var(--bg-subtle)",
        }}
      >
        {TABS.map((t) => {
          const active = t.id === activeTab;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              style={{
                padding: "9px 4px",
                fontSize: 12,
                fontWeight: active ? 600 : 500,
                border: "none",
                borderBottom: active ? "2px solid var(--accent-blue)" : "2px solid transparent",
                background: active ? "var(--bg-page)" : "transparent",
                color: active ? "var(--accent-blue)" : "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: 12 }}>{renderTab(activeTab)}</div>
    </aside>
  );
}

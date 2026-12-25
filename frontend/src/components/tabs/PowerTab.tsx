import { useState } from "react";
import { api } from "../../services/api";
import type { PowerSummary } from "../../types/protocol";

interface PowerTabProps {
  power: PowerSummary;
}

export function PowerTab({ power }: PowerTabProps) {
  const slots = Object.values(power.slots);
  const [error, setError] = useState("");

  const setCharging = async (slotId: string, charging: boolean) => {
    setError("");
    try {
      await api.setSlotCharging(slotId, charging);
    } catch {
      setError(`${slotId} 充电状态更新失败，请检查连接后重试。`);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div
        style={{
          padding: 10,
          borderRadius: 6,
          border: "1px solid var(--border-default)",
          background: "var(--bg-subtle)",
          display: "flex",
          justifyContent: "space-between",
          fontSize: 12,
        }}
      >
        <span className="mono-num">风扇: {power.fan_rpm} RPM</span>
        <span className="mono-num">环境温度: {power.ambient_temp_c.toFixed(1)} °C</span>
      </div>

      {error && <span role="alert">{error}</span>}
      {slots.map((s) => (
        <div
          key={s.slot_id}
          style={{
            padding: 10,
            borderRadius: 6,
            border: "1px solid var(--border-default)",
            background: "var(--bg-page)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontWeight: 600 }}>{s.slot_id}</span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={s.charging}
                onChange={(e) => void setCharging(s.slot_id, e.target.checked)}
              />
              充电中
            </label>
          </div>
          <div style={{ width: "100%", height: 6, background: "var(--bg-viewport)", borderRadius: 3, overflow: "hidden" }}>
            <div
              style={{
                width: `${Math.min(100, Math.max(0, s.battery_pct))}%`,
                height: "100%",
                background: s.charging ? "var(--status-green)" : "var(--accent-blue)",
              }}
            />
          </div>
          <div className="mono-num" style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--text-secondary)" }}>
            <span>电量: {s.battery_pct.toFixed(1)}%</span>
            <span>机身温度: {s.temp_c.toFixed(1)} °C</span>
          </div>
        </div>
      ))}
    </div>
  );
}

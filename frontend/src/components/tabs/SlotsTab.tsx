import { useState } from "react";
import { api } from "../../services/api";
import { stageSocket } from "../../services/stageSocket";
import type { MockMode, SlotState } from "../../types/protocol";

interface SlotsTabProps {
  slots: SlotState[];
  selectedSlotId: string | null;
  onSelectSlot: (slotId: string | null) => void;
}

export function SlotsTab({ slots, selectedSlotId, onSelectSlot }: SlotsTabProps) {
  const [exportedYaml, setExportedYaml] = useState<string | null>(null);

  const handleAddSlot = async () => {
    const existingIds = new Set(slots.map((s) => s.slot_id));
    let idx = 1;
    while (existingIds.has(`phone_${String(idx).padStart(2, "0")}`)) {
      idx += 1;
    }
    const id = `phone_${String(idx).padStart(2, "0")}`;
    // 2x4 matrix layout matching prototype.jpg (72x160mm + 15mm gap)
    const col = (idx - 1) % 4;
    const row = Math.floor((idx - 1) / 4) % 2;
    const cx = 56 + col * (72 + 15);
    const cy = 100 + row * (160 + 15);
    await api.createSlot({
      slot_id: id,
      pose: { center_mm: [cx, cy], yaw_deg: 0 },
    });
  };

  const handleExportYaml = async () => {
    const text = await api.exportPhonesYaml();
    setExportedYaml(text);
  };

  const selected = slots.find((s) => s.slot_id === selectedSlotId) ?? null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="btn btn-primary" style={{ flex: 1 }} onClick={() => void handleAddSlot()}>
          + 新增槽位
        </button>
        <button type="button" className="btn" style={{ flex: 1 }} onClick={() => void handleExportYaml()}>
          导出 phones.yaml
        </button>
      </div>

      {slots.map((slot) => {
        const isSel = slot.slot_id === selectedSlotId;
        return (
          <div
            key={slot.slot_id}
            onClick={() => onSelectSlot(slot.slot_id)}
            style={{
              padding: 10,
              borderRadius: 6,
              border: `1px solid ${isSel ? "var(--accent-blue)" : "var(--border-default)"}`,
              background: isSel ? "var(--accent-blue-soft)" : "var(--bg-page)",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontWeight: 600 }}>{slot.slot_id}</span>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {slot.pose_drifted && (
                  <span
                    style={{
                      fontSize: 11,
                      padding: "1px 6px",
                      borderRadius: 4,
                      background: "var(--status-amber-soft)",
                      color: "var(--status-amber)",
                      border: "1px solid #FDE68A",
                    }}
                  >
                    已偏离标定
                  </span>
                )}
                <a
                  href={`/mock-phone/${slot.slot_id}`}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  style={{ fontSize: 11, color: "var(--accent-blue)", textDecoration: "none" }}
                >
                  独立窗口
                </a>
              </div>
            </div>

            <div className="mono-num" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              X:{slot.pose.center_mm[0].toFixed(1)} Y:{slot.pose.center_mm[1].toFixed(1)} Yaw:{slot.pose.yaw_deg.toFixed(1)}°
            </div>

            <div style={{ display: "flex", gap: 6, alignItems: "center" }} onClick={(e) => e.stopPropagation()}>
              <select
                className="select"
                value={slot.mock_mode}
                onChange={(e) => {
                  const mode = e.target.value as MockMode;
                  stageSocket.sendJson({ type: "mock_mode_change", slot_id: slot.slot_id, mode });
                }}
              >
                <option value="target_grid">靶纸模式 (target_grid)</option>
                <option value="feed_scroll">信息流模式 (feed_scroll)</option>
              </select>
              {slot.pose_drifted && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void api.patchSlot(slot.slot_id, { pose_drifted: false })}
                >
                  标记已对齐
                </button>
              )}
            </div>
          </div>
        );
      })}

      {selected && (
        <div
          style={{
            padding: 10,
            borderRadius: 6,
            border: "1px solid var(--border-default)",
            background: "var(--bg-subtle)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 600 }}>微调 {selected.slot_id}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            <label style={{ fontSize: 11 }}>
              X (mm)
              <input
                className="input mono-num"
                type="number"
                step={0.5}
                value={selected.pose.center_mm[0]}
                onChange={(e) =>
                  void api.patchSlot(selected.slot_id, {
                    pose: { center_mm: [Number(e.target.value), selected.pose.center_mm[1]], yaw_deg: selected.pose.yaw_deg },
                  })
                }
              />
            </label>
            <label style={{ fontSize: 11 }}>
              Y (mm)
              <input
                className="input mono-num"
                type="number"
                step={0.5}
                value={selected.pose.center_mm[1]}
                onChange={(e) =>
                  void api.patchSlot(selected.slot_id, {
                    pose: { center_mm: [selected.pose.center_mm[0], Number(e.target.value)], yaw_deg: selected.pose.yaw_deg },
                  })
                }
              />
            </label>
            <label style={{ fontSize: 11 }}>
              Yaw (°)
              <input
                className="input mono-num"
                type="number"
                step={0.5}
                value={selected.pose.yaw_deg}
                onChange={(e) =>
                  void api.patchSlot(selected.slot_id, {
                    pose: { center_mm: selected.pose.center_mm, yaw_deg: Number(e.target.value) },
                  })
                }
              />
            </label>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              void api.deleteSlot(selected.slot_id);
              onSelectSlot(null);
            }}
          >
            删除槽位
          </button>
        </div>
      )}

      {exportedYaml !== null && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 600 }}>
            <span>phones.yaml 导出预览</span>
            <button type="button" className="btn" onClick={() => setExportedYaml(null)}>
              关闭
            </button>
          </div>
          <textarea
            readOnly
            className="input mono-num"
            rows={10}
            value={exportedYaml}
            style={{ fontSize: 11, resize: "vertical" }}
          />
        </div>
      )}
    </div>
  );
}

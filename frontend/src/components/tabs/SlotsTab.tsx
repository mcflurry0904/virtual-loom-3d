import { useState } from "react";
import { api } from "../../services/api";
import { stageSocket } from "../../services/stageSocket";
import type { SlotState } from "../../types/protocol";

interface SlotsTabProps {
  slots: SlotState[];
  profiles: Record<string, string>;
  stations: Record<string, string>;
}

export function SlotsTab({ slots, profiles, stations }: SlotsTabProps) {
  const [exported, setExported] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const vacant = Object.keys(stations).find(id => !slots.some(s => s.slot_id === id));

  async function update(id: string, action: () => Promise<unknown>) {
    setError("");
    setExported(undefined);
    setBusy(id);
    try {
      await action();
    } catch {
      setError("操作失败，请检查连接和机型配置。");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="slots-panel">
      <div className="slots-actions">
        <span>已安装 <strong className="mono-num">{slots.length}</strong> 台</span>
        {vacant && (
          <button className="btn" disabled={!!busy}
            onClick={() => void update(vacant, () => api.createSlot({
              slot_id: vacant, profile_id: stations[vacant],
            }))}>
            + 装入 {vacant}
          </button>
        )}
        <button className="btn" disabled={!!busy} onClick={() => {
          if (exported) setExported(undefined);
          else void update("export", async () => setExported(await api.exportPhonesYaml()));
        }}>{exported ? "关闭预览" : "导出 phones.yaml"}</button>
      </div>
      {error && <span role="alert">{error}</span>}
      {exported && <textarea className="input mono-num" readOnly rows={10} value={exported} />}
      {slots.slice().sort((a, b) => a.slot_id.localeCompare(b.slot_id)).map(slot => {
        const id = slot.slot_id;
        return (
          <section className="slot-card" key={id} aria-label={id}>
            <div className="slot-heading">
              <span className="slot-finish" style={{ backgroundColor: slot.finish }} />
              <strong>{id}</strong>
              <a href={`/mock-phone/${encodeURIComponent(id)}`} target="_blank" rel="noreferrer">独立窗口</a>
              {stations[id] && <button className="btn slot-delete" aria-label={`卸下 ${id}`}
                title="卸下手机" disabled={!!busy} onClick={() => {
                  if (window.confirm(`从固定工位卸下 ${id}？`)) void update(id, () => api.deleteSlot(id));
                }}>×</button>}
            </div>
            <div className="slot-selects">
              {slot.station_mm ? (
                <select className="select" aria-label={`${id} 机型`} value={slot.profile_id ?? ""}
                  disabled={!!busy} onChange={e => {
                    const profile_id = e.currentTarget.value;
                    void update(id, () => api.patchSlot(id, { profile_id }));
                  }}>
                  {!slot.profile_id && <option value="">{slot.model_name}</option>}
                  {Object.entries(profiles).map(([key, name]) =>
                    <option value={key} key={key}>{name}</option>)}
                </select>
              ) : <span>{slot.model_name}</span>}
              <select className="select" aria-label={`${id} 屏幕模式`} value={slot.mock_mode}
                onChange={e => stageSocket.sendJson({
                  type: "mock_mode_change", slot_id: id, mode: e.currentTarget.value,
                })}>
                <option value="target_grid">靶纸</option>
                <option value="feed_scroll">信息流</option>
              </select>
            </div>
            <div className="slot-meta mono-num">
              {slot.physical_size_mm.join(" × ")} mm · {slot.screen_resolution.join(" × ")}
            </div>
          </section>
        );
      })}
    </div>
  );
}

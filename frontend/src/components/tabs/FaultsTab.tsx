import { useEffect, useState } from "react";
import { api } from "../../services/api";
import type { FaultConfig } from "../../types/protocol";

interface FaultsTabProps {
  faults: FaultConfig;
}

export function FaultsTab({ faults }: FaultsTabProps) {
  const [timeoutNext, setTimeoutNext] = useState(faults.grbl_timeout_next);
  const [alarmAfter, setAlarmAfter] = useState(
    faults.grbl_alarm_after_lines !== null ? String(faults.grbl_alarm_after_lines) : ""
  );
  const [dropRate, setDropRate] = useState(faults.touch_drop_rate);

  useEffect(() => {
    setTimeoutNext(faults.grbl_timeout_next);
    setAlarmAfter(faults.grbl_alarm_after_lines !== null ? String(faults.grbl_alarm_after_lines) : "");
    setDropRate(faults.touch_drop_rate);
  }, [faults]);

  const applyFaults = () => {
    const parsedAlarm = alarmAfter.trim() === "" ? null : Math.max(1, Number(alarmAfter));
    void api.setFaults({
      grbl_timeout_next: timeoutNext,
      grbl_alarm_after_lines: parsedAlarm,
      touch_drop_rate: dropRate,
    });
  };

  const resetAll = () => {
    void api.setFaults({
      grbl_timeout_next: false,
      grbl_alarm_after_lines: null,
      touch_drop_rate: 0,
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
        <input
          type="checkbox"
          checked={timeoutNext}
          onChange={(e) => setTimeoutNext(e.target.checked)}
        />
        下一条 G-code 超时不回 ok
      </label>

      <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
        第 N 行触发 ALARM:1（留空关闭）
        <input
          className="input mono-num"
          type="number"
          min={1}
          placeholder="例如 3"
          value={alarmAfter}
          onChange={(e) => setAlarmAfter(e.target.value)}
        />
      </label>

      <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
        <span className="mono-num">触控断触率: {Math.round(dropRate * 100)}%</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={dropRate}
          onChange={(e) => setDropRate(Number(e.target.value))}
        />
      </label>

      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="btn btn-primary" style={{ flex: 1 }} onClick={applyFaults}>
          应用
        </button>
        <button type="button" className="btn" style={{ flex: 1 }} onClick={resetAll}>
          全部复位
        </button>
      </div>
    </div>
  );
}

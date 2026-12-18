import { useCallback, useEffect, useRef, useState } from "react";
import { CameraPreviewDock, type CameraPreviewDockHandle } from "./components/CameraPreviewDock";
import { RightSidebar, type SidebarTabId } from "./components/RightSidebar";
import { StageViewport } from "./components/StageViewport";
import { TopBar, type TopBarHandle } from "./components/TopBar";
import { FaultsTab } from "./components/tabs/FaultsTab";
import { LogsTab } from "./components/tabs/LogsTab";
import { PowerTab } from "./components/tabs/PowerTab";
import { SlotsTab } from "./components/tabs/SlotsTab";
import type { LoomStage } from "./scene/LoomStage";
import { VirtualCameraRig } from "./scene/VirtualCameraRig";
import { stageSocket } from "./services/stageSocket";
import type {
  CameraConfig,
  FaultConfig,
  GCodeLogEntry,
  PowerSummary,
  SlotState,
} from "./types/protocol";

export function App() {
  const topBarRef = useRef<TopBarHandle>(null);
  const cameraDockRef = useRef<CameraPreviewDockHandle>(null);
  const stageRef = useRef<LoomStage | null>(null);
  const rigRef = useRef<VirtualCameraRig | null>(null);

  const [wsConnected, setWsConnected] = useState(false);
  const [dragEnabled, setDragEnabled] = useState(false);
  const [cameraDockOpen, setCameraDockOpen] = useState(false);
  const [slots, setSlots] = useState<SlotState[]>([]);
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null);
  const [cameras, setCameras] = useState<Record<string, CameraConfig>>({});
  const [power, setPower] = useState<PowerSummary>({
    fan_rpm: 1800,
    ambient_temp_c: 26,
    slots: {},
  });
  const [faults, setFaults] = useState<FaultConfig>({
    grbl_timeout_next: false,
    grbl_alarm_after_lines: null,
    touch_drop_rate: 0,
  });
  const [logs, setLogs] = useState<GCodeLogEntry[]>([]);

  const handleStageReady = useCallback((stage: LoomStage) => {
    stageRef.current = stage;
    const rig = new VirtualCameraRig();
    rig.setOnPreview((camId, url) => {
      cameraDockRef.current?.updatePreview(camId, url);
    });
    rigRef.current = rig;
    stage.setCallbacks(
      (slotId, centerMm, yawDeg) => {
        stageSocket.sendJson({
          type: "slot_pose_dragged",
          slot_id: slotId,
          center_mm: centerMm,
          yaw_deg: yawDeg,
        });
      },
      (slotId) => setSelectedSlotId(slotId)
    );
  }, []);

  useEffect(() => {
    rigRef.current?.setPreviewEnabled(cameraDockOpen);
  }, [cameraDockOpen]);

  useEffect(() => {
    const unsubConn = stageSocket.onConnection(setWsConnected);
    const unsubMsg = stageSocket.onMessage((msg) => {
      if (msg.type === "state_tick") {
        stageRef.current?.applyStateTick(msg.gantry, msg.active_slot);
        topBarRef.current?.updateTick(msg);
      } else if (msg.type === "mock_phone_touch") {
        stageRef.current?.applyMockTouch(msg.slot_id, msg.action, msg.u, msg.v);
      } else if (msg.type === "world_init") {
        stageRef.current?.setWorkArea(msg.machine.work_area_mm, msg.cameras);
        stageRef.current?.syncSlots(msg.slots);
        stageRef.current?.applyStateTick(msg.gantry);
        stageRef.current?.setFanRpm(msg.power.fan_rpm);
        rigRef.current?.updateConfigs(msg.cameras);
        stageRef.current?.setCameraRig(rigRef.current);
        setSlots(msg.slots);
        setCameras(msg.cameras);
        setPower(msg.power);
        setFaults(msg.faults);
      } else if (msg.type === "slots_updated") {
        stageRef.current?.syncSlots(msg.slots);
        setSlots(msg.slots);
      } else if (msg.type === "power_tick") {
        stageRef.current?.setFanRpm(msg.fan_rpm);
        setPower({ fan_rpm: msg.fan_rpm, ambient_temp_c: msg.ambient_temp_c, slots: msg.slots });
      } else if (msg.type === "camera_config_updated") {
        setCameras((prev) => {
          const next = { ...prev, [msg.cam_id]: msg.config };
          rigRef.current?.updateConfigs(next);
          return next;
        });
      } else if (msg.type === "faults_updated") {
        setFaults(msg.faults);
      } else if (msg.type === "gcode_log") {
        setLogs((prev) => [...prev.slice(-299), msg]);
      }
    });

    stageSocket.connect();
    return () => {
      unsubConn();
      unsubMsg();
      stageSocket.disconnect();
    };
  }, []);

  const renderTab = (tab: SidebarTabId) => {
    if (tab === "slots") {
      return (
        <SlotsTab
          slots={slots}
          selectedSlotId={selectedSlotId}
          onSelectSlot={(id) => {
            setSelectedSlotId(id);
            stageRef.current?.selectSlot(id);
          }}
        />
      );
    }
    if (tab === "logs") {
      return <LogsTab logs={logs} onClear={() => setLogs([])} />;
    }
    if (tab === "power") {
      return <PowerTab power={power} />;
    }
    return <FaultsTab faults={faults} />;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100vw", height: "100vh" }}>
      <TopBar
        ref={topBarRef}
        wsConnected={wsConnected}
        cameraDockOpen={cameraDockOpen}
        onToggleCameraDock={() => setCameraDockOpen((v) => !v)}
        onEmergencyStop={() => stageSocket.sendJson({ type: "emergency_stop" })}
      />
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <StageViewport
          onStageReady={handleStageReady}
          dragEnabled={dragEnabled}
          onToggleDrag={() => setDragEnabled((v) => !v)}
        >
          <CameraPreviewDock ref={cameraDockRef} open={cameraDockOpen} cameras={cameras} />
        </StageViewport>
        <RightSidebar renderTab={renderTab} />
      </div>
    </div>
  );
}

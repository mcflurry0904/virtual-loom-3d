import { useEffect, useRef, useState } from "react";
import { StageViewport } from "./components/StageViewport";
import { TopBar, type TopBarHandle } from "./components/TopBar";
import type { LoomStage } from "./scene/LoomStage";
import { VirtualCameraRig } from "./scene/VirtualCameraRig";
import { stageSocket } from "./services/stageSocket";

export function App() {
  const topBarRef = useRef<TopBarHandle>(null);
  const stageRef = useRef<LoomStage | null>(null);
  const rigRef = useRef<VirtualCameraRig | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  useEffect(() => {
    const unsubConn = stageSocket.onConnection(connected => {
      setWsConnected(connected);
      if (!connected) {
        // Discard pending JPEG readbacks before a new socket can receive them.
        stageRef.current?.setCameraRig(null);
        rigRef.current = null;
      }
    });
    const unsubMsg = stageSocket.onMessage((msg) => {
      if (msg.type === "state_tick") {
        stageRef.current?.applyStateTick(msg.gantry, msg.active_slot);
        topBarRef.current?.updateTick(msg);
      } else if (msg.type === "mock_phone_touch") {
        stageRef.current?.applyMockTouch(msg.slot_id, msg.action, msg.u, msg.v);
      } else if (msg.type === "world_init") {
        topBarRef.current?.updateTick(msg);
        const stage = stageRef.current;
        if (stage) {
          const rig = new VirtualCameraRig(msg.cameras);
          rig.setCaptureActive(msg.capture_active ?? true);
          rigRef.current = rig;
          stage.setCameraRig(rig);
          stage.applyWorld(msg);
        }
      } else if (msg.type === "slots_updated") {
        stageRef.current?.syncSlots(msg.slots);
      } else if (msg.type === "camera_config_updated") {
        rigRef.current?.updateConfigs({ [msg.cam_id]: msg.config });
      } else if (msg.type === "capture_role") {
        rigRef.current?.setCaptureActive(msg.active);
      }
    });

    stageSocket.connect();
    return () => {
      unsubConn();
      unsubMsg();
      stageSocket.disconnect();
    };
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100vw", height: "100vh" }}>
      <TopBar ref={topBarRef} wsConnected={wsConnected} />
      <StageViewport stageRef={stageRef} />
    </div>
  );
}

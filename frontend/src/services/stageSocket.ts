import type { StageServerMessage } from "../types/protocol";

export type StageMessageListener = (msg: StageServerMessage) => void;
export type ConnectionListener = (connected: boolean) => void;
type ScreenListener = (slotIndex: number, jpeg: Uint8Array<ArrayBuffer>) => void;

const HEADER_SIZE = 20;

export class StageSocketClient {
  private ws: WebSocket | null = null;
  private messageListeners = new Set<StageMessageListener>();
  private screenListeners = new Set<ScreenListener>();
  private connectionListeners = new Set<ConnectionListener>();
  private reconnectTimer: number | null = null;
  private closedByUser = false;

  connect(): void {
    this.closedByUser = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws/stage`;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.notifyConnection(true);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        if (ev.data.byteLength <= HEADER_SIZE) return;
        const header = new DataView(ev.data);
        if (header.getUint8(0) !== 2) return;
        const channel = header.getUint8(1);
        const jpeg = new Uint8Array(ev.data, HEADER_SIZE);
        for (const listener of this.screenListeners) listener(channel, jpeg);
        return;
      }
      if (typeof ev.data !== "string") return;
      let parsed: StageServerMessage;
      try {
        parsed = JSON.parse(ev.data) as StageServerMessage;
      } catch {
        return;
      }
      for (const listener of this.messageListeners) listener(parsed);
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.notifyConnection(false);
      this.ws = null;
      if (!this.closedByUser) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 1000);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  onMessage(listener: StageMessageListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onScreenFrame(listener: ScreenListener): () => void {
    this.screenListeners.add(listener);
    return () => this.screenListeners.delete(listener);
  }

  onConnection(listener: ConnectionListener): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  sendCameraFrame(channelId: 0 | 1, frameId: number, tsMs: number, jpegBytes: Uint8Array, flags = 0): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const packet = new Uint8Array(HEADER_SIZE + jpegBytes.byteLength);
    const view = new DataView(packet.buffer);
    view.setUint8(0, 1); // frame_kind = 1 (camera frame)
    view.setUint8(1, channelId);
    view.setUint16(2, 0, true);
    view.setUint32(4, frameId >>> 0, true);
    view.setBigUint64(8, BigInt(tsMs), true);
    view.setUint32(16, flags >>> 0, true);
    packet.set(jpegBytes, HEADER_SIZE);
    this.ws.send(packet.buffer);
  }

  private notifyConnection(connected: boolean): void {
    for (const listener of this.connectionListeners) {
      listener(connected);
    }
  }
}

export const stageSocket = new StageSocketClient();

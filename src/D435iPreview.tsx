import { memo, useLayoutEffect, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import { D435I_OPTICAL_FRAME, D435I_PREVIEW_TOPIC, decodeRosImage, type RosImageMessage } from "./imageTopicLogic";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import { useTerminalMessage } from "./terminalLogLogic";

export type AuxCameraState = "live" | "paused" | "disconnected" | "unsupported";

const consumer = "ai-aux-d435i";
const ttlMs = 500;
const waiting = "等待 D435i 图像";
const expired = "画面已过期，等待新帧";
const inactive = { paused: "实时显示已暂停", disconnected: "等待连接", unsupported: "当前网关不支持图像话题" };

// Render this independent RGB view without storing camera frames in App state.
export const D435iPreview = memo(function D435iPreview({ bridge, state }: {
  bridge: Pick<BridgeClient, "onMessage" | "request">;
  state: AuxCameraState;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [notice, setNotice] = useState(waiting);
  const [error, setError] = useState("");
  const [fps, setFps] = useState("");
  useTerminalMessage("Camera", error, "error");

  useLayoutEffect(() => {
    setNotice(waiting);
    setError("");
    setFps("");
    if (state !== "live") return;

    let active = true;
    const opened = performance.now();
    let pending: { frame: RosImageMessage; at: number } | null = null;
    let raf: number | undefined;
    let timer: number | undefined;
    let lastStamp: number | undefined;
    let since = opened, draws = 0;
    function clear() {
      pending = null;
      if (raf !== undefined) window.cancelAnimationFrame(raf);
      raf = undefined;
      window.clearTimeout(timer);
    }
    function hide(message: string, detail = "") {
      setNotice(message);
      setError(detail);
      setFps("");
      draws = 0;
      since = performance.now();
      window.clearTimeout(timer);
    }
    function draw() {
      raf = undefined;
      const next = pending;
      pending = null;
      const node = canvas.current;
      if (!active || !node || !next) return;
      if (performance.now() - next.at >= ttlMs) return hide(expired);
      try {
        const { frame } = next;
        if (frame.header?.frame_id !== D435I_OPTICAL_FRAME) {
          return hide("辅助相机帧不匹配", "D435i 光学帧不匹配，请检查外置相机发布者");
        }
        if (!(frame.data_bytes instanceof Uint8Array)) throw new Error("缺少二进制图像");
        const { width, height, rgba } = decodeRosImage(frame);
        if (node.width !== width) node.width = width;
        if (node.height !== height) node.height = height;
        const ctx = node.getContext("2d");
        if (!ctx) throw new Error("无法绘制 Canvas");
        ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
        const now = performance.now();
        setNotice("");
        setError("");
        draws++;
        if (now - since >= 1000) {
          setFps((draws * 1000 / (now - since)).toFixed(1) + " Hz");
          since = now;
          draws = 0;
        }
        window.clearTimeout(timer);
        timer = window.setTimeout(() => hide(expired), Math.max(0, next.at + ttlMs - now));
      } catch (reason) {
        hide("图像解码失败", "D435i 预览失败：" + String(reason));
      }
    }
    const stop = bridge.onMessage(message => {
      if (!active) return;
      if (message.op === "disconnected") {
        active = false;
        clear();
        hide(inactive.disconnected);
        return;
      }
      if (message.op !== "topic_message" || message.topic !== D435I_PREVIEW_TOPIC) return;
      const at = bridgeReceivedAt(message);
      if (at < opened || performance.now() - at >= ttlMs) return;
      const frame = message.data as RosImageMessage | undefined;
      const stamp = frame?.header?.stamp;
      // On re-entry, an isolated in-flight frame cannot establish a live stream.
      if (frame?.header?.frame_id === D435I_OPTICAL_FRAME) {
        if (stamp?.sec == null || stamp.nanosec == null) return;
        const time = stamp.sec * 1000 + stamp.nanosec / 1e6;
        if (!Number.isFinite(time) || time <= 0 || time === lastStamp) return;
        const previous = lastStamp;
        lastStamp = time;
        if (previous === undefined || time < previous) return;
      }
      if (!frame) return;
      pending = { frame, at };
      if (raf === undefined) raf = window.requestAnimationFrame(draw);
    });
    timer = window.setTimeout(() => hide("暂无画面，请检查 D435i 预览"), 2500);
    void bridge.request({ op: "subscribe", topic: D435I_PREVIEW_TOPIC, type: "sensor_msgs/msg/Image" },
      10000, undefined, consumer).catch(reason => {
        if (active) {
          clear();
          hide("订阅失败，请检查 D435i", "D435i 订阅失败：" + String(reason));
        }
      });
    return () => {
      stop();
      clear();
      if (active) void bridge.request({ op: "unsubscribe", topic: D435I_PREVIEW_TOPIC },
        10000, undefined, consumer).catch(() => {});
      active = false;
    };
  }, [bridge, state]);

  const message = state === "live" ? notice : inactive[state];
  return <section className="ai-aux" aria-label="辅助相机" title={D435I_PREVIEW_TOPIC}>
    <canvas ref={canvas} hidden={Boolean(message)} aria-label="D435i 实时 RGB" />
    <div className="ai-aux-caption"><b>辅助相机 · D435i</b>{!message && fps && <span>{fps}</span>}</div>
    {message && <span className="ai-aux-notice" role="status">{message}</span>}
  </section>;
});

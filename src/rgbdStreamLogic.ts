import { useEffect, useRef, useState } from "react";
import { terminalPublish } from "./terminalLogLogic";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import type { BridgeClient } from "./bridge";
import { defaultProfile, type BridgeEnvelope, type ConnectionProfile, type TopicInfo } from "./types";
import {
  applyRgbdFrameToSession, createRgbdSessionState, parseRgbdFrameMeta,
  readRgbOnly, resetRgbdSession, rgbCaptureStamp, type RgbdSessionState, type RgbdFrameMeta,
} from "./rgbdPointCloudLogic";

export const RGBD_FRAME_TTL_MS = 500;
const EXPIRED = "RGBD 帧已过期，等待新帧";
const PAIR_UNAVAILABLE = "RGBD 图像流缺失、配对失败或已过期";
const STALE_STAMP = "RGBD 相机时间戳无效或帧已过期";

export function supportsDetectionSource(profile: ConnectionProfile, runtime: boolean) {
  return profile.rgbdTargetFrame === "base_link" && (!runtime || (
    profile.rgbdRgbTopic === defaultProfile.rgbdRgbTopic &&
    profile.rgbdDepthTopic === defaultProfile.rgbdDepthTopic &&
    profile.rgbdCameraInfoTopic === defaultProfile.rgbdCameraInfoTopic));
}

const previewRoot = "/cameras/left_arm/wrist/preview/";
const wristPreview = {
  rgbdRgbTopic: previewRoot + "color/image_raw",
  rgbdDepthTopic: previewRoot + "aligned_depth_to_color/image_raw",
  rgbdCameraInfoTopic: previewRoot + "color/camera_info",
};

// A 4x nearest-neighbor sample reproduces the Bridge's default 320x200 result
// exactly. Keep non-default sources, resolution requests and detection on raw.
export function hasWristPreview(profile: ConnectionProfile, topics: readonly TopicInfo[]) {
  if (profile.rgbdRgbTopic !== defaultProfile.rgbdRgbTopic ||
      profile.rgbdDepthTopic !== defaultProfile.rgbdDepthTopic ||
      profile.rgbdCameraInfoTopic !== defaultProfile.rgbdCameraInfoTopic ||
      profile.rgbdMaxWidth !== 320 || profile.rgbdMaxHeight !== 240) return false;
  const matches = (name: string, type: string) =>
    topics.some(t => t.name === name && t.types.length === 1 && t.types[0] === type);
  return matches(wristPreview.rgbdRgbTopic, "sensor_msgs/msg/Image") &&
    matches(wristPreview.rgbdDepthTopic, "sensor_msgs/msg/Image") &&
    matches(wristPreview.rgbdCameraInfoTopic, "sensor_msgs/msg/CameraInfo");
}

function waitForFrame(state: RgbdSessionState, reason: string): RgbdSessionState {
  if (!state.rgbOnly && state.stale && state.waitingReason === reason && !state.tfError) return state;
  return { ...state, cloud: null, rgbOnly: undefined, fps: 0, stale: true, tfError: "", waitingReason: reason };
}

function displayDeadline(state: RgbdSessionState): number {
  return state.rgbOnly?.expiresAt ?? state.expiresAt ?? state.lastFrameAt + RGBD_FRAME_TTL_MS;
}

export function expireRgbdSession(state: RgbdSessionState, nowMs: number): RgbdSessionState {
  if ((!state.cloud && !state.rgbOnly) || nowMs < displayDeadline(state)) return state;
  return waitForFrame(state, EXPIRED);
}

type Pending = { at: number; expiresAt: number; stamp: bigint | null } & (
  { meta: RgbdFrameMeta; payload: Uint8Array } | { rgbOnly: NonNullable<RgbdSessionState["rgbOnly"]> }
);

// Count frames admitted at RAF, not bursty WebSocket arrivals or overwritten frames.
function displayRate() {
  let since = 0, deadline = -1, frames = 0, fps = 0;
  return (now: number, expiresAt: number) => {
    if (now >= deadline) {
      since = now;
      frames = fps = 0;
    } else {
      frames++;
      if (now - since >= 1000) {
        fps = frames * 1000 / (now - since);
        since = now;
        frames = 0;
      }
    }
    deadline = expiresAt;
    return fps;
  };
}

/** Each effect owns one subscription lease, one complete pending frame and one
 * receive-time expiry. Cancellation cannot apply an old RAF update to a new lease. */
export function useRgbdStream(
  bridge: Pick<BridgeClient, "send" | "onMessage">,
  active: boolean,
  connected: boolean,
  configured: ConnectionProfile,
  strictToken: boolean,
  connectionKey: string,
  detectObjects = false,
  runtime = false,
  ai = false,
  topics: readonly TopicInfo[] = [],
) {
  // Topic discovery can include our own subscriptions after a driver exits.
  // Fall back once per view/connection instead of oscillating on stale graph data.
  const [fallback, setFallback] = useState(false);
  useEffect(() => { setFallback(false); }, [active, connected, connectionKey, ai]);
  const compact = ai && !detectObjects && strictToken && !fallback && hasWristPreview(configured, topics);
  const profile = compact ? { ...configured, ...wristPreview } : configured;
  const [state, setState] = useState(() => createRgbdSessionState());
  const latest = useRef(state);
  latest.current = state;
  const key = JSON.stringify([connectionKey, profile.rgbdRgbTopic, profile.rgbdDepthTopic,
    profile.rgbdCameraInfoTopic, profile.rgbdTargetFrame, profile.rgbdMaxWidth,
    profile.rgbdMaxHeight, profile.rgbdMaxFps, detectObjects, runtime, ai, compact]);
  useEffect(() => {
    setState(resetRgbdSession);
    if (!active || !connected) return;
    const token = crypto.randomUUID();
    setState(current=>({...current,subscriptionId:token}));
    let valid = true, raf: number | null = null, expiry: number | undefined;
    let pending: Pending | null = null;
    let last: { stamp: bigint; expiresAt: number; colorOnly: boolean } | undefined;
    const rate = displayRate();
    const clearPending = () => {
      pending = null;
      if (raf !== null) window.cancelAnimationFrame(raf);
      raf = null;
    };
    // A slow configured frame rate still expires its cloud at 500 ms. Diagnose a
    // sustained outage separately, allowing two configured frame periods.
    const stallMs = profile.rgbdMaxFps > 0 ? Math.max(2000, 2000 / profile.rgbdMaxFps) : 2000;
    let lastGood = performance.now();
    let lastInput = lastGood;
    let fallbackFrame: number | null = null;
    let stallTimer: number | undefined;
    let reported = false;
    let reason = "尚未收到可显示帧";
    let sourceAgeMs: number | undefined;
    let desktopDelayMs: number | undefined;
    const watch = () => {
      if (stallTimer !== undefined || fallbackFrame !== null || reported) return;
      const check = () => {
        stallTimer = undefined;
        if (!valid) return;
        const elapsed = performance.now() - (compact ? Math.max(lastGood, lastInput) : lastGood);
        if (elapsed < stallMs) {
          stallTimer = window.setTimeout(check, Math.ceil(stallMs - elapsed));
          return;
        }
        if (compact) {
          // WKWebView can suspend drawing or delivery while in the background.
          // Only request full images on a runnable frame, after rechecking input.
          fallbackFrame = window.requestAnimationFrame(() => {
            fallbackFrame = null;
            if (!valid) return;
            if (performance.now() - Math.max(lastGood, lastInput) < stallMs) {
              watch();
              return;
            }
            terminalPublish({ source: "Camera", level: "warn", message: "腕部轻量预览中断，已切回原始 RGBD 订阅" });
            setFallback(true);
          });
          return;
        }
        reported = true;
        const timing = desktopDelayMs === undefined ? "" : ` · Bridge 帧龄 ${sourceAgeMs === undefined ? "未知" : `${Math.round(sourceAgeMs)} ms`} · 桌面投递 ${Math.round(desktopDelayMs)} ms`;
        terminalPublish({ source: "Camera", level: "warn", message: `RGBD 预览持续 ${Math.round(elapsed)} ms 无可显示帧 · ${reason}${timing} · ${profile.rgbdRgbTopic} / ${profile.rgbdDepthTopic} → ${profile.rgbdTargetFrame}` });
      };
      stallTimer = window.setTimeout(check, Math.ceil(stallMs));
    };
    const waiting = (message: string) => {
      // A late packet or a transient pair miss says nothing about a different
      // complete frame already queued for RAF. Keep its original deadline,
      // and leave the displayed cloud's expiry timer untouched.
      reason = message;
      watch();
      const now = performance.now();
      setState(current => {
        if (!valid || ((current.cloud || current.rgbOnly) && now < displayDeadline(current))) return current;
        return waitForFrame(current, message);
      });
    };
    const fail = (message: string, keepColor = false) => {
      if (!keepColor || !pending || !("rgbOnly" in pending)) clearPending();
      if (compact) watch();
      else {
        window.clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      setState(current => {
        if (!valid) return current;
        // Drop geometry immediately on TF loss. A still-fresh color plane may
        // remain visible until its existing timer fires, never as a new sample.
        const image = current.rgbOnly?.image ?? current.cloud?.rgbPreview;
        const expiresAt = displayDeadline(current);
        const rgbOnly = keepColor && image && performance.now() < expiresAt
          ? { image, subscriptionId: token, expiresAt, reason: message } : undefined;
        return { ...current, cloud: null, rgbOnly, expiresAt: undefined, stale: true,
          tfOk: false, tfError: message, waitingReason: undefined, fps: rgbOnly ? current.fps : 0 };
      });
    };
    const draw = () => {
      raf = null;
      const frame = pending;
      pending = null;
      if (!valid || !frame) return;
      if (performance.now() >= frame.expiresAt) { waiting(EXPIRED); return; }
      if ("rgbOnly" in frame) {
        reason = frame.rgbOnly.reason;
        watch();
        const fps = rate(performance.now(), frame.expiresAt);
        setState(current => valid ? { ...current, cloud: null, rgbOnly: frame.rgbOnly, fps,
          expiresAt: undefined, tfOk: false, tfError: "", stale: true, waitingReason: frame.rgbOnly.reason } : current);
      } else {
        const previous = latest.current;
        const next = applyRgbdFrameToSession(previous, previous.sessionId, frame.meta, frame.payload, frame.at, ai);
        if (!next.cloud) { fail(next.tfError); return; }
        if (performance.now() >= frame.expiresAt) { waiting(EXPIRED); return; }
        if (reported) terminalPublish({ source: "Camera", level: "info", message: "RGBD 预览已恢复，已收到有效点云" });
        reported = false;
        lastGood = performance.now();
        reason = "最近有效帧后尚无新帧";
        watch();
        const fps = rate(lastGood, frame.expiresAt);
        setState(current => valid ? { ...current, cloud: next.cloud, rgbOnly: undefined, lastFrameAt: frame.at, fps,
          expiresAt: frame.expiresAt, tfOk: true, tfError: "", waitingReason: undefined, stale: false } : current);
      }
      if (frame.stamp !== null) last = { stamp: frame.stamp, expiresAt: frame.expiresAt, colorOnly: "rgbOnly" in frame };
      // A pending RAF must never extend the deadline of the currently displayed frame.
      window.clearTimeout(expiry);
      expiry = window.setTimeout(() => {
        if (valid) setState(current => expireRgbdSession(current, performance.now()));
      }, Math.ceil(frame.expiresAt - performance.now()));
    };
    const schedule = (frame: Pending) => {
      if (performance.now() >= frame.expiresAt) { waiting(EXPIRED); return; }
      // A delayed fallback must not displace or renew the same/newer complete
      // group. A complete group can upgrade the same color capture.
      const newest = pending?.stamp ?? last?.stamp;
      if (newest != null && frame.stamp !== null) {
        const upgrade = "meta" in frame && (pending ? "rgbOnly" in pending : last?.colorOnly);
        if (frame.stamp === newest && !upgrade) return;
        // The source clock can restart in a different epoch. Re-anchor only
        // once no newer live or pending image can be displaced.
        if (frame.stamp < newest && (pending || (last && performance.now() < last.expiresAt))) return;
      }
      // Only an admitted capture can reset the transport watchdog. Do not
      // change the display deadline or let a pending image authorize motion.
      if (compact) lastInput = performance.now();
      pending = frame;
      if (raf === null) raf = window.requestAnimationFrame(draw);
    };
    watch();
    const stop = bridge.onMessage((message: BridgeEnvelope) => {
      if (!valid) return;
      if (message.op === "disconnected") {
        clearPending();
        window.clearTimeout(expiry);
        window.clearTimeout(stallTimer);
        valid = false;
        setState(resetRgbdSession);
        return;
      }
      if (message.op === "error" && message.request_id === token) { fail(String(message.message || message.error || "RGBD 订阅失败")); return; }
      if (message.op !== "rgbd_frame") return;
      if ((strictToken && message.subscription_id !== token) ||
          (message.subscription_id !== undefined && message.subscription_id !== token)) return;
      // Legacy Bridge frames have no token. Respect interest and reject different
      // configurations, while documenting that same-config late packets lack a strong lease ID.
      for (const [field, expected] of [["rgb_topic", profile.rgbdRgbTopic], ["depth_topic", profile.rgbdDepthTopic],
        ["camera_info_topic", profile.rgbdCameraInfoTopic], ["target_frame", profile.rgbdTargetFrame]] as const) {
        if (message[field] !== undefined && message[field] !== expected) return;
      }
      try {
        const at = bridgeReceivedAt(message);
        if (message.rgb_only !== undefined && message.rgb_only !== false) {
          if (!ai) return;
          const preview = readRgbOnly(message, profile, token);
          if (!preview) return;
          const expiresAt = at + RGBD_FRAME_TTL_MS - preview.age;
          schedule({ at, expiresAt, stamp: preview.stamp, rgbOnly: {
            image: preview.image, subscriptionId: token, reason: preview.reason, expiresAt,
          } });
          return;
        }
        if (message.tf_ok !== false) {
          const source = message.frame_age_ms;
          sourceAgeMs = typeof source === "number" && Number.isFinite(source) ? source : undefined;
          desktopDelayMs = performance.now() - at;
          if (sourceAgeMs !== undefined && sourceAgeMs >= RGBD_FRAME_TTL_MS) { waiting(EXPIRED); return; }
        }
        let meta = parseRgbdFrameMeta(message);
        // A legacy box ID has no ROS capture identity and cannot represent a
        // Runtime target. Keep the cloud and any explicit no-box error.
        if (runtime && !detectObjects) meta = { ...meta, objects: undefined };
        else if (detectObjects && (meta.objects === undefined ||
            (runtime && message.objects?.status !== "error" && !message.objects?.runtime))) {
          meta = { ...meta, objects: null };
        }
        if (!meta.tf_ok) {
          const error = meta.error || meta.tf_error || "TF 查询失败";
          if (error === PAIR_UNAVAILABLE || error === STALE_STAMP) waiting(error);
          else fail(error, ai);
          return;
        }
        const expiresAt = at + RGBD_FRAME_TTL_MS - (meta.frame_age_ms ?? 0);
        schedule({ meta, payload: message.rgbd_payload ?? new Uint8Array(), at, expiresAt,
          stamp: ai ? rgbCaptureStamp(meta.rgb.header) : null });
      } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    });
    bridge.send({ op: "subscribe_rgbd", subscription_id: token, request_id: token,
      ...(ai ? { rgb_fallback: true } : {}),
      ...(detectObjects ? { detect_objects: true } : {}),
      rgb_topic: profile.rgbdRgbTopic, depth_topic: profile.rgbdDepthTopic,
      camera_info_topic: profile.rgbdCameraInfoTopic, target_frame: profile.rgbdTargetFrame,
      max_width: profile.rgbdMaxWidth, max_height: profile.rgbdMaxHeight, max_fps: profile.rgbdMaxFps });
    return () => {
      const release = valid;
      valid = false;
      if (fallbackFrame !== null) window.cancelAnimationFrame(fallbackFrame);
      stop();
      clearPending();
      window.clearTimeout(expiry);
      window.clearTimeout(stallTimer);
      if (release) bridge.send({ op: "unsubscribe_rgbd" });
    };
  }, [bridge, active, connected, key, strictToken]);
  return [state, setState] as const;
}

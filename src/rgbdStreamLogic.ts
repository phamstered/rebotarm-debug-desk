import { useEffect, useRef, useState } from "react";
import { terminalPublish } from "./terminalLogLogic";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import type { BridgeClient } from "./bridge";
import { defaultProfile, type BridgeEnvelope, type ConnectionProfile } from "./types";
import {
  applyRgbdFrameToSession, createRgbdSessionState, parseRgbdFrameMeta,
  resetRgbdSession, type RgbdSessionState, type RgbdFrameMeta,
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

function waitForFrame(state: RgbdSessionState, reason: string): RgbdSessionState {
  if (state.stale && state.waitingReason === reason && !state.tfError) return state;
  return { ...state, cloud: null, stale: true, tfError: "", waitingReason: reason };
}

function cloudDeadline(state: RgbdSessionState): number {
  return state.expiresAt ?? state.lastFrameAt + RGBD_FRAME_TTL_MS;
}

export function expireRgbdSession(state: RgbdSessionState, nowMs: number): RgbdSessionState {
  if (!state.cloud || nowMs < cloudDeadline(state)) return state;
  return waitForFrame(state, EXPIRED);
}

/** Each effect owns one subscription lease, one complete pending frame and one
 * receive-time expiry. Cancellation cannot apply an old RAF update to a new lease. */
export function useRgbdStream(
  bridge: Pick<BridgeClient, "send" | "onMessage">,
  active: boolean,
  connected: boolean,
  profile: ConnectionProfile,
  strictToken: boolean,
  connectionKey: string,
  detectObjects = false,
  runtime = false,
) {
  const [state, setState] = useState(() => createRgbdSessionState());
  const latest = useRef(state);
  latest.current = state;
  const key = JSON.stringify([connectionKey, profile.rgbdRgbTopic, profile.rgbdDepthTopic,
    profile.rgbdCameraInfoTopic, profile.rgbdTargetFrame, profile.rgbdMaxWidth,
    profile.rgbdMaxHeight, profile.rgbdMaxFps, detectObjects, runtime]);
  useEffect(() => {
    setState(resetRgbdSession);
    if (!active || !connected) return;
    const token = crypto.randomUUID();
    setState(current=>({...current,subscriptionId:token}));
    let valid = true, raf: number | null = null, expiry: number | undefined;
    let pending: { meta: RgbdFrameMeta; payload: Uint8Array; at: number; expiresAt: number } | null = null;
    const clearPending = () => {
      pending = null;
      if (raf !== null) window.cancelAnimationFrame(raf);
      raf = null;
    };
    // A slow configured frame rate still expires its cloud at 500 ms. Diagnose a
    // sustained outage separately, allowing two configured frame periods.
    const stallMs = profile.rgbdMaxFps > 0 ? Math.max(2000, 2000 / profile.rgbdMaxFps) : 2000;
    let lastGood = performance.now();
    let stallTimer: number | undefined;
    let reported = false;
    let reason = "尚未收到可显示帧";
    let sourceAgeMs: number | undefined;
    let desktopDelayMs: number | undefined;
    const watch = () => {
      if (stallTimer !== undefined || reported) return;
      const check = () => {
        stallTimer = undefined;
        if (!valid) return;
        const elapsed = performance.now() - lastGood;
        if (elapsed < stallMs) {
          stallTimer = window.setTimeout(check, Math.ceil(stallMs - elapsed));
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
        if (!valid || (current.cloud && now < cloudDeadline(current))) return current;
        return waitForFrame(current, message);
      });
    };
    const fail = (message: string) => {
      clearPending();
      window.clearTimeout(stallTimer);
      stallTimer = undefined;
      setState((current) => valid ? { ...current, cloud: null, stale: true, tfOk: false, tfError: message, waitingReason: undefined } : current);
    };
    watch();
    const stop = bridge.onMessage((message: BridgeEnvelope) => {
      if (!valid) return;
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
          else fail(error);
          return;
        }
        const expiresAt = at + RGBD_FRAME_TTL_MS - (meta.frame_age_ms ?? 0);
        if (performance.now() >= expiresAt) { waiting(EXPIRED); return; }
        pending = { meta, payload: message.rgbd_payload ?? new Uint8Array(), at, expiresAt };
        if (raf !== null) return;
        raf = window.requestAnimationFrame(() => {
          raf = null;
          const frame = pending;
          pending = null;
          if (!valid || !frame) return;
          if (performance.now() >= frame.expiresAt) { waiting(EXPIRED); return; }
          const previous = latest.current;
          const next = applyRgbdFrameToSession(previous, previous.sessionId, frame.meta, frame.payload, frame.at);
          if (!next.cloud) { fail(next.tfError); return; }
          if (performance.now() >= frame.expiresAt) { waiting(EXPIRED); return; }
          if (reported) terminalPublish({ source: "Camera", level: "info", message: "RGBD 预览已恢复，已收到有效点云" });
          reported = false;
          lastGood = performance.now();
          reason = "最近有效帧后尚无新帧";
          watch();
          setState(current => valid ? { ...current, cloud: next.cloud, lastFrameAt: frame.at, fps: next.fps,
            expiresAt: frame.expiresAt, tfOk: true, tfError: "", waitingReason: undefined, stale: false } : current);
          // A pending RAF must never extend the deadline of the currently displayed cloud.
          window.clearTimeout(expiry);
          expiry = window.setTimeout(() => {
            if (valid) setState(current => expireRgbdSession(current, performance.now()));
          }, Math.ceil(frame.expiresAt - performance.now()));
        });
      } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    });
    bridge.send({ op: "subscribe_rgbd", subscription_id: token, request_id: token,
      ...(detectObjects ? { detect_objects: true } : {}),
      rgb_topic: profile.rgbdRgbTopic, depth_topic: profile.rgbdDepthTopic,
      camera_info_topic: profile.rgbdCameraInfoTopic, target_frame: profile.rgbdTargetFrame,
      max_width: profile.rgbdMaxWidth, max_height: profile.rgbdMaxHeight, max_fps: profile.rgbdMaxFps });
    return () => {
      valid = false;
      stop();
      clearPending();
      window.clearTimeout(expiry);
      window.clearTimeout(stallTimer);
      bridge.send({ op: "unsubscribe_rgbd" });
    };
  }, [bridge, active, connected, key, strictToken]);
  return [state, setState] as const;
}

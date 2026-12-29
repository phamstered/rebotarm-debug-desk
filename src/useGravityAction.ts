import { useEffect, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import type { BridgeEnvelope } from "./types";
import {
  buildGravityIdCancelPayload, buildGravityIdSendGoalPayload, parseGravityIdFeedback, parseGravityIdResult,
  PHASE_CAPTURING, type GravityIdFeedback, type GravityDriveConfirmation, type GravityIdGoalForm, type GravityIdResult,
} from "./gravityIdentificationLogic";

type Status = "offline" | "checking" | "unavailable" | "ready" | "submitting" | "executing"
  | "canceling" | "awaiting_stop" | "uncertain" | "succeeded" | "failed" | "canceled";

type Session = {
  status: Status;
  id?: string;
  connectionKey?: string;
  requestId?: string;
  resultId?: string;
  restored?: boolean;
  // Remember a confirmed cancellation/stop while reconnecting to the owner.
  cancelAccepted?: boolean;
  awaitingStop?: boolean;
  pending?: "query" | "cancel";
  mask?: number;
  expectedProfile?: number;
  feedback?: GravityIdFeedback;
  capture?: GravityIdFeedback;
  result?: GravityIdResult;
  error?: string;
};

const reasonText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

function stopPhase(task: Session) {
  return task.awaitingStop ? "awaiting_stop" : task.cancelAccepted ? "canceling" : undefined;
}

// Keep disabled buttons and synchronous guards in agreement, even for two
// invocations in the same React batch. Cancellation may preempt a read.
function actions(task: Session, connected: boolean, connectionKey?: string) {
  const online = connected && task.status !== "offline" && task.connectionKey === connectionKey;
  return {
    available: online && !task.id && !task.pending && task.status !== "checking" && task.status !== "unavailable",
    canQuery: online && !task.pending && task.status !== "submitting" && (!!task.id || task.status === "unavailable"),
    canAbort: online && !!task.id && task.pending !== "cancel" && !task.cancelAccepted,
  };
}

export function useGravityAction(bridge: BridgeClient, connected: boolean, startBlocked: string, connectionKey?: string, wideSupported = false) {
  const [armed, setArmedState] = useState(false);
  const armedRef = useRef(false);
  function setArmed(value: boolean) {
    armedRef.current = value;
    setArmedState(value);
  }
  const [state, setState] = useState<Session>({ status: "offline" });
  useEffect(() => { if (startBlocked) setArmed(false); }, [startBlocked]);
  // A result or cancellation may arrive before the start promise settles, even
  // in the same React batch. Keep command ownership synchronous at the boundary.
  const current = useRef(state);
  const version = useRef(0);
  function replace(next: Session) {
    current.current = next;
    setState(next);
  }
  function patch(change: Partial<Session>) {
    replace({ ...current.current, ...change });
  }

  function finish(message: BridgeEnvelope) {
    const task = current.current;
    const phase = message.task_phase;
    if (!task.id || message.op !== "gravity_id_result" || message.command_id !== task.id ||
        message.terminal !== true || (phase !== "succeeded" && phase !== "failed" && phase !== "canceled")) return false;
    const result = parseGravityIdResult(message, task.mask);
    if (!result || result.success !== (phase === "succeeded") ||
        (result.success && task.expectedProfile !== undefined && result.profile !== task.expectedProfile)) {
      patch({ error: "终态字段无效，请核验原任务" });
      return false;
    }
    ++version.current;
    replace({ status: phase, connectionKey, resultId: task.id, result, mask: task.mask, feedback: task.feedback, capture: task.capture });
    return true;
  }

  function disconnect() {
    ++version.current;
    setArmed(false);
    const { id, mask, restored, expectedProfile, connectionKey: owner, cancelAccepted, awaitingStop } = current.current;
    replace(id ? { status: "offline", id, mask, restored, expectedProfile, connectionKey: owner, cancelAccepted, awaitingStop } : { status: "offline" });
  }

  async function checkStatus(initial = false) {
    if (!connected || (!initial && !actions(current.current, connected, connectionKey).canQuery)) return;
    const id = current.current.id;
    if (id && current.current.connectionKey !== connectionKey) {
      patch({ error: "请连接原机器人核验停稳，当前连接无法中止该任务" });
      return;
    }
    const op = id ? "gravity_id_task_status" : "gravity_id_status";
    const turn = ++version.current;
    setArmed(false);
    if (id) {
      const status = current.current.status === "offline" ? stopPhase(current.current) ?? "uncertain" : current.current.status;
      patch({ pending: "query", error: "", status });
    } else replace({ status: "checking", connectionKey, pending: "query" });
    try {
      const reply = await bridge.request(id ? { op, command_id: id } : { op });
      if (turn !== version.current) return;
      if (reply.op !== op || typeof reply.busy !== "boolean") throw new Error("任务状态响应无效");
      if (!id && !reply.busy) {
        if ((reply.command_id !== undefined && reply.command_id !== "") || reply.result != null ||
            (reply.known !== undefined && reply.known !== false) ||
            (reply.terminal !== undefined && reply.terminal !== false) ||
            (reply.status !== undefined && reply.status !== "unknown" && reply.status !== "idle")) {
          throw new Error("任务状态字段冲突，请重新核验");
        }
        replace({ status: "ready", connectionKey });
        return;
      }
      if (id && (reply.known !== true || reply.command_id !== id)) throw new Error("未查到原编号，停止仍未确认");
      if (id && reply.terminal === true && !reply.busy) {
        const result = reply.result;
        if (result && result.task_phase === reply.status && finish(result)) return;
        throw new Error("终态与原任务不匹配，停止仍未确认");
      }
      if (!reply.busy || reply.terminal === true || reply.known === false ||
          typeof reply.command_id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(reply.command_id)) {
        throw new Error("缺少有效的重力任务编号或停止确认");
      }
      const awaitingStop = current.current.awaitingStop || reply.status === "awaiting_stop";
      const cancelAccepted = current.current.cancelAccepted || reply.status === "canceling";
      patch({ id: reply.command_id, connectionKey, awaitingStop, cancelAccepted,
        status: awaitingStop ? "awaiting_stop" : cancelAccepted ? "canceling" : "executing",
        pending: undefined, requestId: undefined, restored: !id || current.current.restored });
    } catch (reason) {
      if (turn === version.current) patch({ status: id ? stopPhase(current.current) ?? "uncertain" : "unavailable",
        pending: undefined, error: reasonText(reason) });
    }
  }

  useEffect(() => {
    disconnect();
    if (!connected) return;
    let active = true;
    const unsubscribe = bridge.onMessage(message => {
      if (!active) return;
      if (message.op === "disconnected") { disconnect(); return; }
      const task = current.current;
      if (!task.id || task.status === "offline" || task.connectionKey !== connectionKey) return;
      // NativeBridgeTransport emits a correlated Bridge rejection before rejecting
      // the promise. A transport exception alone does not establish rejection.
      if (message.op === "error" && task.requestId && message.request_id === task.requestId &&
          typeof message.message === "string" && (!message.command_id || message.command_id === task.id)) {
        ++version.current;
        replace({ status: "failed", connectionKey, error: message.message || "重力辨识未受理" });
        return;
      }
      if (message.command_id !== task.id) return;
      if (message.op === "gravity_id_result") finish(message);
      if (message.op === "gravity_id_status" && message.status === "awaiting_stop") {
        patch({ status: "awaiting_stop", awaitingStop: true, requestId: undefined, error: "" });
      }
      if (message.op === "gravity_id_feedback" && task.status !== "awaiting_stop") {
        const feedback = parseGravityIdFeedback(message);
        if (!feedback) { patch({ error: "收到无效反馈，已忽略该帧" }); return; }
        if (!feedback.activeJointMask || (task.mask && task.mask !== feedback.activeJointMask)) {
          patch({ mask: 0, error: "反馈关节与目标不一致，已禁止导出" });
          return;
        }
        patch({
          feedback, mask: task.mask ?? feedback.activeJointMask, requestId: undefined,
          capture: feedback.phase === PHASE_CAPTURING && feedback.message !== "capturing window" ? feedback : task.capture,
          status: task.status === "submitting" ? "executing" : task.status,
        });
      }
    });
    void checkStatus(true);
    return () => { active = false; ++version.current; unsubscribe(); };
  }, [bridge, connected, connectionKey]);

  async function start(form: GravityIdGoalForm, widePreview?: string, managedStart?: string, drive?: GravityDriveConfirmation) {
    const task = current.current;
    if (startBlocked || !armedRef.current || !actions(task, connected, connectionKey).available) return;
    if (drive && (!managedStart || !drive.gravity_drive_identity ||
        (widePreview !== undefined && drive.gravity_route === "managed_mit_measured_v1"))) {
      patch({ error: "驱动、起点或行程已变化，请重新确认" });
      return;
    }
    const expectedProfile = drive?.gravity_route === "managed_pos_vel_v1" ? (widePreview ? 8 : 7) : drive ? 6 : undefined;
    const id = crypto.randomUUID();
    const built = buildGravityIdSendGoalPayload(form, "ARMED", crypto.randomUUID(), id, wideSupported);
    if (!built.ok) { patch({ error: built.error }); return; }
    if (widePreview !== undefined && (!wideSupported || !widePreview || !(form.maxVelocityRadS >= .001 && form.maxVelocityRadS <= .15))) {
      patch({ error: "大行程限位或换姿速度无效" });
      return;
    }
    setArmed(false);
    const turn = ++version.current;
    replace({ status: "submitting", id, connectionKey, requestId: built.payload.request_id, mask: form.jointMask, expectedProfile });
    try {
      const reply = await bridge.request({
        ...built.payload,
        ...(widePreview === undefined ? {} : { range_confirmation: "URDF_90", range_preview: widePreview }),
        ...(managedStart === undefined ? {} : { ...(drive ?? { gravity_route: "managed_mit_v1" as const }), managed_start_urad: managedStart }),
      });
      if (current.current.id !== id || current.current.status === "offline" || current.current.connectionKey !== connectionKey) return;
      if (reply.op === "gravity_id_send_goal_ack" && reply.command_id === id && reply.accepted === false &&
          current.current.requestId === built.payload.request_id) {
        ++version.current;
        replace({ status: "failed", connectionKey, error: typeof reply.message === "string" && reply.message ? reply.message : "重力辨识未受理" });
        return;
      }
      if (version.current !== turn || current.current.status !== "submitting") return;
      if (reply.op !== "gravity_id_send_goal_ack" || reply.command_id !== id || reply.accepted !== true) {
        throw new Error(reply.message || "受理响应无效，请核验原任务");
      }
      patch({ status: "executing", requestId: undefined });
    } catch (reason) {
      if (version.current === turn && current.current.status === "submitting") {
        patch({ status: "uncertain", error: reasonText(reason) });
      }
    }
  }

  async function abort() {
    const { id } = current.current;
    if (!id || !actions(current.current, connected, connectionKey).canAbort) return;
    const turn = ++version.current;
    patch({ pending: "cancel", error: "" });
    try {
      const reply = await bridge.request(buildGravityIdCancelPayload(crypto.randomUUID(), id));
      if (turn !== version.current) return;
      if (reply.op !== "gravity_id_cancel_ack" || reply.command_id !== id || reply.accepted !== true) {
        throw new Error("未确认取消受理，请核验原任务");
      }
      patch({ status: current.current.awaitingStop ? "awaiting_stop" : "canceling",
        cancelAccepted: true, pending: undefined, requestId: undefined });
    } catch (reason) {
      if (turn === version.current) patch({ status: stopPhase(current.current) ?? "uncertain",
        pending: undefined, error: reasonText(reason) });
    }
  }

  return { state, armed, setArmed, start, abort, query: () => checkStatus(), ...actions(state, connected, connectionKey) };
}

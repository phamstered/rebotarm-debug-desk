import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { BridgeClient } from "./bridge";
import type { BridgeEnvelope, NativeTaskSnapshot } from "./types";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import { MAX_SAMPLES, readArmSample, sweepOutcome, type Dataset } from "./identificationDataLogic";
import type { IdentificationSample } from "./identificationFitLogic";

type Capture = {
  samples: IdentificationSample[];
  model?: (position: number[]) => number[];
  started: number;
  id?: string;
  connectionKey?: string;
  retryAt?: number;
  queryAt: number;
  stopping?: boolean;
  interrupted?: string;
};
export type CaptureInputs = {
  bridge: BridgeClient;
  connected: boolean;
  topic: string;
  blocked: string;
  urdf: string;
  connectionKey?: string;
};

export function useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey }: CaptureInputs) {
  const session = useRef<Capture | null>(null);
  const [dataset, setDataset] = useState<Dataset | null>(null);
  const [notice, setNotice] = useState("");
  const [progress, setProgress] = useState<{ count: number; duration: number; id?: string }>();
  const [feedback, setFeedback] = useState("等待六轴反馈");
  const latest = useRef<{ sample: IdentificationSample; at: number } | undefined>(undefined);
  const modelXml = useRef("");
  const check = useRef("");
  check.current = blocked;

  function finish(run: Capture, reason = "", discard = false) {
    if (session.current !== run) return;
    session.current = null;
    setProgress(undefined);
    if (!discard && run.samples.length) {
      setDataset({ source: "live", label: run.id ? "自动往返" : "在线采样", samples: run.samples });
    }
    setNotice(reason || (run.samples.length ? "采样完成，已按关节重新拟合" : "没有可用样本"));
  }

  async function cancel(reason = "用户中止") {
    const run = session.current;
    if (!run || run.stopping) return;
    if (!run.id) { finish(run, reason + "，已丢弃中断的样本", true); return; }
    run.interrupted = reason;
    run.stopping = true;
    setNotice(`${reason}，正在请求停止并等待核验`);
    try {
      const task = await invoke<NativeTaskSnapshot | null>("native_task_snapshot");
      if (session.current !== run) return;
      if (task?.kind !== "trajectory" || task.command_id !== run.id) throw new Error("原生任务尚未匹配，将自动重试取消");
      await invoke("native_trajectory_cancel", { id: task.id, commandId: run.id });
    } catch (error) {
      if (session.current !== run) return;
      run.stopping = false;
      run.retryAt = performance.now() + 450;
      setNotice(`停止未确认，${String(error)}`);
    }
  }

  function terminal(message: BridgeEnvelope) {
    const run = session.current;
    if (!run?.id) return;
    const outcome = sweepOutcome(message, run.id);
    if (!outcome) return;
    if (outcome === "failed") finish(run, message.message || "轨迹未发布", true);
    else if (outcome === "canceled" || run.interrupted) {
      finish(run, `已核验停止，未采用本次样本（${run.interrupted || "自动往返取消"}）`, true);
    } else if (check.current || !run.samples.length || !latest.current || performance.now() - latest.current.at > 500) {
      finish(run, "已核验停止，" + (check.current || "缺少有效反馈") + "，未采用本次样本", true);
    } else finish(run, "已回到起点并核验停稳，已按实测速度配对");
  }

  function reset() {
    latest.current = undefined;
    setFeedback("等待六轴反馈");
    setDataset(current => current?.source === "live" ? null : current);
    const run = session.current;
    if (run?.id) {
      run.samples = [];
      run.interrupted = "连接中断";
      setNotice("连接中断，原生任务正在核验停机");
    } else {
      session.current = null;
      setProgress(undefined);
      setNotice("");
    }
  }

  useEffect(() => {
    reset();
    if (!connected) return;
    let issue = "";
    let active = true;
    let querying = false;
    // An event can arrive while the page is disconnected. Only a correlated
    // terminal with the same evidence as the live event can close this run.
    async function reconcile(run: Capture) {
      querying = true;
      try {
        const reply = await bridge.request({ op: "trajectory_task_status", command_id: run.id });
        if (!active || session.current !== run || reply.op !== "trajectory_task_status" ||
            reply.command_id !== run.id || reply.known !== true || reply.terminal !== true ||
            reply.busy !== false || reply.result?.op !== "trajectory_task_state" ||
            reply.task_phase !== reply.result.task_phase) return;
        terminal(reply.result);
      } catch {
        // Keep the original task locked until the native owner or Bridge supplies proof.
      } finally { querying = false; }
    }
    const update = () => {
      const run = session.current;
      const last = latest.current;
      const now = performance.now();
      const error = issue || (!last ? "等待六轴反馈" : now - last.at > 500 ? "六轴反馈已过期" : "");
      setFeedback(error);
      if (!run) return;
      if (run.connectionKey !== connectionKey) {
        setNotice("请连接原机器人以核验停止");
        return;
      }
      if (run.interrupted && !run.stopping && now >= (run.retryAt ?? 0)) void cancel(run.interrupted);
      if (run.id && !querying && now >= run.queryAt) {
        run.queryAt = now + 1000;
        void reconcile(run);
      }
      if (!run.interrupted && (check.current || error)) {
        void cancel(check.current || error);
        return;
      }
      const rows = run.samples;
      setProgress({ id: run.id, count: rows.length, duration: (rows.at(-1)?.timeS ?? 0) - (rows[0]?.timeS ?? 0) });
    };
    const stop = bridge.onMessage(message => {
      if (message.op === "disconnected") { reset(); return; }
      if (message.op === "trajectory_task_state") {
        if (session.current?.connectionKey === connectionKey) terminal(message);
        return;
      }
      if (message.op !== "topic_message" || message.topic !== topic) return;
      const run = session.current;
      try {
        const sample = readArmSample(message.data);
        const now = performance.now();
        const at = bridgeReceivedAt(message, now);
        if (now - at > 500) throw new Error("反馈在接收队列中已过期");
        if (latest.current && sample.timeS <= latest.current.sample.timeS) {
          if (sample.timeS === latest.current.sample.timeS) return;
          throw new Error("关节源时间倒退，请重新采样");
        }
        latest.current = { sample, at };
        issue = "";
        if (!run || run.interrupted || at < run.started) return;
        if (check.current) { void cancel(check.current); return; }
        const last = run.samples.at(-1);
        if (last && sample.timeS - last.timeS < .019999) return;
        if (run.model) sample.gravity = run.model(sample.position);
        run.samples.push(sample);
        if (run.samples.length >= MAX_SAMPLES) {
          if (run.id) void cancel("已达采样上限");
          else finish(run, "已达采样上限，已停止并重新拟合");
        }
      } catch (error) {
        latest.current = undefined;
        issue = error instanceof Error ? error.message : String(error);
        if (run && !run.interrupted) void cancel(issue);
      }
    });
    const timer = window.setInterval(update, 150);
    return () => { active = false; stop(); clearInterval(timer); };
  }, [bridge, connected, topic, connectionKey]);

  // A changed model invalidates a static run even if the next frame is delayed.
  useEffect(() => {
    if (session.current?.model && modelXml.current !== urdf) void cancel("URDF 已变化");
  }, [urdf]);

  function start(model?: Capture["model"], axis?: string) {
    const last = latest.current;
    if (session.current || !connected || blocked || !last || performance.now() - last.at > 500) {
      setNotice(blocked || "无法开始，请检查新鲜反馈与任务状态");
      return;
    }
    if (axis && (!nativeDesktop() || last.sample.velocity.some(v => Math.abs(v) > .02))) {
      setNotice("自动往返需要原生桌面，且六轴须停稳");
      return;
    }
    const run: Capture = { samples: [], started: performance.now(), connectionKey, queryAt: performance.now() + 1000, model, id: axis ? crypto.randomUUID() : undefined };
    session.current = run;
    modelXml.current = urdf;
    setProgress({ count: 0, duration: 0, id: run.id });
    setNotice(run.id ? "等待 Jetson 核验并发布轨迹" : "正在记录实测反馈");
    if (!run.id) return;
    void bridge.request({ op: "trajectory_command", command_id: run.id, friction_joint: axis, confirmation: "ARMED" })
      .then(reply => {
        if (session.current !== run) return;
        terminal(reply);
        if (session.current !== run) return;
        if (run.interrupted) { void cancel(run.interrupted); return; }
        if (reply.op === "trajectory_command_ack" && reply.accepted === true && reply.command_id === run.id) {
          setNotice("轨迹已发布，等待往返完成与停稳证据");
        } else void cancel("未收到匹配的轨迹回执");
      }).catch(error => {
        if (session.current === run && !run.interrupted) void cancel(`受理结果未知，${String(error)}`);
      });
  }

  return { start, cancel, stop: () => {
    const run = session.current;
    if (run && !run.id) {
      if (check.current || !latest.current || performance.now() - latest.current.at > 500) void cancel(check.current || "六轴反馈已过期");
      else finish(run);
    }
  }, progress, dataset, setDataset, notice, setNotice, feedback };
}

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { armLimits, buildWideRange, matchesSweep, smallSweep, sweepFitsCapture, wideStartIssue, type SweepPlan } from "./identificationRangeLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";
import type { BridgeClient } from "./bridge";
import type { BridgeEnvelope, NativeTaskSnapshot } from "./types";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import { MAX_SAMPLES, MAX_WIDE_SAMPLES, readArmSample, sweepOutcome, type Dataset } from "./identificationDataLogic";
import type { IdentificationSample } from "./identificationFitLogic";

type Phase = "passive" | "submitting" | "running" | "canceling" | "retrying" | "awaiting_stop" | "offline";
type Capture = {
  samples: IdentificationSample[];
  wide: boolean;
  small?: SweepPlan;
  model?: (position: number[]) => number[];
  started: number;
  id?: string;
  connectionKey?: string;
  phase: Phase;
  retryAt?: number;
  queryAt: number;
  interrupted?: string;
};
type FileTask = "import" | "samples" | "report";
export type CaptureInputs = {
  bridge: BridgeClient;
  connected: boolean;
  topic: string;
  blocked: string;
  urdf: string;
  connectionKey?: string;
};

const moving = (sample: IdentificationSample) => sample.velocity.some(v => Math.abs(v) > .02);

function snapshot(run: Capture) {
  const rows = run.samples;
  const end = rows.at(-1)?.timeS ?? 0;
  return {
    id: run.id, wide: run.wide, small: run.small, phase: run.phase, count: rows.length, duration: end - (rows[0]?.timeS ?? 0),
    recent: rows.slice(-301).filter(row => end - row.timeS <= 6),
  };
}

export function useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey }: CaptureInputs) {
  const session = useRef<Capture | null>(null);
  const epoch = useRef(0);
  const disconnected = useRef(false);
  const file = useRef<FileTask | null>(null);
  const [fileTask, setFileTask] = useState<FileTask | null>(null);
  const [dataset, setDataset] = useState<Dataset | null>(null);
  // Only the most recent completed three-speed capture of each arm joint.
  // Keep the original rows separate so no report ever merges multiple runs.
  const [tripleHistory, setTripleHistory] = useState<Partial<Record<number, Dataset>>>({});
  const [previous, setPrevious] = useState(false);
  const [notice, setNotice] = useState("");
  const [progress, setProgress] = useState<ReturnType<typeof snapshot>>();
  const [feedback, setFeedback] = useState("等待六轴反馈");
  const [positions, setPositions] = useState<number[]>();
  const [inMotion, setInMotion] = useState(false);
  const latest = useRef<{ sample: IdentificationSample; at: number } | undefined>(undefined);
  const modelXml = useRef("");
  const check = useRef("");
  check.current = blocked;

  function show(run: Capture, phase: Phase, message: string) {
    run.phase = phase;
    setProgress(snapshot(run));
    setNotice(message);
  }

  function replaceDataset(data: Dataset | null, message: string) {
    if (session.current || file.current) return;
    if (!data) setTripleHistory({});
    setPrevious(false);
    setDataset(data);
    setNotice(message);
  }

  // Claim the operation before the first await. A stale dialog must never unlock
  // the current connection's operation or replace its data.
  async function fileOperation(task: FileTask, operation: () => Promise<{ data?: Dataset; message: string }>) {
    if (session.current || file.current) return;
    const turn = epoch.current;
    file.current = task;
    setFileTask(task);
    setNotice("");
    try {
      const { data, message } = await operation();
      if (turn !== epoch.current) return;
      if (data) { setDataset(data); setPrevious(false); }
      setNotice(message);
    } catch (error) {
      if (turn === epoch.current) setNotice((task === "import" ? "导入失败，" : "导出失败，") + String(error));
    } finally {
      if (turn === epoch.current) { file.current = null; setFileTask(null); }
    }
  }

  function finish(run: Capture, reason = "", discard = false) {
    if (session.current !== run) return;
    session.current = null;
    setProgress(undefined);
    if (!discard && run.samples.length) {
      const plan = run.small;
      const frictionSweep = plan?.profile ? { axis: plan.axis, profile: plan.profile, startUrad: plan.startUrad } : undefined;
      const data: Dataset = {
        source: "live", samples: run.samples, frictionSweep,
        label: frictionSweep ? `J${frictionSweep.axis + 1} 三档对照` : run.wide ? "大行程往返" : run.id ? "自动往返" : "在线采样",
      };
      if (frictionSweep) setTripleHistory(existing => ({ ...existing, [frictionSweep.axis]: data }));
      replaceDataset(data, reason || "只读采样已结束");
    } else {
      setPrevious(true);
      setNotice(reason || "未收到新样本，本轮未拟合");
    }
  }

  async function cancel(reason = "用户中止") {
    const run = session.current;
    if (!run || run.phase === "canceling" || run.phase === "awaiting_stop" || run.phase === "offline") return;
    if (!run.id) { finish(run, reason + "，已丢弃中断的样本", true); return; }
    const turn = epoch.current;
    const owns = () => turn === epoch.current && session.current === run && run.phase === "canceling";
    run.interrupted = reason;
    show(run, "canceling", reason + "，正在请求停止");
    try {
      const task = await invoke<NativeTaskSnapshot | null>("native_task_snapshot");
      if (!owns()) return;
      if (task?.kind !== "trajectory" || task.command_id !== run.id) throw new Error("原生任务尚未匹配");
      await invoke("native_trajectory_cancel", { id: task.id, commandId: run.id });
      if (owns()) show(run, "awaiting_stop", reason + "，已请求中止，等待原任务结果");
    } catch (error) {
      if (!owns()) return;
      run.retryAt = performance.now() + 450;
      show(run, "retrying", `停止未确认，将自动重试。${String(error)}`);
    }
  }

  function receive(run: Capture, message: BridgeEnvelope) {
    if (!run.id || message.command_id !== run.id || session.current !== run) return;
    const outcome = sweepOutcome(message, run.id);
    if (outcome === "failed") {
      const reason = message.evidence === "jtc_aborted" ? "JTC 中止了轨迹" : "轨迹未执行";
      finish(run, message.message ? `${reason}，${message.message}` : reason, true);
    } else if (outcome === "canceled") {
      const reason = message.evidence === "jtc_canceled" ? "JTC 已取消轨迹" :
        message.evidence === "hold_observed" ? "已核验停止，驱动处于保持状态" : "已核验停止，输出已关闭";
      const detail = message.message || run.interrupted;
      finish(run, `${reason}，未采用本次样本` + (detail ? `（${detail}）` : ""), true);
    } else if (outcome === "succeeded") {
      if (run.small?.profile && message.evidence !== "jtc_succeeded") {
        finish(run, "三档对照缺少 JTC 成功回执，未采用本次样本", true);
        return;
      }
      const problem = run.interrupted || check.current ||
        (!run.samples.length || !latest.current || performance.now() - latest.current.at > 500 ? "缺少有效反馈" : "");
      if (problem) finish(run, `轨迹已完成，${problem}，未采用本次样本`, true);
      else finish(run, "JTC 已完成往返，已记录本轮反馈");
    } else if (message.op === "trajectory_task_state" && message.terminal === false &&
        (message.task_phase === "stopping" || message.task_phase === "uncertain")) {
      run.interrupted ||= "远端停止";
      show(run, "awaiting_stop", message.message || "远端已进入停止流程，等待原任务结果");
    }
  }

  useEffect(() => {
    let active = connected;
    let issue = "";
    let querying = false;

    function reset() {
      ++epoch.current;
      const repeatedDisconnect = !active && disconnected.current;
      disconnected.current = !active;
      file.current = null;
      setFileTask(null);
      latest.current = undefined;
      setFeedback("等待六轴反馈");
      setInMotion(false);
      setPositions(undefined);
      setTripleHistory({});
      setDataset(current => current?.source === "live" ? null : current);
      const run = session.current;
      if (run?.id) {
        run.samples = [];
        run.interrupted = "连接中断";
        run.queryAt = 0;
        if (!active || run.connectionKey !== connectionKey) {
          show(run, "offline", "连接中断，停止未确认。请重连原机器人核验");
        } else {
          show(run, "retrying", "已重连，正在按原任务编号核验停止");
        }
      } else {
        session.current = null;
        setProgress(undefined);
        // A disconnect event can precede the parent changing connected to false.
        if (!repeatedDisconnect) {
          setPrevious(!!run);
          setNotice(run ? "连接中断，已丢弃本轮样本" : "");
        }
      }
    }
    reset();
    if (!connected) return () => { ++epoch.current; };

    // An event can arrive while disconnected. A status reply needs the same
    // command ID, phase and terminal evidence as the corresponding live event.
    async function reconcile(run: Capture) {
      querying = true;
      try {
        const reply = await bridge.request({ op: "trajectory_task_status", command_id: run.id });
        if (!active || session.current !== run || reply.op !== "trajectory_task_status" ||
            reply.command_id !== run.id || reply.known !== true) return;
        if (reply.terminal === true && reply.busy === false && reply.result?.op === "trajectory_task_state" &&
            reply.result.task_phase === reply.task_phase && reply.result.terminal === true) {
          receive(run, reply.result);
        } else if (reply.terminal === false && reply.busy === true) {
          receive(run, { ...reply, op: "trajectory_task_state" });
        }
      } catch {
        // Keep the original task locked until the native owner or Bridge supplies proof.
      } finally { querying = false; }
    }
    const update = () => {
      if (!active) return;
      const run = session.current;
      const last = latest.current;
      const now = performance.now();
      const error = issue || (!last ? "等待六轴反馈" : now - last.at > 500 ? "六轴反馈已过期" : "");
      setFeedback(error);
      setPositions(error ? undefined : last?.sample.position);
      if (!run || run.phase === "offline") return;
      if (run.phase === "retrying" && now >= (run.retryAt ?? 0)) void cancel(run.interrupted);
      if (run.id && !querying && now >= run.queryAt) {
        run.queryAt = now + 1000;
        void reconcile(run);
      }
      if (run.interrupted) return;
      if (check.current || error) { void cancel(check.current || error); return; }
      setProgress(snapshot(run));
    };
    const stop = bridge.onMessage(message => {
      if (!active) return;
      if (message.op === "disconnected") { active = false; reset(); return; }
      const run = session.current;
      if (message.op === "trajectory_task_state") {
        if (run && run.connectionKey === connectionKey) receive(run, message);
        return;
      }
      if (message.op !== "topic_message" || message.topic !== topic) return;
      try {
        const sample = readArmSample(message.data);
        const now = performance.now();
        const at = bridgeReceivedAt(message, now);
        if (now - at > 500) throw new Error("反馈在接收队列中已过期");
        if (latest.current && sample.timeS <= latest.current.sample.timeS) {
          if (sample.timeS === latest.current.sample.timeS) return;
          throw new Error("关节源时间倒退，请重新采样");
        }
        if (!latest.current || moving(latest.current.sample) !== moving(sample)) setInMotion(moving(sample));
        latest.current = { sample, at };
        issue = "";
        if (!run || run.interrupted || at < run.started) return;
        if (check.current) { void cancel(check.current); return; }
        const last = run.samples.at(-1);
        if (last && sample.timeS - last.timeS < .019999) return;
        if (run.model) sample.gravity = run.model(sample.position);
        run.samples.push(sample);
        if (run.samples.length >= (run.wide ? MAX_WIDE_SAMPLES : MAX_SAMPLES)) {
          if (run.id) void cancel("已达采样上限");
          else finish(run, "已达采样上限，已停止并重新拟合");
        }
      } catch (error) {
        latest.current = undefined;
        issue = error instanceof Error ? error.message : String(error);
        setFeedback(issue);
        setPositions(undefined);
        if (run && !run.interrupted) void cancel(issue);
      }
    });
    const timer = window.setInterval(update, 150);
    return () => { active = false; ++epoch.current; stop(); clearInterval(timer); };
  }, [bridge, connected, topic, connectionKey]);

  useEffect(() => {
    setTripleHistory({});
    setDataset(current => current?.source === "live" && current.frictionSweep ? null : current);
    if ((session.current?.model || session.current?.wide || session.current?.small) && modelXml.current !== urdf) void cancel("URDF 已变化");
  }, [urdf]);

  function start(model?: Capture["model"], axis?: string, widePreview?: string, small?: SweepPlan) {
    if (session.current || file.current) return;
    const wide = widePreview !== undefined;
    if (wide && (!axis || !widePreview)) {
      setNotice("大行程缺少测试轴或有效的行程预览");
      return;
    }
    const last = latest.current;
    if (!connected || blocked || !last || performance.now() - last.at > 500) {
      setNotice(blocked || "无法开始，请检查新鲜反馈与任务状态");
      return;
    }
    if (axis && (!nativeDesktop() || moving(last.sample))) {
      setNotice("自动往返需要原生桌面，且六轴须停稳");
      return;
    }
    if (small) {
      const current = smallSweep(armLimits(urdf), small.axis, last.sample.position, !!small.profile);
      if (wide || axis !== ARM_JOINT_NAMES[small.axis] || !matchesSweep(small, current.plan)) {
        setNotice(current.error || "起点或方向与预览不符，本次未发送，请重新确认");
        return;
      }
    }
    if (wide) {
      // The displayed position refreshes at UI cadence. Check the newest source
      // frame again before sending, even when the checkbox is still enabled.
      const index = ARM_JOINT_NAMES.findIndex(name => name === axis);
      const plan = buildWideRange(urdf, index);
      const issue = plan.error || wideStartIssue(plan.ranges, last.sample.position);
      if (issue || plan.preview !== widePreview) {
        setNotice(issue || "行程预览已变化，请重新确认");
        return;
      }
      if (!sweepFitsCapture(plan.ranges[0], last.sample.position[index])) {
        setNotice("预计行程超出采样容量，未发送轨迹");
        return;
      }
    }
    const turn = epoch.current;
    const run: Capture = {
      samples: [], wide, small, started: performance.now(), connectionKey, queryAt: performance.now() + 1000,
      model, id: axis ? crypto.randomUUID() : undefined, phase: axis ? "submitting" : "passive",
    };
    session.current = run;
    modelXml.current = urdf;
    show(run, run.phase, run.id ? "等待 Jetson 核验并提交轨迹" : "正在记录实测反馈，停止后拟合");
    if (!run.id) return;
    void bridge.request({
      op: "trajectory_command", command_id: run.id, friction_joint: axis, confirmation: "ARMED",
      ...(small?.profile ? { friction_profile: small.profile, friction_start_urad: small.startUrad } :
        small && small.direction !== "centered" ?
        { friction_direction: small.direction, friction_start_urad: small.startUrad } : {}),
      ...(wide ? { range_confirmation: "URDF_90", range_preview: widePreview } : {}),
    })
      .then(reply => {
        if (turn !== epoch.current || session.current !== run) return;
        receive(run, reply);
        if (session.current !== run || run.interrupted) return;
        if (reply.op === "trajectory_command_ack" && reply.accepted === true && reply.command_id === run.id) {
          show(run, "running", "轨迹请求已提交，等待 JTC 执行结果");
        } else void cancel("未收到匹配的轨迹回执");
      }).catch(error => {
        if (turn === epoch.current && session.current === run && !run.interrupted) void cancel(`受理结果未知，${String(error)}`);
      });
  }

  const maxSamples = progress?.wide || (!progress && (dataset?.samples.length ?? 0) > MAX_SAMPLES) ? MAX_WIDE_SAMPLES : MAX_SAMPLES;
  function latestStationaryPositions() {
    const last = latest.current;
    if (!connected || !last || performance.now() - last.at > 500 || moving(last.sample)) return;
    return last.sample.position;
  }

  return { start, cancel, positions, latestStationaryPositions, maxSamples, stop: () => {
    const run = session.current;
    if (run && !run.id) {
      if (check.current || !latest.current || performance.now() - latest.current.at > 500) void cancel(check.current || "六轴反馈已过期");
      else finish(run);
    }
  }, progress, dataset, tripleHistory, previous, notice, setNotice, feedback, inMotion, fileTask, fileOperation, replaceDataset };
}

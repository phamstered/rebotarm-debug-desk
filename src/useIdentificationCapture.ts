import { useEffect, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import { StartMonitor, stillSpeed, type StartDiagnosis } from "./identificationStartLogic";
import { MAX_SAMPLES, readTimedArmSample, type Dataset } from "./identificationDataLogic";
import type { Report } from "./identificationActionLogic";
import type { IdentificationSample } from "./identificationFitLogic";

type Capture = {
  samples: IdentificationSample[];
  model?: (position: number[]) => number[];
  started: number;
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
const moving = (s: IdentificationSample) => s.velocity.some((v) => Math.abs(v) > stillSpeed);
function snapshot(run: Capture) {
  const rows = run.samples;
  const end = rows.at(-1)?.timeS ?? 0;
  return {
    count: rows.length,
    duration: end - (rows[0]?.timeS ?? 0),
    recent: rows.slice(-301).filter((row) => end - row.timeS <= 6),
  };
}

// Passive capture cannot submit motion. The Jetson owns all Action sampling,
// independent of WebView delivery rate and dropped render frames.
export function useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey }: CaptureInputs) {
  const session = useRef<Capture | null>(null);
  const epoch = useRef(0);
  const file = useRef<FileTask | null>(null);
  const [fileTask, setFileTask] = useState<FileTask | null>(null);
  const [dataset, setDataset] = useState<Dataset | null>(null);
  const [legacy, setLegacy] = useState<unknown[]>();
  const [previous, setPrevious] = useState(false);
  const [notice, setNotice] = useState("");
  const [progress, setProgress] = useState<ReturnType<typeof snapshot>>();
  const [feedback, setFeedback] = useState("等待六轴反馈");
  const [positions, setPositions] = useState<number[]>();
  const [monitor] = useState(() => new StartMonitor());
  const [diagnosis, setDiagnosis] = useState<StartDiagnosis>();
  const latest = useRef<{ sample: IdentificationSample; sourceNs: bigint; at: number } | undefined>(undefined);
  const check = useRef("");
  check.current = blocked;

  function replaceDataset(data: Dataset | null, message: string) {
    if (session.current || file.current) return;
    setLegacy(undefined);
    setPrevious(false);
    setDataset(data);
    setNotice(message);
  }

  async function fileOperation(
    task: FileTask,
    operation: () => Promise<{ data?: Dataset; message: string; review?: Report; legacy?: unknown[] }>,
    onReview?: (report?: Report) => void,
  ) {
    if (session.current || file.current) return;
    const turn = epoch.current;
    file.current = task;
    setFileTask(task);
    setNotice("");
    try {
      const { data, message, review, legacy } = await operation();
      if (turn !== epoch.current) return;
      if (task === "import") {
        if (review || legacy) setDataset(null);
        onReview?.(review);
        setLegacy(legacy);
      }
      if (data) {
        setDataset(data);
        setPrevious(false);
      }
      setNotice(message);
    } catch (error) {
      if (turn === epoch.current) setNotice((task === "import" ? "导入失败，" : "导出失败，") + String(error));
    } finally {
      if (turn === epoch.current) {
        file.current = null;
        setFileTask(null);
      }
    }
  }

  function finish(issue = "", reachedLimit = false) {
    const run = session.current;
    if (!run) return;
    session.current = null;
    setProgress(undefined);
    if (issue || !run.samples.length) {
      setPrevious(true);
      setNotice(issue ? issue + "，已丢弃中断的样本" : "未收到新样本，本轮未拟合");
    } else {
      replaceDataset(
        { source: "live", samples: run.samples, label: "在线只读采样" },
        reachedLimit ? "已达采样上限，已停止并重新拟合" : "只读采样已结束",
      );
    }
  }

  useEffect(() => {
    let active = connected;
    let issue = "";
    function reset() {
      ++epoch.current;
      file.current = null;
      session.current = null;
      latest.current = undefined;
      setFileTask(null);
      setProgress(undefined);
      setPositions(undefined);
      setLegacy(undefined);
      monitor.reset();
      setDiagnosis(undefined);
      setFeedback("等待六轴反馈");
      setPrevious(false);
      setNotice("");
      setDataset((old) => (old?.source === "live" ? null : old));
    }
    reset();
    if (!active) return;
    const unsubscribe = bridge.onMessage((row) => {
      if (!active) return;
      if (row.op === "disconnected") {
        active = false;
        reset();
        return;
      }
      if (row.op !== "topic_message" || row.topic !== topic) return;
      try {
        const { sample, sourceNs } = readTimedArmSample(row.data);
        const now = performance.now(),
          at = bridgeReceivedAt(row, now);
        if (now - at > 500) throw new Error("反馈在接收队列中已过期");
        const last = latest.current;
        if (last && sourceNs <= last.sourceNs) {
          if (sourceNs === last.sourceNs) return;
          throw new Error("关节源时间倒退，请重新采样");
        }
        latest.current = { sample, sourceNs, at };
        issue = "";
        const before = monitor.check;
        if (last && (at - last.at > 500 || sourceNs - last.sourceNs >= 250_000_000n))
          monitor.reset("六轴反馈中断，请重新预览。");
        monitor.observe(sourceNs, sample);
        // Never wait for the display timer to revoke a confirmation.
        if (
          !last ||
          before.ready !== monitor.check.ready ||
          before.invalidated !== monitor.check.invalidated ||
          moving(last.sample) !== moving(sample)
        )
          setDiagnosis(monitor.diagnostics());
        const run = session.current;
        if (!run || at < run.started) return;
        if (check.current) {
          finish(check.current);
          return;
        }
        if (last && at - last.at > 500) {
          finish("反馈中断");
          return;
        }
        const tail = run.samples.at(-1);
        if (tail && sample.timeS - tail.timeS < 0.019999) return;
        if (run.model) sample.gravity = run.model(sample.position);
        run.samples.push(sample);
        if (run.samples.length >= MAX_SAMPLES) finish("", true);
      } catch (reason) {
        latest.current = undefined;
        issue = reason instanceof Error ? reason.message : String(reason);
        setFeedback(issue);
        monitor.reset(issue);
        setDiagnosis(undefined);
        setPositions(undefined);
        finish(issue);
      }
    });
    const timer = window.setInterval(() => {
      if (!active) return;
      const last = latest.current;
      const error = issue || (!last ? "等待六轴反馈" : performance.now() - last.at > 500 ? "六轴反馈已过期" : "");
      setFeedback(error);
      if (error && monitor.check.reason !== "feedback") monitor.reset(error);
      setDiagnosis(error ? undefined : monitor.diagnostics());
      setPositions(error ? undefined : last?.sample.position);
      if (session.current) {
        if (check.current || error) finish(check.current || error);
        else setProgress(snapshot(session.current));
      }
    }, 100);
    return () => {
      active = false;
      ++epoch.current;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [bridge, connected, topic, connectionKey, urdf]);

  function start(model?: Capture["model"]) {
    if (session.current || file.current) return;
    const last = latest.current;
    if (!connected || check.current || !last || performance.now() - last.at > 500) {
      setNotice(check.current || "无法开始，请检查新鲜反馈与任务状态");
      return;
    }
    session.current = { samples: [], model, started: performance.now() };
    setProgress(snapshot(session.current));
    setNotice("");
    setPrevious(false);
  }
  function stop() {
    const last = latest.current;
    finish(check.current || (!last || performance.now() - last.at > 500 ? "六轴反馈已过期" : ""));
  }
  function latestPositions() {
    const last = latest.current;
    if (connected && last && performance.now() - last.at <= 500) return last.sample.position;
  }
  function latestStationaryPositions() {
    const last = latest.current;
    if (!connected || !last || performance.now() - last.at > 500 || moving(last.sample)) return;
    return last.sample.position;
  }
  return {
    start,
    stop,
    legacy,
    positions,
    latestStationaryPositions,
    latestPositions,
    monitor,
    diagnosis,
    progress,
    dataset,
    previous,
    notice,
    setNotice,
    feedback,
    fileTask,
    fileOperation,
    replaceDataset,
  };
}

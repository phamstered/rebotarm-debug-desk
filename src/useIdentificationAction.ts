import { useEffect, useRef, useState } from "react";
import { startIssue, type StartMonitor, type StartDiagnosis } from "./identificationStartLogic";
import type { BridgeClient } from "./bridge";
import type { BridgeEnvelope, TrajectoryDriveStatus } from "./types";
import type { IdentificationKind as Kind } from "./identificationDataLogic";
import {
  driveKey,
  errorText,
  matchesStart,
  readFeedback,
  readPlan,
  readServer,
  readTerminal,
  sessionMatches,
  sameSession,
  settingsIssue,
  type Feedback,
  type IdentificationSettings,
  type Plan,
  type ServerState,
  type Stage,
  type Terminal,
} from "./identificationActionLogic";

type Operation = "start_server" | "stop_server" | "preview" | "preflight" | "submit" | "cancel";
type Proposed = { urdf: string; data: Plan; deadline: number; identity: string };
type Active = {
  id: string;
  plan?: Plan;
  stage: Stage;
  feedback?: Feedback;
  stopping?: boolean;
  uncertain?: string;
  seen: Stage[];
};
type Session = {
  pending?: Operation;
  server?: ServerState;
  checking?: boolean;
  error?: string;
  warning?: string;
  preview?: Proposed;
  active?: Active;
  result?: Terminal & {
    progress?: { pose: number; count: number; seen: Stage[]; plateau: boolean };
  };
  bridgeBusy?: boolean;
  approval?: string;
  reconfirm?: boolean;
};
type Inputs = {
  bridge: BridgeClient;
  online: boolean;
  scope?: string;
  kind: Kind;
  drive?: TrajectoryDriveStatus;
  urdf: string;
  localCheck: (positions?: number[], plan?: Plan) => string;
  settings: IdentificationSettings;
  blocked: string;
  latest: () => number[] | undefined;
  stationary: () => number[] | undefined;
  monitor: StartMonitor;
  diagnosis?: StartDiagnosis;
};

function task(id: string, plan?: Plan): Active {
  return { id, plan, stage: plan ? "SUBMITTING" : "UNCERTAIN", seen: [] };
}

// A late cancel ACK or status poll must not rewind a stop already being verified.
function stopping(active: Active): Active {
  return { ...active, stopping: true, stage: active.stage === "VERIFY_STOP" ? "VERIFY_STOP" : "STOPPING" };
}

// Only the native session owns the heartbeat. WebViews read status and can
// cancel the exact command. No timeout, reconnect or tab change resubmits it.
export function useIdentificationAction({
  bridge,
  online,
  scope,
  kind,
  drive,
  settings,
  blocked,
  stationary,
  monitor,
  diagnosis,
  latest,
  localCheck,
  urdf,
}: Inputs) {
  const [state, setState] = useState<Session>({});
  const current = useRef<Session>({});
  const generation = useRef(0);
  const lastScope = useRef(scope);
  const submission = useRef<{ request: string; id: string } | undefined>(undefined);
  const serial = useRef(0);
  const readInFlight = useRef(false);
  const live = useRef({ blocked, drive, settings, latest, stationary, localCheck, urdf });
  live.current = { blocked, drive, settings, latest, stationary, localCheck, urdf };

  function approvalKey(s: Session) {
    return `${monitor.check.revision}/${s.server?.start_check?.revision}`;
  }

  function patch(update: Partial<Session>) {
    const next = { ...current.current, ...update };
    if (
      update.active ||
      update.warning ||
      update.bridgeBusy ||
      update.server?.locked ||
      (update.server && (update.server[kind] !== "ready" || update.server.owner || !update.server.ready))
    ) {
      next.preview = undefined;
    }
    if (next.preview !== current.current.preview) monitor.watch(next.preview?.data.start);
    if (
      !next.preview ||
      !monitor.check.ready ||
      !next.server?.start_check?.ready ||
      next.approval !== approvalKey(next)
    )
      next.approval = undefined;
    if (!next.preview || next.approval) next.reconfirm = false;
    else if (current.current.approval && update.reconfirm !== false) next.reconfirm = true;
    current.current = next;
    setState(next);
  }

  function applyTerminal(result: Terminal) {
    const active = current.current.active;
    if (active?.id !== result.command_id) return;
    // Only describe feedback actually seen for this goal. A history record
    // or a count of completed windows cannot identify the interrupted pose.
    const f = active.feedback;
    const settings = active.plan?.settings;
    const progress =
      f && f.goal_uuid === result.traceId
        ? {
            pose: f.pose_index + 1,
            count: f.pose_count,
            seen: active.seen,
            plateau: !!settings && "sampling_policy" in settings && settings.sampling_policy === "pos_vel_plateau",
          }
        : undefined;
    ++serial.current;
    patch({
      active: undefined,
      pending: undefined,
      warning: "",
      error: "",
      result: { ...result, progress },
      preview: undefined,
    });
  }

  function observeFeedback(input: unknown) {
    const active = current.current.active;
    if (!active) return;
    const f = readFeedback(input, kind, active.id);
    if (
      !f ||
      (active.stage === "VERIFY_STOP" && f.stage !== "VERIFY_STOP") ||
      (active.plan && (!sameSession(f.session, active.plan.session) || f.pose_count !== active.plan.pose_count)) ||
      (active.feedback &&
        (f.goal_uuid !== active.feedback.goal_uuid ||
          f.sequence <= active.feedback.sequence ||
          !sameSession(f.session, active.feedback.session) ||
          f.pose_index < active.feedback.pose_index ||
          f.elapsed_s < active.feedback.elapsed_s ||
          f.raw_frames < active.feedback.raw_frames))
    )
      return;
    const seen = active.seen.includes(f.stage) ? active.seen : [...active.seen, f.stage];
    const stage = active.stopping && f.stage !== "VERIFY_STOP" && f.stage !== "ABORTING" ? "STOPPING" : f.stage;
    patch({ active: { ...active, stage, feedback: f, seen } });
  }

  async function reconcile(id: string, turn: number) {
    const reply = await bridge.request({ op: "identification_task_status", command_id: id }, 3000);
    const active = current.current.active;
    if (generation.current !== turn || active?.id !== id) return;
    const uncertain = (warning: string) => patch({ warning, active: { ...active, uncertain: warning } });
    if (reply.op !== "identification_task_status" || reply.command_id !== id || reply.known !== true) {
      uncertain("任务状态未知，保留任务编号，请核验原连接。");
      return;
    }
    if (reply.terminal === true) {
      const result =
        reply.busy === false &&
        reply.status === reply.result?.task_phase &&
        reply.result?.op === "identification_result"
          ? readTerminal({ ...reply.result }, kind, id, active.plan)
          : undefined;
      if (result) applyTerminal(result);
      else uncertain("终态与原任务不匹配，请继续核验。");
    } else if (reply.terminal !== false) {
      uncertain("任务终态字段无效，请继续核验。");
    } else if (reply.status === "awaiting_stop") {
      patch({ active: { ...active, uncertain: undefined, stage: "VERIFY_STOP", stopping: true } });
    } else if (reply.status === "canceling") {
      patch({ active: { ...stopping(active), uncertain: undefined } });
    } else if (active.uncertain) {
      patch({ active: { ...active, uncertain: undefined } });
    }
  }

  function syncServer(reply: BridgeEnvelope, operation: string) {
    const s = readServer(reply, kind, operation);
    if (live.current.drive?.fresh && !sessionMatches(s, live.current.drive))
      throw new Error("服务与当前驱动会话不一致。");
    const old = current.current;
    const changed =
      old.server &&
      (old.server.manager_pid !== s.manager_pid ||
        old.server.boot_id !== s.boot_id ||
        old.server.control_epoch !== s.control_epoch ||
        old.server.drive !== s.drive);
    patch({
      server: s,
      checking: false,
      warning: old.active?.uncertain || "",
      bridgeBusy: reply.bridge_busy,
      ...(changed ? { preview: undefined, result: undefined } : {}),
    });
    if (
      s.owner === kind &&
      s.command_id &&
      !current.current.active &&
      !s.locked &&
      s.command_id !== current.current.result?.command_id
    ) {
      patch({ active: task(s.command_id), result: undefined });
    }
    if (current.current.active && s.last) observeFeedback(s.last);
    if (
      !current.current.preview &&
      !current.current.active &&
      !reply.bridge_busy &&
      s.last?.terminal &&
      typeof s.last.command_id === "string" &&
      (!current.current.result || s.last.command_id !== current.current.result.command_id)
    ) {
      // Read-only history after a reconnect. The manager retains the last
      // terminal even after its server has been stopped.
      const result = readTerminal(s.last, kind, s.last.command_id);
      if (result) patch({ result: { ...result, history: true } });
    }
  }

  async function refresh() {
    if (!online || readInFlight.current) return;
    const turn = generation.current;
    const ticket = serial.current;
    const initial = current.current;
    if (initial.pending && !initial.active) return;
    readInFlight.current = true;
    try {
      if (initial.active) await reconcile(initial.active.id, turn);
      if (generation.current !== turn || serial.current !== ticket) return;
      const reply = await bridge.request({ op: "identification_server", kind, operation: "get_status" }, 3500);
      if (generation.current === turn && serial.current === ticket) syncServer(reply, "get_status");
    } catch (error) {
      if (generation.current === turn && serial.current === ticket)
        patch({ checking: false, warning: errorText(error) });
    } finally {
      if (generation.current === turn) readInFlight.current = false;
    }
  }

  function receive(row: BridgeEnvelope) {
    const active = current.current.active;
    if (!active) return;
    if (
      row.op === "error" &&
      submission.current?.request === row.request_id &&
      submission.current?.id === active.id &&
      active.stage === "SUBMITTING"
    ) {
      // The native transport supplies the original request id only for its
      // matching synchronous refusal. A timeout always stays uncertain.
      patch({ active: undefined, pending: undefined, error: row.message || "未受理，请重新预览。" });
      return;
    }
    if (row.command_id !== active.id) return;
    if (row.op === "identification_feedback" && row.kind === kind) observeFeedback(row.state);
    if (row.op === "identification_status" && row.status === "awaiting_stop") {
      patch({ active: { ...active, stage: "VERIFY_STOP", stopping: true } });
    }
    if (row.op === "identification_result") {
      const result = readTerminal({ ...row }, kind, active.id, active.plan);
      if (result) applyTerminal(result);
    }
  }

  useEffect(() => {
    const turn = ++generation.current;
    ++serial.current;
    readInFlight.current = false;
    const old = current.current;
    const sameRobot = lastScope.current === scope;
    lastScope.current = scope;
    submission.current = undefined;
    current.current = {
      checking: online,
      active: sameRobot && old.active ? { ...old.active, stage: "UNCERTAIN", feedback: undefined } : undefined,
    };
    setState(current.current);
    monitor.watch();
    if (!online) return;
    const unsubscribe = bridge.onMessage((row) => {
      if (turn !== generation.current) return;
      if (row.op === "disconnected") {
        ++generation.current;
        const active = current.current.active;
        patch({
          server: undefined,
          preview: undefined,
          result: undefined,
          warning: "已断线，任务状态待核验",
          active: active && { ...active, stage: "UNCERTAIN", feedback: undefined },
        });
      } else receive(row);
    });
    void refresh();
    const timer = window.setInterval(() => {
      if (turn === generation.current) void refresh();
    }, 1000);
    return () => {
      ++generation.current;
      ++serial.current;
      monitor.watch();
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [online, scope, bridge, kind]);

  function planIssue(p: Proposed) {
    const x = live.current;
    if (performance.now() >= p.deadline) return "预览已过期，请重新预览。";
    const session = p.data.session;
    if (
      session.manager_pid !== current.current.server?.manager_pid ||
      session.boot_id !== x.drive?.boot_id ||
      session.control_epoch !== x.drive.control_epoch ||
      session.lease_id !== x.drive.lease_id ||
      session.source_id !== x.drive.source_id ||
      (p.data.drive === "POS_VEL" && p.data.motor_speed_limit !== x.drive.motor_speed_limit)
    )
      return "预览与当前管理进程或驱动会话不一致。";
    if (x.urdf !== p.urdf) return "URDF 已变化，请重新预览。";
    const remote = current.current.server?.start_check;
    if (!remote) return "缺少控制栈静稳状态，请核对配套版本。";
    if (remote.invalidated || monitor.check.invalidated) return remote.invalidated || monitor.check.invalidated;
    if (
      x.blocked ||
      driveKey(x.drive) !== p.identity ||
      JSON.stringify(p.data.settings, Object.keys(p.data.settings).sort()) !==
        JSON.stringify(x.settings, Object.keys(x.settings).sort())
    )
      return x.blocked || "驱动或设置已变化，请重新预览。";
    const q = x.latest();
    if (!q) return "起点反馈已过期，请重新预览。";
    if (!matchesStart(q, p.data.start)) return startIssue(q, p.data.start) || "预览起点无效，请重新预览。";
    if (p.data.kind === "friction" && q.some((v, i) => Math.abs(v - p.data.start[i]) > 0.003))
      return "摩擦往返首段接缝偏差超过 0.003 rad，请重新预览。";
    return x.localCheck(q, p.data);
  }
  useEffect(() => {
    if (!state.preview) return;
    const check = () => {
      if (!current.current.preview) return;
      const warning = planIssue(current.current.preview);
      if (warning) patch({ preview: undefined, error: warning });
      else if (current.current.approval && !confirmed()) patch({ approval: undefined });
    };
    check();
    const timer = window.setInterval(check, 200);
    return () => window.clearInterval(timer);
  }, [
    state.preview,
    state.server,
    settings,
    blocked,
    drive,
    urdf,
    diagnosis?.check.ready,
    diagnosis?.check.revision,
    diagnosis?.check.invalidated,
  ]);

  function allowed() {
    const s = current.current;
    const x = live.current;
    return (
      online &&
      !s.warning &&
      !s.bridgeBusy &&
      !s.active &&
      !s.pending &&
      !!s.server &&
      !s.server.owner &&
      !s.server.locked &&
      s.server.ready &&
      !!s.server.start_check &&
      s.server[kind] === "ready" &&
      sessionMatches(s.server, x.drive) &&
      !x.blocked &&
      !settingsIssue(x.settings, x.drive)
    );
  }

  function quiet() {
    const { preview, server } = current.current;
    return (
      monitor.check.ready &&
      !!server?.start_check?.ready &&
      (!preview || (!monitor.check.invalidated && !server.start_check.invalidated))
    );
  }

  function confirmed() {
    const s = current.current;
    return quiet() && !!s.approval && s.approval === approvalKey(s);
  }

  function arm(checked: boolean) {
    const s = current.current;
    if (!checked) return patch({ approval: undefined, reconfirm: false });
    if (!allowed() || !s.preview || !quiet() || !live.current.stationary()) return;
    const issue = planIssue(s.preview);
    if (issue) return patch({ preview: undefined, error: issue });
    patch({ approval: approvalKey(s) });
  }

  async function manage(op: "preview" | "start_server" | "stop_server") {
    const s = current.current;
    if (!online || s.pending || !s.server) return;
    if (op === "preview" && (!allowed() || !stationary())) return;
    if (op === "start_server" && (s.server[kind] !== "off" || s.server.locked || !!s.warning)) return;
    if (op === "stop_server" && s.server[kind] !== "ready") return;
    const ticket = ++serial.current;
    const turn = generation.current;
    const time = performance.now();
    patch({ pending: op, error: "", preview: undefined });
    try {
      const reply = await bridge.request(
        { op: "identification_server", kind, operation: op, ...(op === "preview" ? { settings } : {}) },
        op === "preview" ? 25000 : 5000,
      );
      if (turn !== generation.current || ticket !== serial.current) return;
      if (op === "preview") {
        if (
          reply.op !== "identification_server" ||
          reply.operation !== op ||
          reply.kind !== kind ||
          reply.bridge_busy !== false
        )
          throw new Error(reply.message || "预览未通过核验。");
        const data = readPlan(reply.state, kind, settings);
        if (!data.start_check || !current.current.server) throw new Error("请更新配套控制栈后重新预览。");
        patch({ server: { ...current.current.server, start_check: data.start_check } });
        const preview = { data, urdf, deadline: time + data.valid_for_s * 1000, identity: driveKey(drive) };
        const issue = planIssue(preview);
        if (issue) throw new Error(issue);
        patch({ preview, result: undefined });
      } else {
        syncServer(reply, op);
        const active = current.current.active;
        if (active && op === "stop_server") patch({ active: stopping(active) });
      }
    } catch (error) {
      if (turn === generation.current && ticket === serial.current) patch({ error: errorText(error) });
    } finally {
      if (turn === generation.current && ticket === serial.current) patch({ pending: undefined });
    }
  }

  async function submit() {
    const s = current.current;
    if (!allowed() || !s.approval || !s.preview) return;
    const issue = planIssue(s.preview);
    if (issue) {
      patch({ error: issue, preview: undefined });
      return;
    }
    if (!confirmed() || !live.current.stationary()) {
      patch({ approval: undefined });
      return;
    }
    // A manager-only interruption can begin and recover between two polls.
    // Check the remote revision again before creating a motion command.
    const turn = generation.current;
    const ticket = ++serial.current;
    patch({ pending: "preflight" });
    try {
      const reply = await bridge.request({ op: "identification_server", kind, operation: "get_status" }, 3500);
      if (turn !== generation.current || ticket !== serial.current) return;
      syncServer(reply, "get_status");
    } catch (error) {
      if (turn === generation.current && ticket === serial.current) patch({ warning: errorText(error) });
      return;
    } finally {
      if (turn === generation.current && ticket === serial.current) patch({ pending: undefined });
    }
    if (current.current.preview !== s.preview || !allowed()) return;
    const changed = planIssue(s.preview);
    if (changed) return patch({ preview: undefined, error: changed });
    if (!confirmed() || current.current.approval !== s.approval || !live.current.stationary())
      return patch({ approval: undefined, reconfirm: true });
    const id = crypto.randomUUID();
    const request_id = crypto.randomUUID();
    submission.current = { id, request: request_id };
    patch({ active: task(id, s.preview.data), pending: "submit", result: undefined, preview: undefined, error: "" });
    try {
      const reply = await bridge.request(
        {
          op: "identification_send_goal",
          request_id,
          kind,
          preview_id: s.preview.data.preview_id,
          confirmation: "ARMED",
          command_id: id,
        },
        8000,
      );
      if (turn !== generation.current || current.current.active?.id !== id) return;
      if (reply.op !== "identification_send_goal_ack" || reply.command_id !== id || typeof reply.accepted !== "boolean")
        throw new Error(reply.message || "受理状态未知，请核验原任务。");
      if (!reply.accepted && !current.current.active.feedback && current.current.active.stage === "SUBMITTING")
        patch({ active: undefined, pending: undefined, error: reply.message || "未受理，请重新预览。" });
      else {
        const active = current.current.active;
        if (active.stage === "SUBMITTING") patch({ active: { ...active, stage: "PRECHECK" } });
      }
    } catch (error) {
      const active = current.current.active;
      if (turn === generation.current && active?.id === id && !active.feedback && !active.stopping)
        patch({ active: { ...active, stage: "UNCERTAIN" }, error: errorText(error) });
    } finally {
      if (submission.current?.id === id) submission.current = undefined;
      if (turn === generation.current && current.current.pending === "submit" && current.current.active?.id === id)
        patch({ pending: undefined });
    }
  }

  async function cancel() {
    const active = current.current.active;
    if (!online || !active || current.current.pending === "cancel" || active.stopping) return;
    const turn = generation.current;
    ++serial.current;
    patch({ pending: "cancel", error: "" });
    try {
      const reply = await bridge.request({ op: "identification_cancel", command_id: active.id }, 4000);
      const now = current.current.active;
      if (turn !== generation.current || now?.id !== active.id) return;
      if (reply.op !== "identification_cancel_ack" || reply.accepted !== true || reply.command_id !== active.id)
        throw new Error(reply.message || "取消尚未核验，请查询原任务。");
      patch({ active: stopping(now) });
    } catch (error) {
      if (turn === generation.current && current.current.active?.id === active.id) patch({ error: errorText(error) });
    } finally {
      if (turn === generation.current && (current.current as Session).pending === "cancel")
        patch({ pending: undefined });
    }
  }

  return {
    ...state,
    refresh,
    manage,
    submit,
    cancel,
    canPreview: !!allowed() && !!stationary(),
    quiet: quiet(),
    canArm: !!allowed() && quiet() && !!stationary(),
    armed: confirmed(),
    clear: () => patch({ preview: undefined, error: "" }),
    arm,
  };
}

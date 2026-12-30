import { useEffect, useRef, useState } from "react";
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

type Operation = "start_server" | "stop_server" | "preview" | "submit" | "cancel";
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
  result?: Terminal;
  bridgeBusy?: boolean;
  armed?: boolean;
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
};

function task(id: string, plan?: Plan): Active {
  return { id, plan, stage: plan ? "SUBMITTING" : "UNCERTAIN", seen: [] };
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
  const live = useRef({ blocked, drive, settings, latest, localCheck, urdf });
  live.current = { blocked, drive, settings, latest, localCheck, urdf };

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
    if (!next.preview) next.armed = false;
    current.current = next;
    setState(next);
  }

  function applyTerminal(result: Terminal) {
    if (current.current.active?.id !== result.command_id) return;
    ++serial.current;
    patch({ active: undefined, pending: undefined, warning: "", error: "", result, preview: undefined });
  }

  function observeFeedback(input: unknown) {
    const active = current.current.active;
    if (!active) return;
    const f = readFeedback(input, kind, active.id);
    if (
      !f ||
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
      patch({ active: { ...active, uncertain: undefined, stage: "STOPPING", stopping: true } });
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
    if (
      x.blocked ||
      driveKey(x.drive) !== p.identity ||
      JSON.stringify(p.data.settings, Object.keys(p.data.settings).sort()) !==
        JSON.stringify(x.settings, Object.keys(x.settings).sort())
    )
      return x.blocked || "驱动或设置已变化，请重新预览。";
    const q = x.latest();
    if (!matchesStart(q, p.data.start)) return "实测起点变化超过 0.003 rad 或尚未停稳，请重新预览。";
    return x.localCheck(q, p.data);
  }
  useEffect(() => {
    if (!state.preview) return;
    const check = () => {
      if (!current.current.preview) return;
      const warning = planIssue(current.current.preview);
      if (warning) patch({ preview: undefined, error: warning });
    };
    check();
    const timer = window.setInterval(check, 200);
    return () => window.clearInterval(timer);
  }, [state.preview, settings, blocked, drive, urdf]);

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
      s.server[kind] === "ready" &&
      sessionMatches(s.server, x.drive) &&
      !x.blocked &&
      !settingsIssue(x.settings, x.drive)
    );
  }

  async function manage(op: "preview" | "start_server" | "stop_server") {
    const s = current.current;
    if (!online || s.pending || !s.server) return;
    if (op === "preview" && (!allowed() || !latest())) return;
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
        const preview = { data, urdf, deadline: time + data.valid_for_s * 1000, identity: driveKey(drive) };
        const issue = planIssue(preview);
        if (issue) throw new Error(issue);
        patch({ preview, result: undefined });
      } else {
        syncServer(reply, op);
        const active = current.current.active;
        if (active && op === "stop_server") patch({ active: { ...active, stopping: true, stage: "STOPPING" } });
      }
    } catch (error) {
      if (turn === generation.current && ticket === serial.current) patch({ error: errorText(error) });
    } finally {
      if (turn === generation.current && ticket === serial.current) patch({ pending: undefined });
    }
  }

  async function submit() {
    const s = current.current;
    if (!allowed() || !s.armed || !s.preview) return;
    const issue = planIssue(s.preview);
    if (issue) {
      patch({ error: issue, preview: undefined });
      return;
    }
    const turn = generation.current;
    ++serial.current;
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
      patch({ active: { ...now, stopping: true, stage: now.stage === "VERIFY_STOP" ? now.stage : "STOPPING" } });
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
    canPreview: !!allowed(),
    clear: () => patch({ preview: undefined, error: "" }),
    arm: (armed: boolean) => patch({ armed }),
  };
}

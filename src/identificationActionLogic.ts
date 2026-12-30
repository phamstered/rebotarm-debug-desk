import type { StartCheck, WindowStability } from "./types";
import { previewLimit, startIssue, stillSpeed, validStartCheck } from "./identificationStartLogic";
import {
  armLimits,
  buildWideRange,
  gravityStandardPoses,
  gravityWidePoses,
  matchesSweep,
  smallSweep,
  wideStartCheck,
} from "./identificationRangeLogic";
import { tripleSchedule } from "./frictionSweepLogic";
import { gravityTablePlan } from "./gravityTableLogic";
import { controllerStatusFresh } from "./controllersInfoLogic";
import type { IdentificationKind as Kind } from "./identificationDataLogic";
import type { BridgeEnvelope, GravitySamplingPolicy, RosControlStatus, TrajectoryDriveStatus } from "./types";

export type Drive = "MIT" | "POS_VEL";
type SharedSettings = { max_effort_nm: number; timeout_ms: number };
export type GravitySettings = SharedSettings & {
  drive: Drive;
  profile: "standard" | "wide";
  pose_count: 12 | 24;
  joint_mask: number;
  speed: number;
  settle_s: number;
  window_s: number;
  relax_j13: boolean;
  sampling_policy?: GravitySamplingPolicy;
};
export type SamplingChoice = "strict" | "relax_j13" | GravitySamplingPolicy;
export const measuredLimits = [0.055, 0.04, 0.065, 0.03, 0.03, 0.03] as const;
export function samplingChoice(c: GravitySettings): SamplingChoice {
  return c.sampling_policy ?? (c.relax_j13 ? "relax_j13" : "strict");
}

export function selectSampling(c: GravitySettings, choice: SamplingChoice): GravitySettings {
  const { sampling_policy: old, ...rest } = c;
  if (choice === "pos_vel_plateau")
    return { ...rest, relax_j13: false, sampling_policy: choice, settle_s: 0.3, window_s: 0.2 };
  if (old === "pos_vel_plateau") return { ...rest, relax_j13: false, settle_s: 1.5, window_s: 1 };
  if (choice === "measured_j123") return { ...rest, relax_j13: false, sampling_policy: choice };
  return { ...rest, relax_j13: choice === "relax_j13" };
}

function validSampling(c: IdentificationSettings) {
  if ("axis" in c) return !("sampling_policy" in c) && !("relax_j13" in c) && !("pose_count" in c);
  if (typeof c.relax_j13 !== "boolean") return false;
  if (c.sampling_policy === "pos_vel_plateau")
    return c.drive === "POS_VEL" && !c.relax_j13 && c.settle_s === 0.3 && c.window_s === 0.2;
  if ("sampling_policy" in c && (c.sampling_policy !== "measured_j123" || c.relax_j13)) return false;
  return samplingChoice(c) === "strict" || (c.drive === "MIT" && c.profile === "standard");
}

export type FrictionSettings = SharedSettings & {
  drive: "MIT";
  profile: "standard" | "wide" | "triple";
  axis: number;
};
export type IdentificationSettings = GravitySettings | FrictionSettings;
export const titles = { gravity: "重力辨识", friction: "摩擦力辨识" };
export const basis = "b601-z-xy-j2-j6-v1";
export function transitionCap(drive: Drive, limit?: number) {
  if (drive === "MIT") return 2;
  return typeof limit === "number" && Number.isFinite(limit) && limit >= 0.001 ? Math.min(1, limit) : 0;
}

export function defaults(kind: Kind, drive: Drive, limit = 0.5): IdentificationSettings {
  const common = { profile: "standard" as const, max_effort_nm: 10, timeout_ms: 250 };
  return kind === "gravity"
    ? {
        ...common,
        drive,
        pose_count: 12,
        joint_mask: 30,
        speed: Math.min(0.5, transitionCap(drive, limit) || 0.5),
        settle_s: 1.5,
        window_s: 1,
        relax_j13: false,
      }
    : { ...common, drive: "MIT", axis: 2 };
}
export type Segment = {
  index: number;
  target: number[];
  duration_s: number;
  clearance_mm: number;
  peak_effort_nm: number;
  limits?: number[];
  speeds?: number[];
};
export type DriveSession = {
  manager_pid: number;
  boot_id: string;
  source_id: string;
  control_epoch: number;
  lease_id: number;
};
export type Plan = {
  start_check?: StartCheck;
  start_tolerance_rad?: number;
  start_quiet_ms?: number;
  session: DriveSession;
  preview_id: string;
  drive: Drive;
  kind: Kind;
  model_id: string;
  gravity_source: "none" | "urdf" | "regressor";
  gravity_beta?: number[];
  scene: "move_group" | "local_moveit";
  start: number[];
  gripper_m: number;
  segments: Segment[];
  settings: IdentificationSettings;
  pose_count: number;
  motor_speed_limit?: number;
  tolerance_by_joint_rad?: number[];
  duration_s: number;
  peak_effort_nm: number;
  clearance_mm: number;
  valid_for_s: number;
  condition?: number;
  worst_fold_condition?: number;
  rank?: number;
};
export const stages = {
  PRECHECK: "任务预检",
  PLANNING: "规划与复检",
  MOVING: "轨迹执行",
  WAIT_ARRIVAL: "等待到位",
  SETTLING: "等待停稳",
  CAPTURING: "静态采样",
  CHECK_SAMPLE: "窗口检查",
  BUILD_REGRESSOR: "构造回归矩阵",
  FORWARD: "正向采样",
  REVERSE: "反向采样",
  TRANSITION: "过渡段",
  PAIRING: "正反向配对",
  FITTING: "求解参数",
  VALIDATING: "验证结果",
  ABORTING: "中止轨迹",
  VERIFY_STOP: "核验停稳",
  SUCCEEDED: "已完成",
  FAILED: "任务失败",
  CANCELED: "已取消",
  LOCKED: "保护锁定",
  IDLE: "待命",
  PREVIEW: "预览就绪",
  PREVIEWING: "生成预览",
  CHECK_START: "核验执行起点",
  WAIT_START: "预览保留 · 等待静稳",
  CONFIRMED: "已确认 · 待启动",
  SUBMITTING: "等待受理",
  UNCERTAIN: "待核验",
  STOPPING: "停止中",
};
export type Stage = keyof typeof stages;
export type Feedback = {
  sequence: number;
  session: DriveSession;
  command_id: string;
  kind: Kind;
  stage: Stage;
  message: string;
  terminal: false;
  pose_index: number;
  pose_count: number;
  target: number[];
  position: number[];
  reference: number[];
  velocity: number[];
  measured_effort_nm: number[];
  model_effort_nm: number[];
  residual_nm: number[];
  selected_frames: number;
  rejected_frames: number;
  valid_frames: number;
  raw_frames: number;
  quiet_s: number;
  elapsed_s: number;
  clearance_mm: number | null;
  target_speed: number;
  axis: number;
  band: number;
  pairs: number;
  source_ns: string;
  goal_uuid: string;
};
export type ReportBase = {
  selected_frames: number;
  rejected_frames: number;
  outcome: "succeeded";
  stop_verified: true;
  raw_frames: number;
  kind: Kind;
  schema: "rebotarm.identification.v2";
  source: "live";
  model_id: string;
  trace_id: string;
  trace_complete: boolean;
  command_id: string;
  applicable: boolean;
  min_live_mm: number;
  preview: Plan;
};
export type WindowReview = { pose: number; count: number; stability: WindowStability };
export type GravityWindow = {
  stability?: WindowStability;
  pose: number;
  count: number;
  position: number[];
  measured_effort_nm: number[];
  nominal_effort_nm: number[];
  review_mask: number;
  min_sample_clearance_mm?: number;
  first_ns: string;
  last_ns: string;
};
export type GravitySolution = {
  basis: string;
  beta: number[];
  rank: number;
  condition: number;
  pose_count: number;
  joint_mask: number;
  training_error: number;
  validation_error: number;
  baseline_error: number;
  held_out: number[];
  baseline: number[];
  rmse_per_joint: number[];
};
export type GravityReport = ReportBase &
  GravitySolution & {
    worst_fold_condition: number;
    peak_held_out: number;
    kind: "gravity";
    windows: GravityWindow[];
    review_poses: number[];
  };
export type FrictionReport = ReportBase & {
  kind: "friction";
  axis: number;
  profile: string;
  bands: {
    candidates: number;
    edge: number;
    unstable: number;
    target: number;
    speed: number;
    torque: number;
    forward: number;
    reverse: number;
    matched: number;
    count: number;
  }[];
  joints: {
    name: string;
    error?: string;
    count?: number;
    span?: number;
    rmse_nm?: number;
    coulomb_nm?: number;
    viscous_nm_s_rad?: number;
  }[];
};
export type Report = GravityReport | FrictionReport;
export type ServerState = {
  start_check?: StartCheck;
  version: 2;
  owner: "" | Kind;
  command_id: string;
  locked: boolean;
  ready: boolean;
  manager_pid: number;
  control_epoch: number;
  boot_id: string;
  drive: Drive;
  last?: Record<string, unknown>;
} & Record<Kind, "off" | "ready" | "stopping">;
export type Terminal = {
  command_id: string;
  stage: "SUCCEEDED" | "FAILED" | "CANCELED" | "LOCKED";
  message: string;
  reviewPoses?: number[];
  windowReviews?: WindowReview[];
  history?: boolean;
  traceId?: string;
  incomplete?: boolean;
  report?: Report;
  stopVerified: boolean;
};

// An advisory for an already stopped task only. The next preview and Action
// always evaluate fresh telemetry. Never change a policy from diagnostic text.
export function canSuggestMeasured(result: Terminal | undefined, settings: IdentificationSettings) {
  if (
    !result ||
    result.history ||
    !result.traceId ||
    result.incomplete !== false ||
    result.stage !== "FAILED" ||
    !result.stopVerified ||
    !("pose_count" in settings) ||
    settings.drive !== "MIT" ||
    settings.profile !== "standard" ||
    settings.sampling_policy ||
    !result.message.includes("等待到位超时")
  )
    return false;
  const joints = result.message.match(/J\d+ 目标/g);
  const errors = [...result.message.matchAll(/J([1-6]) 目标 [^，\n]+，实测 [^，\n]+，偏差 (\d+(?:\.\d+)?) rad/g)];
  return (
    errors.length === joints?.length &&
    errors.every(([, axis, error]) => {
      const j = Number(axis) - 1;
      const current = settings.relax_j13 && (j === 0 || j === 2) ? 0.055 : 0.03;
      return current < Number(error) && Number(error) <= measuredLimits[j];
    })
  );
}

export function stageGroups(kind: Kind): { label: string; stages: Stage[] }[] {
  return [
    { label: "预检", stages: ["PRECHECK", "SUBMITTING"] },
    { label: "规划", stages: ["PLANNING"] },
    ...((kind === "gravity"
      ? [
          { label: "换姿", stages: ["MOVING", "WAIT_ARRIVAL"] },
          { label: "停稳", stages: ["SETTLING"] },
          { label: "采样", stages: ["CAPTURING", "CHECK_SAMPLE"] },
          { label: "建模", stages: ["BUILD_REGRESSOR"] },
        ]
      : [
          { label: "运动", stages: ["MOVING", "TRANSITION"] },
          { label: "正向", stages: ["FORWARD"] },
          { label: "反向", stages: ["REVERSE"] },
          { label: "配对", stages: ["PAIRING"] },
        ]) as { label: string; stages: Stage[] }[]),
    { label: "拟合", stages: ["FITTING", "VALIDATING"] },
    { label: "收尾", stages: ["VERIFY_STOP", "ABORTING", "STOPPING"] },
  ];
}

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const range = (x: unknown, low: number, high = Infinity) => finite(x) && x >= low && x <= high;
const integer = (x: unknown, low = 0, high = Infinity): x is number => Number.isInteger(x) && range(x, low, high);
const vector = (x: unknown, n = 6): x is number[] => Array.isArray(x) && x.length === n && x.every(finite);
const token = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{32}$/.test(x);
const model = (x: unknown) =>
  typeof x === "string" && x.startsWith(basis + "/") && /^[a-f0-9]{64}$/.test(x.slice(basis.length + 1));
const id64 = (id?: string) => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
const commandId = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9-]{1,80}$/.test(x);
function validSession(s: unknown): s is DriveSession {
  return (
    object(s) &&
    integer(s.manager_pid, 1) &&
    typeof s.boot_id === "string" &&
    id64(s.boot_id) &&
    typeof s.source_id === "string" &&
    id64(s.source_id) &&
    integer(s.control_epoch, 1, 0xffffffff) &&
    integer(s.lease_id, 0, 0xffffffff)
  );
}
export function sameSession(a: DriveSession, b: DriveSession) {
  return (
    a.source_id === b.source_id &&
    a.manager_pid === b.manager_pid &&
    a.boot_id === b.boot_id &&
    a.control_epoch === b.control_epoch &&
    a.lease_id === b.lease_id
  );
}
export const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
export const matchesStart = (q?: number[], origin?: number[]) =>
  !!q && !!origin && vector(q) && vector(origin) && !startIssue(q, origin);

export function driveKey(d?: TrajectoryDriveStatus) {
  return JSON.stringify([
    d?.boot_id,
    d?.control_epoch,
    d?.source_id,
    d?.lease_id,
    d?.drive_mode,
    d?.motor_speed_limit,
    d?.joint_mask,
    d?.identification_action_version,
  ]);
}
export function sessionMatches(s: ServerState, d?: TrajectoryDriveStatus) {
  return s.boot_id === d?.boot_id && s.control_epoch === d.control_epoch && s.drive === d.drive_mode;
}
function controllersReady(status: RosControlStatus | null | undefined, mit: boolean) {
  if (!controllerStatusFresh(status)) return false;
  const arm = Array.from({ length: 6 }, (_, i) => "joint" + (i + 1));
  const jtc = "joint_trajectory_controller/JointTrajectoryController";
  const path = (joints: string[]) => joints.flatMap((j) => [j + "/position", j + "/velocity"]);
  const required: Record<string, [string, string[]]> = {
    joint_state_broadcaster: ["joint_state_broadcaster/JointStateBroadcaster", []],
    arm_trajectory_controller: [jtc, path(arm)],
    gripper_trajectory_controller: [jtc, path(["gripper_finger_left_joint"])],
  };
  if (mit)
    required.gravity_compensation_controller = [
      "microros_stm32h723_bridge/GravityCompensationController",
      arm.map((j) => j + "/effort"),
    ];
  if (
    new Set(status.controllers.map((c) => c.name.replace(/^\//, ""))).size !== status.controllers.length ||
    status.controllers.some(
      (c) => c.state !== "active" && (c.state !== "inactive" || c.claimedInterfaces?.length !== 0),
    )
  )
    return false;
  const active = status.controllers.filter((c) => c.state === "active");
  return (
    active.length === Object.keys(required).length &&
    Object.entries(required).every(([name, [type, claims]]) => {
      const row = active.find((c) => c.name.replace(/^\//, "") === name);
      return (
        row?.typeName === type &&
        row.claimedInterfaces?.length === claims.length &&
        claims.every((v) => row.claimedInterfaces!.includes(v))
      );
    })
  );
}
export function driveIssue(
  kind: Kind,
  d?: TrajectoryDriveStatus,
  status?: RosControlStatus | null,
  hardwareMode?: number,
) {
  if (d?.identification_locked || d?.gravity_table_hold) return "保护已锁定，请先支撑机械臂并核验失能。禁止直接回零。";
  if (!d?.managed || d.joint_mask !== 127 || !d.discovered || d.drive_mode === "unknown")
    return "请先在控制模式启动普通七轴 Trajectory。";
  if (d.identification_action_version !== 2 || d.gravity_table_version !== 2)
    return "等待辨识服务与工作台保护 V2，请核对控制栈版本。";
  if (d.identification_busy) return "辨识任务占用中，等待停止核验。";
  if (
    !d.active ||
    !d.ready ||
    !d.fresh ||
    d.motion_inhibited ||
    d.hold_for_switch ||
    !id64(d.boot_id) ||
    !id64(d.source_id) ||
    !integer(d.control_epoch, 1, 0xffffffff)
  )
    return "请核验普通七轴驱动、反馈与会话标识。";
  if (d.drive_mode === "POS_VEL") {
    if (kind === "friction") return "摩擦力辨识需要普通七轴 MIT 轨迹。";
    if (!integer(d.lease_id, 1, 0xffffffff) || hardwareMode !== 1 || !range(d.motor_speed_limit, 0.001))
      return "等待 POS_VEL 跟踪、租约与速度上限核验。";
  } else if (d.lease_id !== 0 || (hardwareMode !== 0 && hardwareMode !== 1)) return "等待 MIT 保持或跟踪反馈。";
  return controllersReady(status, d.drive_mode === "MIT") ? "" : "等待普通七轴 JTC、状态广播及力矩接口核验。";
}

export function settingsIssue(c: IdentificationSettings, d?: TrajectoryDriveStatus) {
  if (!range(c.max_effort_nm, 0.001, 28) || !range(c.timeout_ms, 1, 250)) return "请核对模型力矩上限和反馈时限。";
  if (c.drive !== d?.drive_mode) return "驱动已切换，请核对当前模式。";
  if (!validSampling(c)) return "采样策略与驱动、行程或采样时长不匹配。";
  if ("axis" in c)
    return integer(c.axis, 1, 6) && c.drive === "MIT" && ["standard", "wide", "triple"].includes(c.profile)
      ? ""
      : "请选择有效测试关节与行程。";
  if (![12, 24].includes(c.pose_count) || !integer(c.joint_mask, 2, 62) || c.joint_mask & 1)
    return "请选择 12 或 24 姿，以及 J2 至 J6 中的拟合关节。";
  if (!["standard", "wide"].includes(c.profile)) return "请选择有效的重力辨识行程。";
  const cap = transitionCap(c.drive, d.motor_speed_limit);
  if (!cap) return "等待 POS_VEL 会话速度上限。";
  if (!range(c.speed, 0.001, cap)) return `换姿速度须在 0.001 至 ${cap} rad/s 之间。`;
  if (!range(c.window_s, 0.1, 60) || !range(c.settle_s, 0.01, 60)) return "请核对静稳时长与采样窗口。";
  return "";
}

export function readServer(reply: BridgeEnvelope, kind: Kind, operation: string): ServerState {
  const s = reply.state;
  if (
    reply.op !== "identification_server" ||
    reply.kind !== kind ||
    reply.operation !== operation ||
    typeof reply.bridge_busy !== "boolean" ||
    !object(s) ||
    s.version !== 2 ||
    (s.start_check !== undefined && !validStartCheck(s.start_check)) ||
    !["gravity", "friction"].every((k) => ["off", "ready", "stopping"].includes(String(s[k]))) ||
    !["", "gravity", "friction"].includes(String(s.owner)) ||
    typeof s.command_id !== "string" ||
    (s.owner !== "" && !commandId(s.command_id)) ||
    Boolean(s.owner) !== Boolean(s.command_id) ||
    !integer(s.manager_pid, 1) ||
    !integer(s.control_epoch) ||
    typeof s.boot_id !== "string" ||
    !["MIT", "POS_VEL"].includes(String(s.drive)) ||
    typeof s.ready !== "boolean" ||
    typeof s.locked !== "boolean"
  )
    throw new Error(reply.message || "辨识服务状态无效，请检查配套版本。");
  return s as ServerState;
}

function sweepSpeeds(profile: string, limits: number[], start: number) {
  if (profile !== "triple") return [0.08, 0.16];
  const span = limits[1] - limits[0];
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  const upper = limits[1] - start;
  const lower = start - limits[0];
  const side = near(upper, 0.12) ? "positive" : near(lower, 0.12) ? "negative" : undefined;
  if (!side) return [];
  if (near(span, 0.24)) return tripleSchedule("triple_both").blocks.map((b) => b.target);
  if (near(span, 0.16))
    return tripleSchedule(side === "positive" ? "triple_positive_offset" : "triple_negative_offset").blocks.map(
      (b) => b.target,
    );
  if (near(span, 0.12))
    return tripleSchedule(side === "positive" ? "triple_positive" : "triple_negative").blocks.map((b) => b.target);
  return [];
}

function validGravitySource(p: Record<string, unknown>, kind: Kind) {
  if (p.drive === "MIT" && kind === "friction" && p.gravity_source === "regressor")
    return vector(p.gravity_beta, 10) && p.gravity_beta.some((b) => b !== 0);
  return p.gravity_source === (p.drive === "MIT" ? "urdf" : "none") && p.gravity_beta === undefined;
}

export function readPlan(value: unknown, kind: Kind, expected: IdentificationSettings): Plan {
  const count = "pose_count" in expected ? expected.pose_count : 1;
  if (
    !object(value) ||
    !token(value.preview_id) ||
    ((value.start_check !== undefined ||
      value.start_quiet_ms !== undefined ||
      value.start_tolerance_rad !== undefined) &&
      (!validStartCheck(value.start_check) ||
        !!value.start_check.invalidated ||
        value.start_quiet_ms !== 300 ||
        value.start_tolerance_rad !== previewLimit)) ||
    value.kind !== kind ||
    value.drive !== expected.drive ||
    !validGravitySource(value, kind) ||
    !model(value.model_id) ||
    !validSession(value.session) ||
    (value.session.lease_id !== 0) !== (expected.drive === "POS_VEL") ||
    !["local_moveit", "move_group"].includes(String(value.scene)) ||
    !vector(value.start) ||
    !finite(value.gripper_m) ||
    value.pose_count !== count ||
    !range(value.valid_for_s, 1, 120) ||
    !range(value.duration_s, 0.001) ||
    !range(value.clearance_mm, 80) ||
    !range(value.peak_effort_nm, 0, expected.max_effort_nm) ||
    !object(value.settings) ||
    Object.keys(value.settings).length !== Object.keys(expected).length ||
    !Object.entries(expected).every(([k, v]) => (value.settings as Record<string, unknown>)[k] === v) ||
    !Array.isArray(value.segments) ||
    value.segments.length !== count ||
    !value.segments.every(
      (s, i) =>
        object(s) &&
        s.index === i + 1 &&
        vector(s.target) &&
        range(s.clearance_mm, 80) &&
        range(s.peak_effort_nm, 0, expected.max_effort_nm) &&
        range(s.duration_s, 0.001),
    ) ||
    new Set(value.segments.map((s) => JSON.stringify(s.target))).size !== count
  )
    throw new Error("预览数据不完整或与本次设置不符。");
  const limits = value.tolerance_by_joint_rad;
  const measured = "pose_count" in expected && expected.sampling_policy === "measured_j123";
  if ("pose_count" in expected && expected.drive === "POS_VEL") {
    // Older exports were bounded by 0.15 rad/s and did not carry the lease cap.
    const legacy = !("motor_speed_limit" in value) && !expected.sampling_policy;
    const cap = legacy ? 0.15 : value.motor_speed_limit;
    if (!range(cap, 0.001) || !range(expected.speed, 0.001, Math.min(1, Number(cap))))
      throw new Error("预览缺少有效的会话速度上限或换姿速度超限。");
  } else if ("motor_speed_limit" in value || ("pose_count" in expected && !range(expected.speed, 0.001, 2))) {
    throw new Error("预览中的驱动与换姿速度不一致。");
  }
  if (
    !validSampling(expected) ||
    (measured ? !vector(limits) || !limits.every((v, j) => v === measuredLimits[j]) : "tolerance_by_joint_rad" in value)
  )
    throw new Error("预览中的实测采样策略或逐轴容差不符，请核对配套版本。");
  if (kind === "gravity") {
    const table = gravityTablePlan(value.segments.map((s) => s.target))(value.start);
    if (table.issue) throw new Error(table.issue);
    if (
      !("pose_count" in expected) ||
      value.rank !== 10 ||
      !range(value.condition, 1, 100) ||
      !range(value.worst_fold_condition, 1, 100)
    )
      throw new Error("回归矩阵秩或条件数未通过检查。");
  } else {
    const { limits, speeds } = value.segments[0];
    if (
      !("axis" in expected) ||
      !vector(limits, 2) ||
      limits[0] >= limits[1] ||
      value.start[expected.axis - 1] < limits[0] ||
      value.start[expected.axis - 1] > limits[1] ||
      !vector(speeds, expected.profile === "triple" ? 3 : 2) ||
      speeds.join(",") !== sweepSpeeds(expected.profile, limits, value.start[expected.axis - 1]).join(",")
    )
      throw new Error("往返范围或速度分档无效。");
  }
  return value as Plan;
}

export function readFeedback(v: unknown, kind: Kind, id: string): Feedback | undefined {
  if (
    object(v) &&
    v.kind === kind &&
    commandId(id) &&
    v.command_id === id &&
    v.terminal === false &&
    typeof v.stage === "string" &&
    stageGroups(kind).some((g) => g.stages.includes(v.stage as Stage)) &&
    !["STOPPING", "SUBMITTING"].includes(v.stage) &&
    token(v.goal_uuid) &&
    validSession(v.session) &&
    integer(v.sequence, 1) &&
    typeof v.message === "string" &&
    typeof v.source_ns === "string" &&
    (v.source_ns === "0" || id64(v.source_ns)) &&
    integer(v.pose_count) &&
    (kind === "gravity" ? [12, 24].includes(v.pose_count) : v.pose_count === 1) &&
    integer(v.pose_index, 0, v.pose_count - 1) &&
    ["position", "velocity", "target", "reference", "measured_effort_nm", "model_effort_nm", "residual_nm"].every((k) =>
      vector(v[k]),
    ) &&
    integer(v.raw_frames) &&
    integer(v.selected_frames, 0, v.raw_frames) &&
    v.rejected_frames === v.raw_frames - v.selected_frames &&
    integer(v.valid_frames, 0, v.raw_frames) &&
    integer(v.pairs) &&
    integer(v.axis, 1, 6) &&
    integer(v.band, 0, 3) &&
    range(v.quiet_s, 0) &&
    range(v.elapsed_s, 0) &&
    finite(v.target_speed) &&
    (v.clearance_mm === null || finite(v.clearance_mm))
  )
    return v as Feedback;
}

function reportConsistent(r: Report): boolean {
  const p = r.preview;
  if (r.kind === "gravity") {
    const s = p.settings;
    if (!("pose_count" in s) || !range(r.worst_fold_condition, 1) || !range(r.peak_held_out, 0)) return false;
    const measured = s.sampling_policy === "measured_j123";
    const plateau = s.sampling_policy === "pos_vel_plateau";
    const allowedMask = measured ? 7 : s.relax_j13 ? 5 : 0;
    let last = 0n;
    const review: number[] = [];
    let used = 0;
    for (const [i, w] of r.windows.entries()) {
      if (
        !id64(w.first_ns) ||
        !id64(w.last_ns) ||
        BigInt(w.first_ns) <= last ||
        BigInt(w.last_ns) <= BigInt(w.first_ns) ||
        w.review_mask & ~allowedMask ||
        (plateau && (w.count < 10 || BigInt(w.last_ns) - BigInt(w.first_ns) < 200000000n)) ||
        (measured || plateau ? !range(w.min_sample_clearance_mm, 80) : "min_sample_clearance_mm" in w)
      )
        return false;
      last = BigInt(w.last_ns);
      if (w.review_mask) review.push(w.pose);
      used += w.count;
      if (
        w.position.some((q, j) => {
          const limit = measured ? measuredLimits[j] : 0.055;
          const allowed = plateau ? 0.005 : w.review_mask & (1 << j) ? limit : 0.03;
          return Math.abs(q - p.segments[i].target[j]) > allowed + 1e-9;
        })
      )
        return false;
    }
    if (r.selected_frames !== used || review.join(",") !== r.review_poses.join(",")) return false;
    const rmse = (v: number[]) => {
      const fit = v.filter((_, j) => r.joint_mask & (1 << j));
      return Math.sqrt(fit.reduce((sum, x) => sum + x * x, 0) / fit.length);
    };
    if (
      Math.abs(rmse(r.held_out) - r.validation_error) > 1e-8 ||
      Math.abs(rmse(r.baseline) - r.baseline_error) > 1e-8 ||
      Math.abs(rmse(r.rmse_per_joint) - r.training_error) > 1e-8
    )
      return false;
    return (
      !r.applicable ||
      (r.condition <= 100 &&
        r.worst_fold_condition <= 100 &&
        r.peak_held_out <= 1 &&
        r.beta.some((v) => v !== 0) &&
        r.validation_error + 1e-7 < r.baseline_error &&
        r.held_out.every((e, i) => e <= r.baseline[i] + 1e-7 && e <= r.peak_held_out + 1e-9))
    );
  }
  const fit = r.joints[r.axis - 1];
  if (
    r.bands.some(
      (b, i) =>
        b.target !== p.segments[0].speeds![i] ||
        !integer(b.edge) ||
        !integer(b.unstable) ||
        b.candidates !== b.edge + b.unstable + b.forward + b.reverse ||
        !integer(b.count) ||
        !integer(b.matched, b.count) ||
        !integer(b.forward, b.matched) ||
        !integer(b.reverse, b.matched) ||
        b.speed < 0,
    )
  )
    return false;
  const kept = r.bands.filter((b) => b.count >= 3);
  const speeds = kept.map((b) => b.speed);
  if (!integer(fit.count) || fit.count !== kept.reduce((n, b) => n + b.count, 0) || fit.count * 2 !== r.selected_frames)
    return false;
  const span = speeds.length > 1 ? Math.max(...speeds) - Math.min(...speeds) : 0;
  if (Math.abs(span - fit.span!) > 1e-8 || fit.rmse_nm! < 0) return false;
  return (
    !r.applicable ||
    (fit.error === undefined &&
      kept.length >= 2 &&
      Math.min(...speeds) > 0 &&
      span >= 0.05 - 1e-6 &&
      fit.coulomb_nm! >= 0 &&
      fit.viscous_nm_s_rad! >= 0 &&
      fit.rmse_nm! <= Math.max(1e-8, fit.viscous_nm_s_rad! * span) &&
      fit.coulomb_nm! + fit.viscous_nm_s_rad! > 0)
  );
}

function validStability(x: unknown): x is WindowStability {
  if (
    !object(x) ||
    ![x.position_span_rad, x.velocity_peak_rad_s, x.velocity_rms_rad_s, x.effort_std_nm, x.effort_span_nm].every(
      (a) => vector(a) && a.every((v) => v >= 0),
    ) ||
    !vector(x.effort_slope_nm_s) ||
    !vector(x.effort_half_delta_nm)
  )
    return false;
  const m = x as WindowStability;
  return m.velocity_peak_rad_s.every(
    (peak, j) =>
      peak <= stillSpeed &&
      m.velocity_rms_rad_s[j] <= peak + 1e-9 &&
      m.effort_std_nm[j] <= m.effort_span_nm[j] / 2 + 1e-9 &&
      Math.abs(m.effort_half_delta_nm[j]) <= m.effort_span_nm[j] + 1e-9,
  );
}

function validReview(x: unknown, index: number): x is WindowReview {
  return object(x) && x.pose === index + 1 && integer(x.count, 5) && validStability(x.stability);
}

export function readReport(value: unknown, kind: Kind, id: string, expected?: Plan): Report {
  const bad = new Error("报告缺少原始记录、验证结果或与预览不符，禁止用于补偿。");
  if (
    !object(value) ||
    !commandId(id) ||
    value.outcome !== "succeeded" ||
    value.stop_verified !== true ||
    !integer(value.raw_frames, 1) ||
    !integer(value.selected_frames, 0, value.raw_frames) ||
    value.rejected_frames !== value.raw_frames - value.selected_frames ||
    value.diagnostic === true ||
    value.kind !== kind ||
    value.command_id !== id ||
    value.schema !== "rebotarm.identification.v2" ||
    value.source !== "live" ||
    !token(value.trace_id) ||
    value.trace_complete !== true ||
    !model(value.model_id) ||
    !range(value.min_live_mm, 60) ||
    typeof value.applicable !== "boolean" ||
    !object(value.preview) ||
    value.preview.model_id !== value.model_id ||
    !object(value.preview.settings) ||
    (expected && (value.preview.preview_id !== expected.preview_id || value.model_id !== expected.model_id))
  )
    throw bad;
  const p = readPlan(value.preview, kind, expected?.settings ?? (value.preview.settings as IdentificationSettings));
  if (
    expected &&
    (!sameSession(p.session, expected.session) ||
      p.motor_speed_limit !== expected.motor_speed_limit ||
      p.start_tolerance_rad !== expected.start_tolerance_rad ||
      p.gravity_source !== expected.gravity_source ||
      JSON.stringify(p.gravity_beta) !== JSON.stringify(expected.gravity_beta))
  )
    throw bad;
  const recordedDrive = { drive_mode: p.drive, motor_speed_limit: p.motor_speed_limit ?? 0.15 };
  if (settingsIssue(p.settings, recordedDrive as TrajectoryDriveStatus)) throw bad;
  if (kind === "gravity") {
    if (
      !("pose_count" in p.settings) ||
      value.basis !== basis ||
      value.pose_count !== p.pose_count ||
      value.joint_mask !== p.settings.joint_mask ||
      value.rank !== 10 ||
      !range(value.condition, 1) ||
      !vector(value.beta, 10) ||
      ![value.held_out, value.baseline, value.rmse_per_joint].every((v) => vector(v) && v.every((x) => x >= 0)) ||
      ![value.training_error, value.validation_error, value.baseline_error].every((x) => range(x, 0)) ||
      !Array.isArray(value.review_poses) ||
      !value.review_poses.every((i) => integer(i, 1, p.pose_count)) ||
      !Array.isArray(value.windows) ||
      value.windows.length !== p.pose_count ||
      !value.windows.every(
        (w, i) =>
          object(w) &&
          w.pose === i + 1 &&
          ((!p.start_check && w.stability === undefined) || validStability(w.stability)) &&
          integer(w.count, 5) &&
          vector(w.position) &&
          vector(w.measured_effort_nm) &&
          vector(w.nominal_effort_nm) &&
          integer(w.review_mask, 0, 7) &&
          typeof w.first_ns === "string" &&
          typeof w.last_ns === "string",
      )
    )
      throw bad;
  } else {
    if (
      !("axis" in p.settings) ||
      value.axis !== p.settings.axis ||
      value.profile !== p.settings.profile ||
      !Array.isArray(value.bands) ||
      value.bands.length !== p.segments[0].speeds!.length ||
      !value.bands.every(
        (b) => object(b) && [b.target, b.speed, b.torque, b.forward, b.reverse, b.matched, b.count].every(finite),
      ) ||
      !Array.isArray(value.joints) ||
      value.joints.length !== 6 ||
      !value.joints.every(
        (j, i) => object(j) && j.name === "joint" + (i + 1) && (j.error === undefined || typeof j.error === "string"),
      )
    )
      throw bad;
    const row = value.joints[value.axis - 1];
    if (![row.count, row.span, row.rmse_nm, row.coulomb_nm, row.viscous_nm_s_rad].every(finite)) throw bad;
  }
  if (!reportConsistent(value as Report)) throw bad;
  return value as Report;
}

export function readTerminal(row: Record<string, unknown>, kind: Kind, id: string, plan?: Plan): Terminal | undefined {
  if (
    !commandId(id) ||
    row.command_id !== id ||
    (row.kind !== undefined && row.kind !== kind) ||
    row.terminal !== true ||
    typeof row.success !== "boolean" ||
    typeof row.message !== "string"
  )
    return;
  const stage =
    row.task_phase === "succeeded"
      ? "SUCCEEDED"
      : row.task_phase === "canceled"
        ? "CANCELED"
        : row.task_phase === "failed"
          ? "FAILED"
          : row.stage;
  if (stage !== "SUCCEEDED" && stage !== "CANCELED" && stage !== "FAILED" && stage !== "LOCKED") return;
  if (row.success !== (stage === "SUCCEEDED") || (row.success && row.stop_verified !== true)) return;
  if (stage === "CANCELED" && row.stop_verified !== true) return;
  if (
    row.op === "identification_result" &&
    row.bridge_stop_verified !== true &&
    !(stage === "FAILED" && row.rejected === true)
  )
    return;
  const out: Terminal = { command_id: id, stage, stopVerified: row.stop_verified === true, message: row.message };
  if (row.fault_code === 2 && !row.success) out.stage = "LOCKED";
  if (object(row.report) && token(row.report.trace_id)) {
    out.traceId = row.report.trace_id;
    out.incomplete = row.report.trace_complete !== true;
    // Completed windows before an abort remain diagnostic only.
    const windows = row.report.windows;
    if (
      !row.success &&
      kind === "gravity" &&
      row.report.command_id === id &&
      row.report.kind === kind &&
      Array.isArray(windows) &&
      windows.length > 0 &&
      windows.length <= 24 &&
      windows.every(validReview)
    )
      out.windowReviews = windows;
    if (Array.isArray(row.report.review_poses) && row.report.review_poses.every((i) => integer(i, 1, 24)))
      out.reviewPoses = row.report.review_poses;
  }
  if (row.success) {
    try {
      out.report = readReport(row.report, kind, id, plan);
    } catch (error) {
      out.message = errorText(error);
      out.stage = "FAILED";
    }
  }
  return out;
}

// Check the desktop's loaded model as an independent safety boundary. The
// request still contains just the short-lived token issued by the manager.
export function checkLocalPath(urdf: string, settings: IdentificationSettings) {
  const hard = armLimits(urdf);
  const gravity = "pose_count" in settings;
  const wide = settings.profile === "wide" ? buildWideRange(urdf, gravity ? undefined : settings.axis - 1) : undefined;
  const expected = gravity
    ? wide
      ? gravityWidePoses(wide.ranges, true, settings.pose_count)
      : gravityStandardPoses(settings.pose_count)
    : undefined;
  return (q?: number[], plan?: Plan) => {
    if (hard.error || wide?.error) return hard.error || wide!.error;
    if (!q || !vector(q)) return "等待六轴实测起点。";
    if (hard.ranges.some(({ axis, lower, upper }) => q[axis] < lower || q[axis] > upper))
      return "实测起点超出 URDF 限位。";
    if (wide) {
      const start = wideStartCheck(wide.ranges, q, gravity ? hard.ranges : undefined);
      if (start.issue) return start.issue;
    }
    if (gravity) {
      if (
        plan &&
        plan.segments.some((s, i) =>
          hard.ranges.some(
            ({ axis, lower, upper }) =>
              s.target[axis] < lower || s.target[axis] > upper || Math.abs(s.target[axis] - expected![i][axis]) > 1e-6,
          ),
        )
      ) {
        return "目标姿态与当前 URDF 或姿态库不符，请核对配套版本。";
      }
    } else {
      const axis = settings.axis - 1,
        triple = settings.profile === "triple";
      const local = smallSweep(hard, axis, q, triple);
      if (!wide && local.error) return local.error;
      if (plan) {
        const bounds = wide ? wide.ranges[0] : smallSweep(hard, axis, plan.start, triple).plan;
        const limits = plan.segments[0].limits!;
        if (
          !bounds ||
          Math.abs(bounds.lower - limits[0]) > 1e-6 ||
          Math.abs(bounds.upper - limits[1]) > 1e-6 ||
          (!wide && !matchesSweep(smallSweep(hard, axis, plan.start, triple).plan!, local.plan))
        )
          return "往返端点与当前 URDF 或方向不符，请重新预览。";
      }
    }
    return "";
  };
}

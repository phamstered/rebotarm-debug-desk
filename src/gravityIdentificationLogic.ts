import type { BridgeEnvelope } from "./types";

export const GRAVITY_ID_ACTION = "/StartGravityID";
export const GRAVITY_ID_ACTION_TYPE = "microros_stm32h723_bridge/action/GravityIdentification";

export const MODE_FULL_ARM_GRAVITY = 0;
export const MODE_PAYLOAD_SUBMODE = 1;
export const DEFAULT_JOINT_MASK = 0x3f;

/** Feedback.phase — stack docs §4.1 / action IDL */
export const PHASE_IDLE = 0;
export const PHASE_ARMING = 1;
export const PHASE_ARMED = 2;
export const PHASE_MOVING = 3;
export const PHASE_HOLD_SETTLE = 4;
export const PHASE_CAPTURING = 5;
export const PHASE_FITTING = 6;
export const PHASE_WRITING = 7;
export const PHASE_ABORTING = 8;
export const PHASE_DONE = 9;
export const PHASE_FAILED = 10;

export const PHASE_LABELS: Record<number, string> = {
  [PHASE_IDLE]: "IDLE",
  [PHASE_ARMING]: "ARMING",
  [PHASE_ARMED]: "ARMED",
  [PHASE_MOVING]: "MOVING",
  [PHASE_HOLD_SETTLE]: "HOLD_SETTLE",
  [PHASE_CAPTURING]: "CAPTURING",
  [PHASE_FITTING]: "FITTING",
  [PHASE_WRITING]: "WRITING",
  [PHASE_ABORTING]: "ABORTING",
  [PHASE_DONE]: "DONE",
  [PHASE_FAILED]: "FAILED",
};

export const JOINT_BIT_LABELS = ["J1", "J2", "J3", "J4", "J5", "J6"] as const;

export const GRAVITY_EFFORT_LIMITS = [
  { joints: "J1–J3", encoded: 28, output: 24.3 },
  { joints: "J4–J6", encoded: 10, output: 6.3 },
] as const;
export const MAX_GRAVITY_EFFORT_NM = Math.max(...GRAVITY_EFFORT_LIMITS.map(row => row.encoded));

export const GRAVITY_ID_DEFAULTS = {
  // The stock arm has insufficient gravity variation on J1 and J6.
  jointMask: 0b011110,
  mode: MODE_FULL_ARM_GRAVITY,
  settleTimeS: 1.5,
  captureWindowS: 1.0,
  writeYaml: false,
  hotReload: false,
  outputYamlPath: "",
  maxEffortNm: 10.0,
  maxVelocityRadS: 0.15,
  commandTimeoutMs: 100,
  lockGripper: true,
} as const;

export const PAYLOAD_MODE_REJECT_MESSAGE = "仅支持全臂重力辨识，拒绝 PAYLOAD_SUBMODE";

export const PHASE_NAMES = [
  "待机", "准备使能", "已使能", "换姿", "等待静稳", "采样", "拟合", "处理结果", "中止中", "动作完成", "动作失败",
];

export type GravityIdGoalForm = {
  jointMask: number;
  mode: number;
  poseSetId: string[];
  settleTimeS: number;
  captureWindowS: number;
  writeYaml: boolean;
  hotReload: boolean;
  outputYamlPath: string;
  maxEffortNm: number;
  maxVelocityRadS: number;
  commandTimeoutMs: number;
  lockGripper: boolean;
};

export type GravityIdFeedback = {
  phase: number;
  poseIndex: number;
  poseCount: number;
  activeJointMask: number;
  residualNm: number[];
  measuredEffortNm: number[];
  modelEffortNm: number[];
  rmseRunning: number;
  faultCode: number;
  message: string;
  receivedAt: number;
};

export type GravityDriveConfirmation = {
  gravity_route: "managed_mit_measured_v1" | "managed_pos_vel_v1";
  gravity_drive_identity: string;
};

export type GravityIdResult = {
  profile?: number;
  success: boolean;
  faultCode: number;
  gravityScales: number[];
  torqueBiasesNm: number[];
  rmsePerJoint: number[];
  rmseTotal: number;
  yamlPath: string;
  message: string;
};

export type GravityIdSessionState = "idle" | "running" | "canceling";

function axisValues(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === JOINT_BIT_LABELS.length &&
    Array.from(value).every(Number.isFinite);
}

function unsigned(value: unknown, max = 0xffff): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function nonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function jointMaskFromBits(enabled: boolean[]): number {
  let mask = 0;
  for (let index = 0; index < Math.min(6, enabled.length); index += 1) {
    if (enabled[index]) mask |= 1 << index;
  }
  return mask;
}

export function jointBitsFromMask(mask: number): boolean[] {
  return JOINT_BIT_LABELS.map((_, index) => ((mask >> index) & 1) === 1);
}

/** joint_mask==0 → DEFAULT_JOINT_MASK (0x3F) per stack contract. */
export function effectiveJointMask(mask: number): number {
  const truncated = mask >>> 0;
  return truncated === 0 ? DEFAULT_JOINT_MASK : truncated & DEFAULT_JOINT_MASK;
}

export function phaseLabel(phase: number): string {
  return PHASE_LABELS[phase] ?? `PHASE_${phase}`;
}

/** Feedback describes the action only. It never releases the physical task. */
export function isSessionRunningPhase(phase: number): boolean {
  return phase >= PHASE_ARMING && phase <= PHASE_ABORTING;
}

export function isTerminalPhase(phase: number): boolean {
  return phase === PHASE_DONE || phase === PHASE_FAILED || phase === PHASE_IDLE;
}

export function sessionStateFromPhase(
  phase: number | null | undefined,
  cancelRequested = false,
): GravityIdSessionState {
  if (cancelRequested) return "canceling";
  if (phase === null || phase === undefined) return "idle";
  if (isSessionRunningPhase(phase)) return "running";
  return "idle";
}

export function canSendGravityIdGoal(confirmation: string, session: GravityIdSessionState): boolean {
  if (session === "running" || session === "canceling") return false;
  return confirmation === "ARMED";
}

export function canAbortGravityId(session: GravityIdSessionState): boolean {
  return session === "running" || session === "canceling";
}

export function gravityGoalError(form: GravityIdGoalForm, wideSupported = false): string {
  if (form.mode !== MODE_FULL_ARM_GRAVITY) return PAYLOAD_MODE_REJECT_MESSAGE;
  // Never forward an empty selection. The action interprets zero as all joints.
  if (!unsigned(form.jointMask, DEFAULT_JOINT_MASK) || form.jointMask === 0) return "请至少选择一个拟合关节";
  const values = [form.settleTimeS, form.captureWindowS, form.maxEffortNm, form.maxVelocityRadS, form.commandTimeoutMs];
  if (values.some(n => !Number.isFinite(n) || !Number.isFinite(Math.fround(n)))) return "Goal 数值必须为有限值";
  if (values.some(n => n < 0)) return "Goal 数值不得为负";
  if (values.some(n => Math.fround(n) === 0)) return "各项参数必须大于零，填零会触发远端默认值";
  if (form.settleTimeS > 60 || form.captureWindowS > 60) return "静稳时间与采样时长均不得超过 60 s";
  if (form.maxEffortNm > MAX_GRAVITY_EFFORT_NM) return `前馈力矩上限不得超过 ${MAX_GRAVITY_EFFORT_NM} N·m`;
  if (form.maxEffortNm > 10 && Math.fround(form.maxEffortNm) === 10) return "前馈上限与 10 N·m 的差值过小，ROS 无法区分";
  if (form.maxEffortNm > 10 && !wideSupported) return "超过 10 N·m 需要新版 Bridge 和控制栈，请升级后重新连接";
  if (form.maxVelocityRadS < 0.001) return "远端换姿速度最低为 0.001 rad/s";
  return "";
}

export function buildGravityIdSendGoalPayload(
  form: GravityIdGoalForm,
  confirmation: string,
  requestId: string,
  commandId = requestId,
  wideSupported = false,
): { ok: true; payload: BridgeEnvelope } | { ok: false; error: string } {
  if (confirmation !== "ARMED") {
    return { ok: false, error: "须先完成安全确认（confirmation: ARMED）" };
  }
  const error = gravityGoalError(form, wideSupported);
  if (error) return { ok: false, error };
  return { ok: true, payload: {
    op: "gravity_id_send_goal",
    gravity_table_version: 2,
    request_id: requestId,
    command_id: commandId,
    confirmation: "ARMED",
    joint_mask: form.jointMask,
    mode: form.mode,
    pose_set_id: form.poseSetId,
    settle_time_s: form.settleTimeS,
    capture_window_s: form.captureWindowS,
    write_yaml: form.writeYaml,
    hot_reload: form.hotReload,
    output_yaml_path: form.writeYaml ? form.outputYamlPath.trim() : "",
    max_effort_nm: form.maxEffortNm,
    max_velocity_rad_s: form.maxVelocityRadS,
    command_timeout_ms: form.commandTimeoutMs,
    lock_gripper: form.lockGripper,
  } };
}

export function buildGravityIdCancelPayload(requestId: string, commandId: string): BridgeEnvelope {
  return { op: "gravity_id_cancel", request_id: requestId, command_id: commandId };
}

export function parseGravityIdFeedback(
  value: unknown,
  receivedAt = Date.now(),
): GravityIdFeedback | null {
  if (!value || typeof value !== "object") return null;
  const { phase, pose_index: poseIndex, pose_count: poseCount, active_joint_mask: activeJointMask,
    fault_code: faultCode, rmse_running: rmseRunning, message,
    residual_nm: residualNm, measured_effort_nm: measuredEffortNm, model_effort_nm: modelEffortNm,
  } = value as Record<string, unknown>;
  if (!unsigned(phase, PHASE_FAILED) || !unsigned(poseIndex) || !unsigned(poseCount) || poseIndex > poseCount ||
      !unsigned(activeJointMask, DEFAULT_JOINT_MASK) || !unsigned(faultCode) || !nonNegative(rmseRunning)) return null;
  if (phase >= PHASE_MOVING && phase <= PHASE_CAPTURING && poseIndex >= poseCount) return null;
  const common = { phase, poseIndex, poseCount, activeJointMask, rmseRunning, faultCode, receivedAt,
    message: typeof message === "string" ? message : "" };
  // Only CAPTURING frames are samples. Other phases may send placeholder zeros.
  if (phase !== PHASE_CAPTURING) {
    if ([residualNm, measuredEffortNm, modelEffortNm].some(v => v !== undefined && !axisValues(v))) return null;
    return { ...common, residualNm: [], measuredEffortNm: [], modelEffortNm: [] };
  }
  if (!axisValues(residualNm) || !axisValues(measuredEffortNm) || !axisValues(modelEffortNm)) return null;
  return { ...common, residualNm, measuredEffortNm, modelEffortNm };
}

export function parseGravityIdResult(value: unknown, mask?: number): GravityIdResult | null {
  if (!value || typeof value !== "object") return null;
  const { gravity_profile: profile, success, fault_code: faultCode, gravity_scales: gravityScales, torque_biases_nm: torqueBiasesNm,
    rmse_per_joint: rmsePerJoint, rmse_total: rmseTotal, yaml_path: yamlPath, message,
  } = value as Record<string, unknown>;
  if (typeof success !== "boolean" || (faultCode !== undefined && !unsigned(faultCode))) return null;
  if (profile !== undefined && !unsigned(profile, 8)) return null;
  const common = { success, message: typeof message === "string" ? message : "", ...(profile === undefined ? {} : { profile }) };
  // Explicit rejection can omit all fit fields. Never display initial values as a fit.
  if (!success) return { ...common, faultCode: faultCode ?? 0, gravityScales: [],
    torqueBiasesNm: [], rmsePerJoint: [], rmseTotal: 0, yamlPath: "" };
  if (faultCode !== 0 || !nonNegative(rmseTotal) || !axisValues(gravityScales) ||
      !axisValues(torqueBiasesNm) || !axisValues(rmsePerJoint) || !rmsePerJoint.every(nonNegative)) return null;
  // Only selected rows are fitted scales. Other values belong to the node's priors.
  if (mask && gravityScales.some((scale, j) => (mask & (1 << j)) !== 0 && scale <= 0)) return null;
  return { ...common, faultCode, gravityScales, torqueBiasesNm, rmsePerJoint, rmseTotal,
    yamlPath: typeof yamlPath === "string" ? yamlPath : "" };
}

export function defaultGravityIdGoalForm(): GravityIdGoalForm {
  return {
    jointMask: GRAVITY_ID_DEFAULTS.jointMask,
    mode: GRAVITY_ID_DEFAULTS.mode,
    poseSetId: [],
    settleTimeS: GRAVITY_ID_DEFAULTS.settleTimeS,
    captureWindowS: GRAVITY_ID_DEFAULTS.captureWindowS,
    writeYaml: GRAVITY_ID_DEFAULTS.writeYaml,
    hotReload: GRAVITY_ID_DEFAULTS.hotReload,
    outputYamlPath: GRAVITY_ID_DEFAULTS.outputYamlPath,
    maxEffortNm: GRAVITY_ID_DEFAULTS.maxEffortNm,
    maxVelocityRadS: GRAVITY_ID_DEFAULTS.maxVelocityRadS,
    commandTimeoutMs: GRAVITY_ID_DEFAULTS.commandTimeoutMs,
    lockGripper: GRAVITY_ID_DEFAULTS.lockGripper,
  };
}

export function faultCodeLabel(code: number): string {
  switch (code) {
    case 0:
      return "无故障";
    case 3:
      return "命令限幅 (3)";
    case 4:
      return "序列过期 (4)";
    case 7:
      return "电机驱动故障 (7)";
    case 11:
      return "命令丢失锁存 (11) → HOLD";
    default:
      return `fault ${code}`;
  }
}

// These lines come from the ROS Action result, including after reconnection.
// Do not infer the profile or the review flags from the current form.
export function gravityReviewLines(message: string) {
  return message.split(/\r?\n/).filter(line => /^第 ([1-9]|1[0-2]) 姿 (J1|J3|J1、J3) 超过 0\.030 rad，待复核$/.test(line));
}

export function gravityRunInfo(result: GravityIdResult) {
  const profile = result.profile;
  if (profile == null || profile < 4 || profile > 8) return;
  return {
    profile, drive: profile >= 7 ? "POS_VEL" : "MIT",
    range: profile === 5 || profile === 8 ? "wide" : "standard",
    tolerance_ceiling_by_joint_rad: [1, 2, 3, 4, 5, 6].map(j => profile === 6 && (j === 1 || j === 3) ? .055 : .03),
    review: gravityReviewLines(result.message).map(line => ({
      pose: Number(line.split(" ")[1]), joints: line.split(" ")[3].split("、"),
    })),
  };
}

export function gravityActionReport(result: GravityIdResult, mask: number, poseCount?: number) {
  if (!result.success || !unsigned(mask, DEFAULT_JOINT_MASK) || !mask) throw new Error("没有可导出的辨识结果");
  const run = gravityRunInfo(result);
  return {
    schema: "rebotarm.identification.v1", kind: "gravity", source: "live",
    ...(run ? { gravity_run: { ...run, rmse_total_nm: result.rmseTotal } } : {}),
    joints: jointBitsFromMask(mask).map((fitted, j) => {
      const name = "joint" + (j + 1);
      if (!fitted) return { name, count: 0, rejected: null, span: null, error: "该轴未参与拟合" };
      return { name, count: poseCount || null, rejected: null, span: null,
        scale: result.gravityScales[j], bias_nm: result.torqueBiasesNm[j], rmse_nm: result.rmsePerJoint[j] };
    }),
  };
}

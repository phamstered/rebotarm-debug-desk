import { describe, expect, it } from "vitest";
import {
  MODE_FULL_ARM_GRAVITY,
  MODE_PAYLOAD_SUBMODE,
  PAYLOAD_MODE_REJECT_MESSAGE,
  DEFAULT_JOINT_MASK,
  PHASE_ARMING,
  PHASE_CAPTURING,
  PHASE_DONE,
  PHASE_FAILED,
  PHASE_IDLE,
  PHASE_WRITING,
  buildGravityIdCancelPayload,
  buildGravityIdSendGoalPayload,
  canAbortGravityId,
  canSendGravityIdGoal,
  defaultGravityIdGoalForm,
  effectiveJointMask,
  gravityActionReport,
  faultCodeLabel,
  isSessionRunningPhase,
  jointBitsFromMask,
  jointMaskFromBits,
  parseGravityIdFeedback,
  parseGravityIdResult,
  phaseLabel,
  sessionStateFromPhase,
} from "./gravityIdentificationLogic";

describe("gravityIdentificationLogic mask / phase", () => {
  it("maps joint bits to mask and back", () => {
    expect(jointMaskFromBits([true, true, true, true, true, true])).toBe(DEFAULT_JOINT_MASK);
    expect(jointMaskFromBits([true, false, true, false, false, false])).toBe(0b000101);
    expect(jointBitsFromMask(0x3f)).toEqual([true, true, true, true, true, true]);
    expect(jointBitsFromMask(0b101)).toEqual([true, false, true, false, false, false]);
  });

  it("treats joint_mask 0 as DEFAULT_JOINT_MASK", () => {
    expect(effectiveJointMask(0)).toBe(DEFAULT_JOINT_MASK);
    expect(effectiveJointMask(0x15)).toBe(0x15);
    expect(effectiveJointMask(0xff)).toBe(DEFAULT_JOINT_MASK);
  });

  it("labels phases and detects running / terminal", () => {
    expect(phaseLabel(PHASE_CAPTURING)).toBe("CAPTURING");
    expect(phaseLabel(99)).toBe("PHASE_99");
    expect(isSessionRunningPhase(PHASE_ARMING)).toBe(true);
    expect(isSessionRunningPhase(PHASE_WRITING)).toBe(true);
    expect(isSessionRunningPhase(PHASE_IDLE)).toBe(false);
    expect(isSessionRunningPhase(PHASE_DONE)).toBe(false);
    expect(isSessionRunningPhase(PHASE_FAILED)).toBe(false);
  });

  it("derives session state from phase and cancel", () => {
    expect(sessionStateFromPhase(null)).toBe("idle");
    expect(sessionStateFromPhase(PHASE_IDLE)).toBe("idle");
    expect(sessionStateFromPhase(PHASE_CAPTURING)).toBe("running");
    expect(sessionStateFromPhase(PHASE_CAPTURING, true)).toBe("canceling");
    expect(sessionStateFromPhase(PHASE_DONE)).toBe("idle");
  });
});

describe("gravityIdentificationLogic ARMED gate", () => {
  it("requires ARMED when idle and blocks while running", () => {
    expect(canSendGravityIdGoal("ARMED", "idle")).toBe(true);
    expect(canSendGravityIdGoal("", "idle")).toBe(false);
    expect(canSendGravityIdGoal("ARMED", "running")).toBe(false);
    expect(canSendGravityIdGoal("ARMED", "canceling")).toBe(false);
    expect(canAbortGravityId("idle")).toBe(false);
    expect(canAbortGravityId("running")).toBe(true);
    expect(canAbortGravityId("canceling")).toBe(true);
  });

  it("builds send_goal only with ARMED confirmation", () => {
    const form = defaultGravityIdGoalForm();
    const blocked = buildGravityIdSendGoalPayload(form, "", "r1");
    expect(blocked).toEqual({ ok: false, error: "须先完成安全确认（confirmation: ARMED）" });

    const ok = buildGravityIdSendGoalPayload(form, "ARMED", "r2");
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error("expected ok");
    expect(ok.payload).toMatchObject({
      op: "gravity_id_send_goal",
      gravity_table_version: 2,
      request_id: "r2",
      confirmation: "ARMED",
      joint_mask: 0b011110,
      mode: MODE_FULL_ARM_GRAVITY,
      settle_time_s: 1.5,
      write_yaml: false,
      hot_reload: false,
      lock_gripper: true,
    });
    expect(buildGravityIdCancelPayload("c1", "r2")).toEqual({ op: "gravity_id_cancel", request_id: "c1", command_id: "r2" });
  });

  it("rejects invalid mode / non-finite goal fields", () => {
    const form = defaultGravityIdGoalForm();
    expect(buildGravityIdSendGoalPayload({ ...form, mode: MODE_PAYLOAD_SUBMODE }, "ARMED", "x")).toEqual({
      ok: false,
      error: PAYLOAD_MODE_REJECT_MESSAGE,
    });
    expect(buildGravityIdSendGoalPayload({ ...form, mode: 9 }, "ARMED", "x").ok).toBe(false);
    expect(buildGravityIdSendGoalPayload({ ...form, settleTimeS: Number.NaN }, "ARMED", "x")).toEqual({
      ok: false,
      error: "Goal 数值必须为有限值",
    });
    expect(buildGravityIdSendGoalPayload({ ...form, maxEffortNm: -1 }, "ARMED", "x")).toEqual({
      ok: false,
      error: "Goal 数值不得为负",
    });
    expect(MODE_PAYLOAD_SUBMODE).toBe(1);
  });
});

describe("gravityIdentificationLogic parse feedback / result", () => {
  it("parses feedback and result payloads", () => {
    const feedback = parseGravityIdFeedback({
      phase: 5,
      pose_index: 3,
      pose_count: 12,
      active_joint_mask: 63,
      residual_nm: [0.1, 0.2, 0, 0, 0, 0],
      measured_effort_nm: [1, 2, 0, 0, 0, 0],
      model_effort_nm: [0.9, 1.8, 0, 0, 0, 0],
      rmse_running: 0.12,
      fault_code: 0,
      message: "capturing",
    }, 1000);
    expect(feedback).toMatchObject({
      phase: 5,
      poseIndex: 3,
      poseCount: 12,
      rmseRunning: 0.12,
      message: "capturing",
      receivedAt: 1000,
    });

    expect(parseGravityIdFeedback({ phase: "x" })).toBeNull();
    expect(parseGravityIdFeedback({ phase: 1, residual_nm: [Number.NaN] })).toBeNull();

    const result = parseGravityIdResult({
      success: true,
      fault_code: 0,
      gravity_scales: [1, 1, 1, 1, 1, 1],
      torque_biases_nm: [0, 0, 0, 0, 0, 0],
      rmse_per_joint: [0.01, 0.02, 0.01, 0.03, 0.01, 0.01],
      rmse_total: 0.04,
      yaml_path: "/tmp/g.yaml",
      message: "ok",
    });
    expect(result).toMatchObject({
      success: true,
      yamlPath: "/tmp/g.yaml",
      rmseTotal: 0.04,
    });
    expect(parseGravityIdResult(null)).toBeNull();
    expect(faultCodeLabel(11)).toContain("命令丢失");
  });
});

it("does not let blank or zero limits silently choose ROS defaults or send invalid float32 goals", () => {
  for (const change of [{ jointMask: 0 }, { jointMask: 64 }, { jointMask: 1.2 }, { maxEffortNm: 10.01 },
    { settleTimeS: 61 }, { captureWindowS: 61 }, { commandTimeoutMs: 0 }, { maxVelocityRadS: 0.0001 }, { captureWindowS: 0 }, { settleTimeS: 1e300 }]) {
    expect(buildGravityIdSendGoalPayload({ ...defaultGravityIdGoalForm(), ...change }, "ARMED", "r").ok).toBe(false);
  }
  const form = { ...defaultGravityIdGoalForm(), jointMask: DEFAULT_JOINT_MASK, writeYaml: true, hotReload: true };
  expect(buildGravityIdSendGoalPayload(form, "ARMED", "req", "cmd")).toMatchObject({
    ok: true, payload: { request_id: "req", command_id: "cmd", joint_mask: 63, write_yaml: true, hot_reload: true },
  });
});

it("checks six numeric axes and distinguishes failed action placeholders from fitted parameters", () => {
  const zeros = [0, 0, 0, 0, 0, 0];
  const frame = { phase: 5, pose_index: 0, pose_count: 12, active_joint_mask: 30, fault_code: 0, rmse_running: 0,
    residual_nm: zeros, measured_effort_nm: zeros, model_effort_nm: zeros };
  expect(parseGravityIdFeedback({ ...frame, pose_index: 12 })).toBeNull();
  expect(parseGravityIdFeedback({ ...frame, phase: 200 })).toBeNull();
  expect(parseGravityIdFeedback({ ...frame, phase: 3 })?.modelEffortNm).toEqual([]);
  const result = { success: true, fault_code: 0, gravity_scales: [1, 2, 1, 1, 1, 1], torque_biases_nm: zeros,
    rmse_per_joint: zeros, rmse_total: 0 };
  for (const bad of [[1], [1, 2, 3, 4, "5", 6], [0, 0, 0, 0, 0, null], [1, 2, 3, 4, 5, Infinity]]) {
    expect(parseGravityIdFeedback({ ...frame, residual_nm: bad })).toBeNull();
    expect(parseGravityIdResult({ ...result, gravity_scales: bad })).toBeNull();
  }
  expect(parseGravityIdResult({ ...result, success: "true" })).toBeNull();
  expect(parseGravityIdResult({ ...result, success: false })?.gravityScales).toEqual([]);
  expect(parseGravityIdResult({ success: false, message: "rejected" })?.message).toBe("rejected");
  const exported = gravityActionReport(parseGravityIdResult(result)!, 2, 12);
  expect(exported.schema).toBe("rebotarm.identification.v1");
  expect(exported).not.toHaveProperty("gravity_run");
  const measured = parseGravityIdResult({ ...result, gravity_profile: 6,
    message: "fitted 4 joints; rejected joint-pose samples: 0\n第 1 姿 J1、J3 超过 0.030 rad，待复核\n第 12 姿 J3 超过 0.030 rad，待复核" })!;
  expect(gravityActionReport(measured, 2, 12).gravity_run).toEqual({
    drive: "MIT", range: "standard", profile: 6, rmse_total_nm: 0,
    tolerance_ceiling_by_joint_rad: [.055, .03, .055, .03, .03, .03],
    review: [{ pose: 1, joints: ["J1", "J3"] }, { pose: 12, joints: ["J3"] }],
  });
  for (const profile of [4, 5, 7, 8]) {
    const parsed = parseGravityIdResult({ ...result, gravity_profile: profile })!;
    expect(gravityActionReport(parsed, 2, 12).gravity_run).toEqual({
      profile, drive: profile >= 7 ? "POS_VEL" : "MIT", range: [5, 8].includes(profile) ? "wide" : "standard",
      tolerance_ceiling_by_joint_rad: Array(6).fill(.03), review: [], rmse_total_nm: 0,
    });
  }
  for (const invalid of ["6", 6.5, -1, 9]) expect(parseGravityIdResult({ ...result, gravity_profile: invalid })).toBeNull();
  expect(exported.joints).toHaveLength(6);
  expect(exported.joints[1]).toEqual({ name: "joint2", scale: 2, bias_nm: 0, rmse_nm: 0, count: 12, span: null, rejected: null });
  expect(exported.joints[0]).toHaveProperty("error");
  expect(exported.joints[0]).not.toHaveProperty("scale");
});

it("keeps the 10 N·m default and requires explicit capability to send any higher task cap through 28 N·m", () => {
  const form = defaultGravityIdGoalForm();
  expect(form.maxEffortNm).toBe(10);
  const build = (maxEffortNm: number, supported: boolean) =>
    buildGravityIdSendGoalPayload({ ...form, maxEffortNm }, "ARMED", "req", "cmd", supported);
  expect(build(10, false)).toMatchObject({ ok: true, payload: { max_effort_nm: 10 } });
  expect(build(10.01, false)).toMatchObject({ ok: false, error: expect.stringMatching(/新版/) });
  for (const limit of [10.01, 24.3, 28]) {
    expect(build(limit, true)).toMatchObject({ ok: true, payload: { max_effort_nm: limit } });
  }
  for (const limit of [0, -1, Number.NaN, Infinity, 10.0000001, 28.0000001, 29]) {
    expect(build(limit, true).ok).toBe(false);
  }
});

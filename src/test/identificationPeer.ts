import type { BridgeEnvelope, RosControlStatus, TrajectoryDriveStatus } from "../types";
import type { Drive, Plan, Feedback, IdentificationSettings, ServerState } from "../identificationActionLogic";
import { tripleSchedule } from "../frictionSweepLogic";
import { basis, defaults } from "../identificationActionLogic";
import {
  buildWideRange,
  gravityStandardPoses,
  gravityWidePoses,
  armLimits,
  smallSweep,
} from "../identificationRangeLogic";

export const start = [-0.2, -0.7, -0.8, 0, 0, 0];
export const joints = Array.from({ length: 6 }, (_, j) => "joint" + (j + 1));
export const xml =
  "<robot>" +
  joints
    .map(
      (name, i) =>
        `<joint name="${name}" type="revolute"><limit lower="${[-2.8, -3.14, -3.14, -1.87, -1.57, -3.14][i]}" upper="${[2.8, 0, 0, 1.57, 1.57, 3.14][i]}"/></joint>`,
    )
    .join("") +
  "</robot>";
export const modelId = basis + "/" + "a".repeat(64);
export function environment(mode: Drive = "MIT") {
  const mit = mode === "MIT";
  const trajectoryDrive: TrajectoryDriveStatus = {
    managed: true,
    active: true,
    message: "",
    drive_mode: mode,
    joint_mask: 127,
    boot_id: "12345678901234567890",
    source_id: "987654321",
    control_epoch: 24,
    lease_id: mit ? 0 : 31,
    motor_speed_limit: 0.2,
    discovered: true,
    fresh: true,
    ready: true,
    motion_inhibited: false,
    hold_for_switch: false,
    identification_action_version: 2,
    gravity_table_version: 2,
    gravity_table_hold: false,
    identification_busy: false,
    identification_locked: false,
  };
  const jtc = "joint_trajectory_controller/JointTrajectoryController";
  const path = (names: string[]) => names.flatMap((j) => [j + "/position", j + "/velocity"]);
  const controllers: RosControlStatus = {
    manager: "/controller_manager",
    fresh: true,
    available: true,
    message: "",
    controllers: [
      {
        name: "joint_state_broadcaster",
        typeName: "joint_state_broadcaster/JointStateBroadcaster",
        claimedInterfaces: [],
      },
      { name: "arm_trajectory_controller", typeName: jtc, claimedInterfaces: path(joints) },
      { name: "gripper_trajectory_controller", typeName: jtc, claimedInterfaces: path(["gripper_finger_left_joint"]) },
      ...(mit
        ? [
            {
              name: "gravity_compensation_controller",
              typeName: "microros_stm32h723_bridge/GravityCompensationController",
              claimedInterfaces: joints.map((j) => j + "/effort"),
            },
          ]
        : []),
    ].map((row) => ({ ...row, state: "active" })),
  };
  return {
    connected: true,
    connectionKey: "sim-a",
    topic: "/stm32/joint_states",
    actionVersion: 2,
    urdf: xml,
    trajectoryDrive,
    controllers,
    hardwareMode: mit ? 0 : 1,
  };
}

export function startCheck() {
  return { ready: true, revision: 0, reason: "ready" as const, quiet_ms: 300, axis: 0, value: 0, invalidated: "" };
}

export function server(drive: Drive = "MIT"): ServerState {
  return {
    start_check: startCheck(),
    version: 2,
    gravity: "ready",
    friction: "ready",
    ready: true,
    owner: "",
    command_id: "",
    manager_pid: 100,
    drive,
    boot_id: "12345678901234567890",
    control_epoch: 24,
    locked: false,
  };
}

export function examplePlan(settings: IdentificationSettings = defaults("gravity", "MIT"), q = start): Plan {
  const gravity = "pose_count" in settings;
  const count = gravity ? settings.pose_count : 1;
  const wide = settings.profile === "wide";
  const targets = gravity
    ? wide
      ? gravityWidePoses(buildWideRange(xml).ranges, true, settings.pose_count)
      : gravityStandardPoses(settings.pose_count)
    : [q];
  const limits = gravity
    ? undefined
    : wide
      ? buildWideRange(xml, settings.axis - 1).ranges[0]
      : smallSweep(armLimits(xml), settings.axis - 1, q, settings.profile === "triple").plan;
  const speeds =
    !gravity && settings.profile === "triple"
      ? tripleSchedule(smallSweep(armLimits(xml), settings.axis - 1, q, true).plan!.profile!).blocks.map(
          (b) => b.target,
        )
      : [0.08, 0.16];
  return {
    session: {
      manager_pid: 100,
      boot_id: "12345678901234567890",
      source_id: "987654321",
      control_epoch: 24,
      lease_id: settings.drive === "MIT" ? 0 : 31,
    },
    kind: gravity ? "gravity" : "friction",
    ...(gravity && settings.drive === "POS_VEL" ? { motor_speed_limit: 0.2 } : {}),
    ...(gravity && settings.sampling_policy === "measured_j123"
      ? { tolerance_by_joint_rad: [0.055, 0.04, 0.065, 0.03, 0.03, 0.03] }
      : {}),
    settings,
    model_id: modelId,
    gravity_source: settings.drive === "MIT" ? "urdf" : "none",
    start_check: startCheck(),
    start_quiet_ms: 300,
    start_tolerance_rad: 0.03,
    preview_id: "c".repeat(32),
    drive: settings.drive,
    pose_count: count,
    scene: "move_group",
    gripper_m: 0.02,
    start: [...q],
    valid_for_s: 120,
    duration_s: gravity ? 12 * count : 16.7,
    peak_effort_nm: 7.54,
    clearance_mm: 98.4,
    ...(gravity ? { rank: 10, condition: count === 24 ? 21.93 : 37.71, worst_fold_condition: 45 } : {}),
    segments: targets.map((value, i) => ({
      index: i + 1,
      target: [...value],
      clearance_mm: 98.4 + i * 3.6,
      duration_s: 9.5,
      peak_effort_nm: 7.54,
      ...(limits ? { limits: [limits.lower, limits.upper], speeds } : {}),
    })),
  };
}

export function feedback(command_id: string, plan = examplePlan()): Feedback {
  return {
    command_id,
    kind: plan.kind,
    sequence: 2,
    session: plan.session,
    pose_count: plan.pose_count,
    pose_index: 0,
    terminal: false,
    target: plan.segments[0].target,
    stage: "CAPTURING",
    message: "已停稳，正在采样",
    goal_uuid: "f".repeat(32),
    position: [0.414474, -0.3, -0.299649, 0.3, 0.25, 0.35],
    velocity: [0.003, 0.001, 0.002, 0, 0, -0.002],
    reference: plan.segments[0].target,
    measured_effort_nm: [0.1, -3, 2, 0.3, 0.1, 0.02],
    model_effort_nm: [0, -3.1, 2.2, 0.29, 0.1, 0.02],
    residual_nm: [0.1, 0.1, -0.2, 0.01, 0, 0],
    target_speed: 0,
    raw_frames: 345,
    valid_frames: 39,
    selected_frames: 39,
    rejected_frames: 306,
    elapsed_s: 9.2,
    quiet_s: 1.5,
    clearance_mm: 107.5,
    axis: 2,
    band: 1,
    pairs: 0,
    source_ns: "1798475187260000000",
  };
}
export function terminal(command_id: string, plan = examplePlan()): BridgeEnvelope {
  const s = plan.settings;
  const rmse = (v: number[]) => {
    const fit = v.filter((_, i) => "joint_mask" in s && s.joint_mask & (1 << i));
    return Math.sqrt(fit.reduce((sum, x) => sum + x * x, 0) / fit.length);
  };
  const base = [0.02, 0.3, 0.28, 0.09, 0.07, 0.02],
    held = [0.02, 0.08, 0.03, 0.04, 0.03, 0.01],
    train = [0.02, 0.04, 0.02, 0.02, 0.02, 0.01];
  const selected = "pose_count" in s ? s.pose_count * 125 : plan.segments[0].speeds!.length * 140;
  const report = {
    kind: plan.kind,
    source: "live",
    command_id,
    raw_frames: 5000,
    selected_frames: selected,
    rejected_frames: 5000 - selected,
    outcome: "succeeded",
    stop_verified: true,
    schema: "rebotarm.identification.v2",
    applicable: true,
    model_id: plan.model_id,
    preview: plan,
    trace_id: "f".repeat(32),
    trace_complete: true,
    min_live_mm: "sampling_policy" in s ? 84.65 : 94,
    ...("pose_count" in s
      ? {
          basis,
          pose_count: s.pose_count,
          rank: 10,
          condition: plan.condition,
          joint_mask: s.joint_mask,
          beta: [-0.90628, -0.004, 0.57, -0.149, 0.142, -0.023, 0.079, 0.00007, 0.0025, -0.0007],
          review_poses: s.sampling_policy === "measured_j123" ? [3, 5] : s.relax_j13 ? [1] : [],
          baseline: base,
          held_out: held,
          rmse_per_joint: train,
          peak_held_out: 0.15,
          worst_fold_condition: 40,
          baseline_error: rmse(base),
          validation_error: rmse(held),
          training_error: rmse(train),
          windows: plan.segments.map((x, i) => ({
            pose: x.index,
            count: 125,
            stability: {
              position_span_rad: Array(6).fill(0.001),
              velocity_peak_rad_s: Array(6).fill(0.012),
              velocity_rms_rad_s: Array(6).fill(0.007),
              effort_std_nm: [0.01, 0.023, 0.012, 0.014, 0.013, 0.007],
              effort_span_nm: Array(6).fill(0.1),
              effort_slope_nm_s: [0.04, -0.01, 0.03, 0, -0.02, -0.04],
              effort_half_delta_nm: Array(6).fill(0.01),
            },
            position: !i && s.relax_j13 ? [0.414474, x.target[1], -0.299649, ...x.target.slice(3)] : x.target,
            first_ns: String(i * 3000000000 + 1),
            last_ns: String(i * 3000000000 + 2000000001),
            review_mask: !i && s.relax_j13 ? 5 : 0,
            ...(s.sampling_policy && { min_sample_clearance_mm: 84.65 }),
            ...(s.sampling_policy === "measured_j123" &&
              i === 2 && {
                position: [0.408751, -1.078622, -0.74445, 0.279812, -0.247005, 0.340085],
                review_mask: 5,
              }),
            ...(s.sampling_policy === "measured_j123" &&
              i === 4 && {
                position: [0.408751, -0.332074, -1.215571, 0.279812, 0.235943, -0.341611],
                review_mask: 7,
              }),
            nominal_effort_nm: [0, -3, 2, 0.25, 0.05, 0.01],
            measured_effort_nm: [0.01, -2.8, 2.1, 0.26, 0.06, 0.02],
          })),
        }
      : {
          axis: s.axis,
          profile: s.profile,
          bands: plan.segments[0].speeds!.map((target) => ({
            target,
            speed: target,
            torque: 0.15 + 0.25 * target,
            candidates: 681,
            edge: 34,
            unstable: 5,
            forward: 320,
            reverse: 322,
            matched: 74,
            count: 70,
          })),
          joints: joints.map((name, i) =>
            i !== s.axis - 1
              ? { name, error: "本轮未测量" }
              : {
                  name,
                  count: s.profile === "triple" ? 210 : 140,
                  rmse_nm: 0.001,
                  span: plan.segments[0].speeds!.at(-1)! - plan.segments[0].speeds![0],
                  coulomb_nm: 0.15,
                  viscous_nm_s_rad: 0.25,
                },
          ),
        }),
  };
  return {
    op: "identification_result",
    terminal: true,
    bridge_stop_verified: true,
    command_id,
    task_phase: "succeeded",
    stop_verified: true,
    success: true,
    message: "留姿验证通过，待人工复核",
    kind: plan.kind,
    report,
  };
}

export function poseEvent(tick: number, position = start, velocity = 0): BridgeEnvelope {
  return {
    op: "topic_message",
    topic: "/stm32/joint_states",
    data: {
      name: joints,
      position,
      velocity: Array(6).fill(velocity),
      effort: Array(6).fill(0.12),
      header: { stamp: { sec: 60 + Math.floor(tick / 50), nanosec: (tick % 50) * 20000000 } },
    },
  };
}

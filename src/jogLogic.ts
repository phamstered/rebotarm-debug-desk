import { moveTcpPose, type TcpTargetPose } from "./tcpPoseInteractionLogic";
import type { JogStep, JogArrival, JogAxis } from "./types";
import { TRAJECTORY_FEEDBACK_MAX_AGE_MS } from "./trajectoryLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

// Mirror the Bridge's arm start check. The gripper has separate feedback and units.
export const JOG_ARM_START_RAD_S = 0.05;
export const JOG_STABLE_MS = 200;
export const JOG_SAMPLE_GAP_MS = 250;
export function jogArmSpeed(state: { name?: string[]; position?: number[]; velocity?: number[] } | null) {
  const { name, position, velocity } = state ?? {};
  if (!Array.isArray(name) || !Array.isArray(position) || !Array.isArray(velocity) ||
      name.length !== position.length || name.length !== velocity.length || new Set(name).size !== name.length) return;
  let speed = 0;
  for (const joint of ARM_JOINT_NAMES) {
    const index = name.indexOf(joint);
    if (index < 0 || !Number.isFinite(position[index]) || !Number.isFinite(velocity[index])) return;
    speed = Math.max(speed, Math.abs(velocity[index]));
  }
  return speed;
}

export const linearAxes = ["x", "y", "z"] as const;
export const rotationAxes = ["roll", "pitch", "yaw"] as const;
export const axisNames = { x: "X", y: "Y", z: "Z", roll: "Roll", pitch: "Pitch", yaw: "Yaw", gripper: "夹爪" };
export const rotates = (axis: JogAxis) => rotationAxes.some((a) => a === axis);
export const displayScale = (axis: JogAxis) => (rotates(axis) ? 180 / Math.PI : 1000);
export const jogUnit = (axis: JogAxis) => (rotates(axis) ? "°" : "mm");
export function validJog(step: JogStep) {
  return (
    Object.hasOwn(axisNames, step.axis) &&
    (step.frame === "base" || (step.frame === "tool" && step.axis !== "gripper")) &&
    Number.isFinite(step.delta) &&
    step.delta !== 0 &&
    (!rotates(step.axis) || Math.abs(step.delta) < Math.PI) &&
    Number.isFinite(step.planning_time_s) &&
    step.planning_time_s > 0 &&
    step.planning_time_s <= 120
  );
}
export function jogLabel(step: JogStep) {
  const prefix = step.axis === "gripper" ? "" : step.frame === "tool" ? "工具 " : "基座 ";
  return (
    prefix +
    axisNames[step.axis] +
    (step.delta > 0 ? "+" : "−") +
    Number((Math.abs(step.delta) * displayScale(step.axis)).toFixed(2)) +
    " " +
    jogUnit(step.axis)
  );
}
export function parseJogArrival(step: JogStep, value?: JogArrival): JogArrival | undefined {
  // Native JSON transport can round a floating-point value by one ULP.
  if (
    !value ||
    value.axis !== step.axis ||
    value.frame !== step.frame ||
    !Number.isFinite(value.delta) ||
    Math.abs(value.delta - step.delta) > Math.abs(step.delta) * 1e-12 ||
    ![value.actual, value.error, value.tolerance].every(
      (v) => Number.isFinite(v * displayScale(step.axis)) && typeof v === "number",
    ) ||
    value.error < 0 ||
    value.tolerance <= 0 ||
    value.tolerance >
      Math.min(Math.abs(step.delta) * 0.25, step.axis === "gripper" ? 0.0005 : rotates(step.axis) ? 0.02 : 0.005) +
        1e-12
  )
    return;
  return value;
}
export function jogFresh(at?: number, now = performance.now()) {
  return at !== undefined && now >= at && now - at < TRAJECTORY_FEEDBACK_MAX_AGE_MS;
}
export function jogStepValue(text: string, rotation = false) {
  const value = Number(text);
  return /^(?:[0-9]+(?:[.][0-9]{0,2})?|[.][0-9]{1,2})$/.test(text) &&
    Number.isFinite(value) &&
    value > 0 &&
    (!rotation || value < 180)
    ? value
    : null;
}
export function jogTarget(start: TcpTargetPose, step: JogStep, bounds: string[]) {
  if (!validJog(step) || step.axis === "gripper") throw new Error("点动参数无效");
  const rotation = rotates(step.axis);
  const index = (rotation ? rotationAxes : linearAxes).findIndex((a) => a === step.axis);
  const target = moveTcpPose(start, index, step.frame, step.delta, rotation);
  target.position.forEach((v, i) => {
    const parse = (s: string, empty: number) =>
      s.trim() === "" ? empty : Number.isFinite(Number(s)) ? Number(s) : NaN;
    const min = parse(bounds[2 * i], -Infinity),
      max = parse(bounds[2 * i + 1], Infinity);
    if (!(min < max)) throw new Error("基座 " + linearAxes[i].toUpperCase() + " 范围无效");
    if (!Number.isFinite(v) || v * 1000 < min || v * 1000 > max)
      throw new Error("目标超出基座 " + linearAxes[i].toUpperCase() + " 范围");
  });
  return target;
}
export function jogFinger(position: number, delta: number, lower: number, upper: number) {
  const goal = position + delta;
  if (
    ![position, delta, lower, upper, goal].every(Number.isFinite) ||
    lower >= upper ||
    position < lower ||
    position > upper ||
    goal < lower - 1e-12 ||
    goal > upper + 1e-12
  )
    throw new Error("夹爪超出标定行程");
  return Math.min(upper, Math.max(lower, goal));
}

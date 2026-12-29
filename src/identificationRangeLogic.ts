import { MAX_WIDE_SAMPLES } from "./identificationDataLogic";
import type { TripleProfile } from "./frictionSweepLogic";
import { parseMotorUrdfRanges } from "./motorRangeLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

const gravityLower = [-1.2, -1.6, -1.8, -1, -1, -1.5];
const gravityUpper = [1.2, -.15, -.15, 1, 1, 1.5];
const microrad = (value: number) => Math.floor(value * 1e6 + .5);

type Interval = { axis: number; lower: number; upper: number };
export type WideRange = { ranges: Interval[]; preview: string; error: string };
const invalid = (error: string): WideRange => ({ ranges: [], preview: "", error });

export function armLimits(urdf: string): Pick<WideRange, "ranges" | "error"> {
  const model = parseMotorUrdfRanges(urdf);
  if (model.error) return invalid(model.error);
  const ranges: Interval[] = [];
  for (const [i, name] of ARM_JOINT_NAMES.entries()) {
    const joint = model.joints.get(name);
    if (joint?.type !== "revolute") return invalid(`URDF 需要独立的旋转关节 ${name}（revolute）`);
    const { min, max, reason } = joint.range;
    if (min === null || max === null) return invalid(`J${i + 1} 未取得有效限位，${reason}`);
    ranges.push({ axis: i, lower: min, upper: max });
  }
  return { ranges, error: "" };
}

/** Absence of a test axis means the full six-axis gravity motion, independent of the fit mask. */
export function buildWideRange(urdf: string, axis?: number): WideRange {
  if (axis !== undefined && !ARM_JOINT_NAMES[axis]) return invalid("测试轴无效");
  const model = armLimits(urdf);
  if (model.error) return invalid(model.error);
  const ranges: Interval[] = [];
  for (const { axis: i, lower: min, upper: max } of model.ranges) {
    if (axis !== undefined && axis !== i) continue;
    const margin = .05 * (max - min);
    const lower = Math.max(min + margin, axis === undefined ? gravityLower[i] : min + .01);
    const upper = Math.min(max - margin, axis === undefined ? gravityUpper[i] : max - .01);
    if (![lower, upper].every(value => Number.isSafeInteger(microrad(value))) || microrad(lower) >= microrad(upper)) {
      return invalid(`J${i + 1} 没有可用的大行程区间`);
    }
    if (axis !== undefined && upper - lower < .24) return invalid(`J${i + 1} 有效行程不足 0.24 rad`);
    ranges.push({ axis: i, lower, upper });
  }
  const preview = ranges.map(({ lower, upper }) => `${microrad(lower)}:${microrad(upper)}`).join(",");
  return { ranges, preview, error: "" };
}

export type SweepPlan = Interval & {
  profile?: TripleProfile;
  start: number;
  startUrad: number;
  direction: "negative" | "positive" | "centered";
};
type SmallSweep = { plan?: SweepPlan; error: string; suggestMiddle?: boolean };

function sweepDirection(start: number, min: number, max: number) {
  if (start < min || start > max) return;
  const negative = start - .12 >= min;
  const positive = start + .12 <= max;
  return negative && positive ? "centered" : negative ? "negative" : positive ? "positive" : undefined;
}

function tripleRoute(direction: SweepPlan["direction"], start: number, min: number, max: number): TripleProfile {
  if (direction === "centered") return "triple_both";
  if (direction === "negative") return start + .04 <= max ? "triple_negative_offset" : "triple_negative";
  return start - .04 >= min ? "triple_positive_offset" : "triple_positive";
}

// Mirror friction_direction in the stack. Only the Jetson ActionServer generates trajectory knots.
export function smallSweep(limits: ReturnType<typeof armLimits>, axis: number, positions?: readonly number[], triple = false): SmallSweep {
  const joint = limits.ranges[axis];
  if (!joint) return { error: limits.error || "测试轴无效" };
  if (positions?.length !== 6 || !positions.every(Number.isFinite)) return { error: "等待新鲜的六轴实测位置" };
  const start = positions[axis], startUrad = microrad(start);
  const min = joint.lower + .01, max = joint.upper - .01;
  if (!Number.isSafeInteger(startUrad) || min <= joint.lower || max >= joint.upper || max - min < .12) {
    return { error: "关节限位无法容纳小行程，请核对 URDF" };
  }
  const direction = sweepDirection(start, min, max);
  if (!direction) return {
    error: start < min || start > max ? "实测起点须距两端限位各至少 0.01 rad" : "两侧均不足以往返 0.12 rad",
    suggestMiddle: max - min >= .24,
  };
  const profile = triple ? tripleRoute(direction, start, min, max) : undefined;
  const rounded = startUrad / 1e6;
  if (((triple || direction !== "centered") && sweepDirection(rounded, min, max) !== direction) ||
      (profile && tripleRoute(direction, rounded, min, max) !== profile)) {
    return { error: "起点处于行程分界，请在区间内停稳后重新确认" };
  }
  return { error: "", plan: {
    axis, direction, start, startUrad, profile,
    lower: direction === "positive" ? start - (profile === "triple_positive_offset" ? .04 : 0) : start - .12,
    upper: direction === "negative" ? start + (profile === "triple_negative_offset" ? .04 : 0) : start + .12,
  } };
}

export function matchesSweep(confirmed: SweepPlan, current?: SweepPlan) {
  return current?.axis === confirmed.axis && current.direction === confirmed.direction && current.profile === confirmed.profile &&
    Math.abs(current.start - confirmed.startUrad / 1e6) <= .003 + 1e-12;
}

// The managed MIT preset has no dependency on move_group. Mirror arm/home
// in rebotarm.srdf and managed_gravity.hpp. Never use this as a motion target.
const managedHome = [0, -.01, -.01, 0, 0, 0];
const homeTolerance = .1;
export type WideStart = {
  issue: string;
  homeEntry?: { joints: string; peakAxis: number; deviation: number };
};

export function wideStartCheck(ranges: Interval[], positions?: readonly number[], managedHard?: Interval[]): WideStart {
  if (positions?.length !== 6 || !Array.from(positions).every(Number.isFinite)) return { issue: "等待新鲜的六轴实测位置" };
  const outside = ranges.filter(({ axis, lower, upper }) => positions[axis] < lower || positions[axis] > upper);
  const joints = outside.map(({ axis }) => "J" + (axis + 1)).join("、");
  const issue = joints ? joints + " 起点超出大行程区间" : "";
  if (!managedHard || ranges.length !== 6 || !issue) return { issue };
  if (managedHard.length !== 6) return { issue: "缺少六轴 URDF 硬限位" };
  for (const { axis, lower, upper } of managedHard) {
    if (!(positions[axis] >= lower && positions[axis] <= upper)) return { issue: `J${axis + 1} 实测起点超出 URDF 硬限位` };
    if (!(managedHome[axis] >= lower && managedHome[axis] <= upper)) return { issue: `J${axis + 1} HOME 超出 URDF 硬限位` };
  }
  // This is one six-joint HOME posture, not an axis-by-axis union of ranges.
  const errors = managedHome.map((home, axis) => Math.abs(positions[axis] - home));
  const deviation = Math.max(...errors);
  const peakAxis = errors.indexOf(deviation);
  if (deviation > homeTolerance) {
    const value = deviation.toFixed(6);
    const detail = Number(value) > homeTolerance ? ` ${value} rad，` : "";
    return { issue: `${issue}。J${peakAxis + 1} 距 HOME${detail}超过 ${homeTolerance} rad。区间外起步要求六轴均满足 HOME 容差` };
  }
  return { issue: "", homeEntry: { joints, peakAxis, deviation } };
}

export function wideStartIssue(ranges: Interval[], positions?: readonly number[]): string {
  return wideStartCheck(ranges, positions).issue;
}

// TABLE_Z0_V2. Mirror gravity_identification_path.hpp, including the
// shoulder and wrist exceptions for the larger travel.
const poseSigns = [
  [1, 1, 1, 1, 1, 1], [-1, 1, 1, -1, 1, -1],
  [1, -1, 0, 1, -1, 1], [-1, -1, 0, -1, -1, -1],
  [1, 1, -1, 1, 1, -1], [-1, 1, -1, -1, 1, 1],
  [1, -1, -1, 1, -1, -1], [-1, -1, -1, -1, -1, 1],
  [1, 0, 1, -1, 0, 1], [-1, 0, -1, 1, 0, -1],
  [0, 1, 0, 1, -1, 0], [0, -1, 0, -1, 1, 0],
];

// Independent endpoint check, never submitted as an executable path.
const extraSmall = [
    [0, 1, -1, -1, -1, -1],
    [0, 1, -1, -1, 1, -1],
    [0, 1, -1, -1, -1, 1],
    [0, 1, -1, 0, 1, 1],
    [0, 1, -1, -1, 0, -1],
    [0, 1, -1, 0, -1, -1],
    [0, 1, -1, 0, -1, 1],
    [0, -1, 0, 1, 1, -1],
    [0, 1, -1, -1, 0, 1],
    [0, -1, 0, 1, -1, -1],
    [0, -1, 0, 1, 1, 1],
    [0, 1, -1, 0, 1, -1],
];
const extraWide = [
    [0, 0.8, -0.8, 0, 0.8, -0.8],
    [0, -0.8, 0, 0.8, 0.8, 0.8],
    [0, 0.8, 0, -0.8, -0.8, 0],
    [0, 0.8, -0.8, 0, -0.8, -0.8],
    [0, 0.8, 0, -0.8, -0.8, -0.8],
    [0, 0.8, -0.8, 0.8, 0.8, -0.8],
    [0, -0.8, -0.8, 0.8, -0.8, 0.8],
    [0, 0.8, -0.8, 0.8, -0.8, 0.8],
    [0, 0, 0, 0.8, -0.8, 0.8],
    [0, 0.8, -0.8, 0, -0.8, 0.8],
    [0, 0.8, 0.8, -0.8, -0.8, 0.8],
    [0, 0, 0.8, -0.8, -0.8, 0.8],
];

export function gravityStandardPoses(count: 12 | 24 = 12) {
  const centers = [0, -.7, -.8, 0, 0, 0];
  const amplitudes = [.45, .4, .45, .3, .25, .35];
  return (count === 24 ? [...poseSigns, ...extraSmall] : poseSigns).map(signs => signs.map((sign, j) =>
    microrad(centers[j] + amplitudes[j] * sign) / 1e6));
}

export function gravityStart(positions?: number[]) {
  if (positions?.length !== 6 || !Array.from(positions).every(q =>
    Number.isFinite(q) && microrad(q) >= -2147483648 && microrad(q) <= 2147483647)) return;
  return positions.map(microrad).join(",");
}

export function matchesGravityStart(confirmed?: string, actual?: number[]) {
  if (!confirmed || !gravityStart(actual)) return false;
  const q = confirmed.split(",").map(Number);
  return q.length === 6 && actual!.every((value, j) => Math.abs(value - q[j] / 1e6) <= .003);
}

// The controller rounds range endpoints inward before forming midpoints.
function inward(x: number, upper: boolean) {
  const rounded = new Float32Array([x]);
  if (upper ? rounded[0] > x : rounded[0] < x) {
    const bits = new Uint32Array(rounded.buffer);
    bits[0] += (x < 0) === upper ? 1 : -1;
  }
  return rounded[0];
}

export function gravityWidePoses(ranges: Interval[], wire = false, count: 12 | 24 = 12) {
  const wide = poseSigns.map(row => row.slice());
  wide[0][2] = 0;
  wide[2] = [1, 0, -1, -1, -1, 1];
  wide[4][1] = wide[5][1] = -1;
  return (count === 24 ? [...wide, ...extraWide] : wide).map(signs => ranges.map(({ axis, lower, upper }) => {
    const lo = wire ? inward(lower, false) : lower;
    const hi = wire ? inward(upper, true) : upper;
    return signs[axis] === 1 ? hi : signs[axis] === -1 ? lo :
      (lo + hi) / 2 + signs[axis] * ((hi - lo) / 2);
  }));
}

export function wideSweepSeconds({ lower, upper }: Interval, start: number) {
  const approach = start === lower ? 0 : Math.max((start - lower) / .08, .8) + .7;
  return .5 + 4 * .7 + 2 * (upper - lower) * (1 / .08 + 1 / .16) + 2 * approach;
}

// Recording begins before the publish ACK and includes the end observation.
// Allow for the Bridge's five-second terminal window and the initial sample.
export function sweepFitsCapture(range: Interval, start: number) {
  const seconds = wideSweepSeconds(range, start);
  return Number.isFinite(seconds) && Math.ceil((seconds + 5) * 50) + 1 < MAX_WIDE_SAMPLES;
}

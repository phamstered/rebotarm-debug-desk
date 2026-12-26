import { MAX_WIDE_SAMPLES } from "./identificationDataLogic";
import { parseMotorUrdfRanges } from "./motorRangeLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

const gravityLower = [-1.2, -1.6, -1.8, -1, -1, -1.5];
const gravityUpper = [1.2, -.15, -.15, 1, 1, 1.5];
const microrad = (value: number) => Math.floor(value * 1e6 + .5);

type Interval = { axis: number; lower: number; upper: number };
export type WideRange = { ranges: Interval[]; preview: string; error: string };
const invalid = (error: string): WideRange => ({ ranges: [], preview: "", error });

/** Absence of a test axis means the full six-axis gravity motion, independent of the fit mask. */
export function buildWideRange(urdf: string, axis?: number): WideRange {
  if (axis !== undefined && !ARM_JOINT_NAMES[axis]) return invalid("测试轴无效");
  const model = parseMotorUrdfRanges(urdf);
  if (model.error) return invalid(model.error);
  const ranges: Interval[] = [];
  for (const [i, name] of ARM_JOINT_NAMES.entries()) {
    const joint = model.joints.get(name);
    if (joint?.type !== "revolute") return invalid(`URDF 需要独立的旋转关节 ${name}（revolute）`);
    const { min, max, reason } = joint.range;
    if (min === null || max === null) return invalid(`J${i + 1} 未取得有效限位，${reason}`);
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

export function wideStartIssue(ranges: WideRange["ranges"], positions?: readonly number[]): string {
  if (positions?.length !== 6 || !positions.every(Number.isFinite)) return "等待新鲜的六轴实测位置";
  const outside = ranges.filter(({ axis, lower, upper }) => positions[axis] < lower || positions[axis] > upper);
  return outside.length ? outside.map(({ axis }) => "J" + (axis + 1)).join("、") + " 起点超出大行程区间" : "";
}

// Wide pose order used by GravityIdentificationNode. Poses 5 and 6 take J2 low.
const poseSigns = [
  [1, 1, 1, 1, 1, 1], [-1, 1, 1, -1, 1, -1],
  [1, -1, 1, 1, -1, 1], [-1, -1, 1, -1, -1, -1],
  [1, -1, -1, 1, 1, -1], [-1, -1, -1, -1, 1, 1],
  [1, -1, -1, 1, -1, -1], [-1, -1, -1, -1, -1, 1],
  [1, 0, 1, -1, 0, 1], [-1, 0, -1, 1, 0, -1],
  [0, 1, 0, 1, -1, 0], [0, -1, 0, -1, 1, 0],
];

export function gravityWidePoses(ranges: Interval[]) {
  return poseSigns.map(signs => ranges.map(({ axis, lower, upper }) =>
    signs[axis] === 0 ? (lower + upper) / 2 : signs[axis] < 0 ? lower : upper));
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

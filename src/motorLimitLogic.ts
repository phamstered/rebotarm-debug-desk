import type { MotorControlCapabilities } from "./types";
import type { MotorRange } from "./motorRangeLogic";

export const MOTOR_LIMIT_MARGIN_RAD = 0.01;
const EMPTY_RANGE = "无可用目标范围";

/** Resolve raw motor radians, then reserve room at both ends for page targets. */
export function motorTargetRange(model: MotorRange, caps: MotorControlCapabilities | null, axis: number): MotorRange {
  const lower = caps?.supported ? caps.position_min[axis] : undefined;
  const upper = caps?.supported ? caps.position_max[axis] : undefined;
  const haveModel = model.min !== null && model.max !== null;
  const haveFirmware = Number.isFinite(lower) && Number.isFinite(upper) && lower! <= upper!;
  if (!haveModel && !haveFirmware) return model;
  let min = haveModel ? model.min! : lower!;
  let max = haveModel ? model.max! : upper!;
  if (haveFirmware && haveModel) {
    // Keep decimal URDF endpoints when firmware serialization represents the same
    // float32. This makes -2.8 + 0.01 display and validate as exactly -2.79.
    if (Math.fround(min) !== Math.fround(lower!)) min = Math.max(min, lower!);
    if (Math.fround(max) !== Math.fround(upper!)) max = Math.min(max, upper!);
  }
  // Discard arithmetic noise (e.g. -0.1 + 0.01); retain far more precision than
  // firmware float32, and still check the result against the actual bounds.
  min = Number((min + MOTOR_LIMIT_MARGIN_RAD).toPrecision(15));
  max = Number((max - MOTOR_LIMIT_MARGIN_RAD).toPrecision(15));
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max || (haveFirmware && (min < lower! || max > upper!))) {
    return { min: null, max: null, source: EMPTY_RANGE, reason: "有效行程不足以向内预留 0.01 rad" };
  }
  return { min, max, source: `${haveModel ? model.source : "固件"}${haveModel && haveFirmware ? " ∩ 固件" : ""} · 内缩 0.01` };
}

/** Additional page admission; the existing finite-value and firmware gates still apply. */
export function targetLimitError(positions: number[], mask: number, ranges: MotorRange[]): string | null {
  for (let i = 0; i < positions.length; i++) {
    if (!(mask & (1 << i))) continue;
    const range = ranges[i];
    if (range?.source === EMPTY_RANGE) return `joint${i + 1} ${range.reason}`;
    if (range?.min != null && range.max != null && (positions[i] < range.min || positions[i] > range.max)) {
      return `joint${i + 1} Position 超过页面目标范围（${range.min} 至 ${range.max} rad，已内缩 0.01 rad）`;
    }
  }
  return null;
}

/** Validate the editable text without silently changing the requested target. */
export function motorPositionDraft(value: string, range: MotorRange, axis: number): { error: string | null; correction?: number; boundary?: "上限" | "下限" } {
  if (!value.trim() || !Number.isFinite(Number(value))) return { error: `joint${axis + 1} Position 请填写有限数值` };
  const position = Number(value);
  const error = targetLimitError([position], 1, [range]);
  if (!error) return { error: null };
  const namedError = error.replace(/^joint1 /, `joint${axis + 1} `);
  if (range.min != null && range.max != null) {
    return { error: namedError, correction: position < range.min ? range.min : range.max, boundary: position < range.min ? "下限" : "上限" };
  }
  return { error: namedError };
}

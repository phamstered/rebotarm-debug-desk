import { describe, expect, it } from "vitest";
import { motorTargetRange, targetLimitError } from "./motorLimitLogic";
import type { MotorControlCapabilities } from "./types";

const bounds = [[-2.8, 2.8], [-3.14, 0], [-3.14, 0], [-1.87, 1.57], [-1.57, 1.57], [-3.14, 3.14], [-7.804318, 0.497253]];
const caps = {
  supported: true,
  position_min: bounds.map(([min]) => Number(Math.fround(min).toPrecision(9))),
  position_max: bounds.map(([, max]) => Number(Math.fround(max).toPrecision(9))),
} as MotorControlCapabilities;
const unknown = { min: null, max: null, source: "范围未知" };

describe("Motor page limits", () => {
  it.each(bounds.map(([min, max], axis) => ({ min, max, axis })))('insets joint$axis bounds in raw radians and accepts both new endpoints', ({ min, max, axis }) => {
    const range = motorTargetRange({ min, max, source: "URDF" }, caps, axis);
    expect(range.min).toBe(Number((min + 0.01).toPrecision(15)));
    expect(range.max).toBe(Number((max - 0.01).toPrecision(15)));
    expect(range.min!).toBeGreaterThan(caps.position_min[axis]);
    expect(range.max!).toBeLessThan(caps.position_max[axis]);
    for (const endpoint of [range.min!, range.max!]) expect(targetLimitError([endpoint], 1, [range])).toBeNull();
    for (const outside of [min, max, range.min! - 1e-7, range.max! + 1e-7]) expect(targetLimitError([outside], 1, [range])).toContain("超过页面目标范围");
  });
  it("uses the stricter actual firmware intersection, without treating distinct floats as equal", () => {
    const range = motorTargetRange({ min: -3, max: 3, source: "URDF" }, caps, 0);
    expect(range.min).toBeCloseTo(caps.position_min[0] + 0.01, 12);
    expect(range.max).toBeCloseTo(caps.position_max[0] - 0.01, 12);
    expect(range.source).toContain("∩ 固件");
  });
  it("uses either available range and preserves unknown legacy behavior", () => {
    expect(motorTargetRange(unknown, caps, 1)).toMatchObject({max: -0.01, source: "固件 · 内缩 0.01"});
    expect(motorTargetRange({min: -0.1, max: 0.2, source: "URDF"}, null, 0)).toMatchObject({min: -0.09, max: 0.19});
    expect(motorTargetRange(unknown, null, 0)).toEqual(unknown);
  });
  it.each([[0, 0.02], [4, 5], [-Infinity, Infinity]])("blocks an empty or invalid effective range %s..%s", (min, max) => {
    const range = motorTargetRange({ min, max, source: "URDF" }, min === -Infinity ? null : caps, 0);
    expect(range.min).toBeNull();
    expect(targetLimitError([0], 1, [range])).toContain("有效行程不足");
    expect(targetLimitError([0], 0, [range])).toBeNull();
  });
});

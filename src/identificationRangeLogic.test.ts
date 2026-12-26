import { describe, expect, it } from "vitest";
import { buildWideRange, gravityWidePoses, sweepFitsCapture, wideStartIssue, wideSweepSeconds } from "./identificationRangeLogic";

const xml = "<robot>" + Array.from({ length: 6 }, (_, axis) =>
  `<joint name="joint${axis + 1}" type="revolute"><limit lower="-2" upper="2"/></joint>`).join("") + "</robot>";

describe("identification range preview", () => {
  it("uses all six effective ranges and gravity pose combinations independent of the fitted axes", () => {
    const { preview, ranges } = buildWideRange(xml);
    expect(preview).toBe("-1200000:1200000,-1600000:-150000,-1800000:-150000,-1000000:1000000,-1000000:1000000,-1500000:1500000");
    const poses = gravityWidePoses(ranges);
    expect(poses).toHaveLength(12);
    expect(poses[4]).toEqual([1.2, -1.6, -1.8, 1, 1, -1.5]);
    expect(poses[5]).toEqual([-1.2, -1.6, -1.8, -1, 1, 1.5]);
    expect(poses[10]).toEqual([0, -.15, -.975, 1, -1, 0]);
    expect(wideStartIssue(ranges, [0, 0, 0, 0, 0, 0])).toContain("J2、J3");
    expect(wideStartIssue(ranges, [1.2, -.15, -1.8, 0, 0, 0])).toBe("");
  });

  it("uses only the selected axis for the friction start and accounts for the approach from that position", () => {
    const { ranges, preview } = buildWideRange(xml, 1);
    expect(preview).toEqual("-1800000:1800000");
    expect(wideStartIssue(ranges, [5, 1.8, 0, 0, 0, 0])).toBe("");
    expect(wideStartIssue(ranges, [5, 1.81, 0, 0, 0, 0])).toContain("J2");
    expect(wideStartIssue(ranges, undefined)).toContain("等待");
    expect(wideSweepSeconds(ranges[0], -1.8)).toBeCloseTo(138.3);
    expect(wideSweepSeconds(ranges[0], 0)).toBeCloseTo(184.7);
  });

  it("reserves time for terminal evidence even if the motion itself fits in 20,000 frames", () => {
    const axis = { axis: 5, lower: -3.24, upper: 3.24 };
    expect(wideSweepSeconds(axis, 2.8516)).toBeCloseTo(399.99);
    expect(sweepFitsCapture(axis, 2.8516)).toBe(false);
    expect(sweepFitsCapture({ axis: 5, lower: -2.826, upper: 2.826 }, 2.826)).toBe(true);
  });

  it("rejects incomplete, duplicate, unbounded or invalid arm limits, even on a non-test joint", () => {
    for (const bad of ["", "<robot/>", xml.replace("joint1", "joint2"), xml.replace("revolute", "continuous"),
      xml.replace("revolute", "prismatic"), xml.replace("-2", "NaN"), xml.replace("-2", "2"),
      xml.replace("<limit", "<mimic joint='joint2'/><limit")]) {
      expect(buildWideRange(bad, 5)).toMatchObject({ preview: "", ranges: [], error: expect.any(String) });
    }
    expect(buildWideRange(xml, 6).preview).toBe("");
    expect(buildWideRange(xml.replace('lower="-2"', 'lower="1.9"'), 0).error).toContain("0.24");
    expect(buildWideRange(xml.replace('lower="-2"', 'lower="1.9"')).preview).toBe("");
  });
});

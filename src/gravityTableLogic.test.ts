import { describe, expect, it } from "vitest";
import { gravityTableHeight, gravityTablePlan, TABLE_LIVE_MM, TABLE_PLAN_MM } from "./gravityTableLogic";
import { buildWideRange, gravityStandardPoses, gravityWidePoses } from "./identificationRangeLogic";

const home = [0, -.01, -.01, 0, 0, 0];
const oldThird = [.45, -1.1, -.35, .3, -.25, .35];
const model = "<robot>" + Array.from({length: 6}, (_, i) =>
  `<joint name="joint${i + 1}" type="revolute"><limit lower="${i === 1 || i === 2 ? -3.14 : -2}" upper="${i === 1 || i === 2 ? 0 : 2}"/></joint>`).join("") + "</robot>";

describe("automatic gravity table clearance", () => {
  it("checks the entire gripper envelope and rejects the V1 low pose", () => {
    const h = gravityTableHeight(oldThird);
    expect(h.link).toBe("gripper_finger_right");
    expect(h.mm).toBeCloseTo(-25.40322843, 5);
    const poses = gravityStandardPoses();
    poses[2] = oldThird;
    expect(gravityTablePlan(poses)(home).issue).toContain("第 3 姿");
  });

  it("previews twelve segments from the measured start for both V2 ranges", () => {
    const { ranges } = buildWideRange(model);
    for (const poses of [gravityStandardPoses(), gravityWidePoses(ranges, true)]) {
      const preview = gravityTablePlan(poses)(home);
      expect(preview.issue).toBe("");
      expect(preview.segments).toHaveLength(12);
      for (const segment of preview.segments) {
        expect(segment.mm).toBeGreaterThanOrEqual(84.6);
        expect(segment.gripperMm).toBeGreaterThanOrEqual(TABLE_PLAN_MM);
      }
    }
    expect(TABLE_PLAN_MM - TABLE_LIVE_MM).toBeGreaterThan(18);
  });

  it("checks low intermediate sweeps even with two clear endpoints and rechecks new starts", () => {
    const poses = gravityStandardPoses(), check = gravityTablePlan(poses);
    const lowSweep = [0, -1.6, -.6, 1.4, -1.5, -2.2];
    for (const q of [poses[0], lowSweep]) expect(gravityTableHeight(q).mm).toBeGreaterThan(TABLE_PLAN_MM);
    const preview = check(lowSweep);
    expect(preview.segments[0].gripperMm).toBeCloseTo(35.44091054, 5);
    expect(preview.issue).toContain("前往第 1 姿");
    expect(check(home).issue).toBe("");
  });

  it("refuses missing, malformed and excessive inputs without bypassing preflight", () => {
    const poses = gravityStandardPoses(), check = gravityTablePlan(poses);
    for (const q of [undefined, [], new Array(6), [NaN, 0, 0, 0, 0, 0], [11, 0, 0, 0, 0, 0]]) {
      expect(check(q).issue).not.toBe("");
    }
    expect(gravityTablePlan(poses.slice(1))(home).segments).toHaveLength(0);
    poses[3][2] = Infinity;
    expect(gravityTablePlan(poses)(home).issue).toContain("12 姿");
  });
});

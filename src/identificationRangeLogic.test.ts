import { describe, expect, it } from "vitest";
import { gravityStandardPoses, gravityStart, matchesGravityStart, armLimits, matchesSweep, smallSweep, buildWideRange, gravityWidePoses, sweepFitsCapture, wideStartCheck, wideStartIssue, wideSweepSeconds } from "./identificationRangeLogic";

const xml = "<robot>" + Array.from({ length: 6 }, (_, axis) =>
  `<joint name="joint${axis + 1}" type="revolute"><limit lower="-2" upper="2"/></joint>`).join("") + "</robot>";

describe("identification range preview", () => {
  it("mirrors the standard route and binds all six independently measured angles", () => {
    const poses=gravityStandardPoses();
    expect(poses).toHaveLength(12);
    expect(poses[0]).toEqual([.45,-.3,-.35,.3,.25,.35]);
    expect(poses[2]).toEqual([.45,-1.1,-.8,.3,-.25,.35]);
    expect(poses[3]).toEqual([-.45,-1.1,-.8,-.3,-.25,-.35]);
    expect(poses[4]).toEqual([.45,-.3,-1.25,.3,.25,-.35]);
    expect(poses[5]).toEqual([-.45,-.3,-1.25,-.3,.25,.35]);
    expect(poses[11]).toEqual([0,-1.1,-.8,-.3,.25,0]);
    const q=[0,-.7,-.8,0,0,0];
    expect(gravityStart(q)).toBe("0,-700000,-800000,0,0,0");
    expect(matchesGravityStart(gravityStart(q),[.003,...q.slice(1)])).toBe(true);
    expect(matchesGravityStart(gravityStart(q),[...q.slice(0,5),-.003001])).toBe(false);
    for (const invalid of [undefined,[],[1,2,3,4,5,NaN],new Array(6),[...q,0]]) {
      expect(gravityStart(invalid)).toBeUndefined();
      expect(matchesGravityStart(gravityStart(q),invalid)).toBe(false);
    }
  });
  it("uses all six effective ranges and gravity pose combinations independent of the fitted axes", () => {
    const { preview, ranges } = buildWideRange(xml);
    expect(preview).toBe("-1200000:1200000,-1600000:-150000,-1800000:-150000,-1000000:1000000,-1000000:1000000,-1500000:1500000");
    const poses = gravityWidePoses(ranges);
    expect(poses).toHaveLength(12);
    expect(poses[0][2]).toBe(-.975);
    expect(poses[2]).toEqual([1.2, -.875, -1.8, -1, -1, 1.5]);
    expect(poses[3][2]).toBe(-.975);
    expect(poses[4]).toEqual([1.2, -1.6, -1.8, 1, 1, -1.5]);
    expect(poses[5]).toEqual([-1.2, -1.6, -1.8, -1, 1, 1.5]);
    expect(poses[10]).toEqual([0, -.15, -.975, 1, -1, 0]);
    expect(wideStartIssue(ranges, [0, 0, 0, 0, 0, 0])).toContain("J2、J3");
    expect(wideStartIssue(ranges, [1.2, -.15, -1.8, 0, 0, 0])).toBe("");
  });

  it("only admits a complete HOME posture outside the managed gravity sampling intervals", () => {
    const model = xml.replace(/(name="joint[23]".*?lower=)"-2" upper="2"/g, '$1"-3.14" upper="0"');
    const hard = armLimits(model).ranges;
    const { ranges } = buildWideRange(model);
    const q = [-.0700, -.0105, -.0280, .0181, .0143, -.0158];
    expect(wideStartCheck(ranges, q, hard)).toEqual({
      issue: "", homeEntry: { joints: "J2、J3", peakAxis: 0, deviation: .07 },
    });
    expect(wideStartIssue(ranges, q)).toContain("J2、J3");
    expect(wideStartCheck(buildWideRange(model, 1).ranges, q, hard).issue).toContain("J2");
    expect(wideStartCheck(ranges, [1.2, -.7, -.8, 0, 0, 0], hard)).toEqual({ issue: "" });
    expect(wideStartCheck(ranges, [0, -.14, -.8, 0, 0, 0], hard).issue).toContain("HOME");
    expect(wideStartCheck(ranges, [0, -.01, -.8, 0, 0, 0], hard).issue).toContain("J3");
    expect(wideStartCheck(ranges, [0, .000001, -.01, 0, 0, 0], hard).issue).toContain("硬限位");
    expect(wideStartCheck(ranges, q, []).issue).toContain("硬限位");
    for (const bad of [undefined, [], new Array(6), [...q, 0], [0, -.01, 0, 0, 0, NaN]]) {
      expect(wideStartCheck(ranges, bad, hard).issue).toContain("等待");
    }
  });

  it("includes exactly 0.1 rad from HOME on each axis without rounding the live values", () => {
    const hard = armLimits(xml).ranges, { ranges } = buildWideRange(xml);
    const home = [0, -.01, -.01, 0, 0, 0];
    for (const j of home.keys()) {
      for (const sign of [-1, 1]) {
        const q = [...home];
        q[j] += sign * .1;
        expect(wideStartCheck(ranges, q, hard).homeEntry?.peakAxis).toBe(j);
        q[j] += sign * .000001;
        expect(wideStartCheck(ranges, q, hard).issue).toContain(`J${j + 1} 距 HOME 0.100001`);
      }
    }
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

describe("small friction sweeps", () => {
  const limits = armLimits(xml.replaceAll('lower="-2" upper="2"', 'lower="-3.14" upper="0"'));
  const plan = (q: number) => smallSweep(limits, 1, [0, q, 0, 0, 0, 0]);
  const triple = (q: number) => smallSweep(limits, 1, [0, q, 0, 0, 0, 0], true);
  it("binds the exact three-speed turn points and profile to a fresh start", () => {
    expect(triple(-1).plan).toMatchObject({ profile: "triple_both", lower: -1.12, upper: -.88 });
    expect(triple(-.068475).plan).toMatchObject({ profile: "triple_negative_offset", startUrad: -68475 });
    expect(triple(-.068475).plan?.upper).toBeCloseTo(-.028475);
    expect(triple(-3.07).plan?.lower).toBeCloseTo(-3.11);
    expect(triple(-3.07).plan?.profile).toBe("triple_positive_offset");
    expect(triple(-3.12).plan?.profile).toBe("triple_positive");
    expect(triple(-.01).plan?.profile).toBe("triple_negative");
    expect(triple(-.009).plan).toBeUndefined();
    expect(triple(-.0499996).error).toContain("分界");
    expect(matchesSweep(triple(-.051).plan!, triple(-.049).plan)).toBe(false);
    expect(matchesSweep(triple(-1).plan!, plan(-1).plan)).toBe(false);
  });
  it("prefers centered, otherwise turns back to the start from the free side", () => {
    expect(plan(-.01).plan).toMatchObject({ startUrad: -10000, lower: -.13, upper: -.01, direction: "negative" });
    expect(plan(-.13).plan).toMatchObject({ direction: "centered" });
    expect(plan(-3.12).plan).toMatchObject({ direction: "positive", lower: -3.12, upper: -3 });
    expect(plan(-.033761024).plan).toMatchObject({ direction: "negative", startUrad: -33761 });
    expect(plan(-.1299999).error).toContain("分界");
    expect(plan(-.0099999).suggestMiddle).toBe(true);
    expect(plan(-3.131).suggestMiddle).toBe(true);
    expect(plan(0).plan).toBeUndefined();
  });
  it("does not guess a direction when the model or measurement is invalid", () => {
    expect(smallSweep(armLimits(""), 1, Array(6).fill(0)).plan).toBeUndefined();
    expect(plan(NaN).plan).toBeUndefined();
    expect(smallSweep(limits, 2, [0]).plan).toBeUndefined();
    const narrow = armLimits(xml.replace('lower="-2" upper="2"', 'lower="-.1" upper=".1"'));
    expect(smallSweep(narrow, 0, Array(6).fill(0)).error).toContain("两侧");
  });
  it("binds direction, joint and preview to the original confirmation", () => {
    const saved = plan(-.033761).plan!;
    expect(matchesSweep(saved, plan(-.036761).plan)).toBe(true);
    expect(matchesSweep(saved, plan(-.036762).plan)).toBe(false);
    expect(matchesSweep(saved, { ...saved, axis: 2 })).toBe(false);
    expect(matchesSweep(saved, undefined)).toBe(false);
    expect(matchesSweep(plan(-.129).plan!, plan(-.131).plan)).toBe(false);
  });
});

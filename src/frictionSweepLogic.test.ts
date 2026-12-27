import { describe, expect, it } from "vitest";
import { tripleSchedule, type TripleProfile } from "./frictionSweepLogic";
import { fitIdentification, type IdentificationSample } from "./identificationFitLogic";
import { encodeSamples, parseSampleFile } from "./identificationDataLogic";

// Independent source timestamps, with a start delay, a late result, and
// deliberately misleading (but steady) entry/exit motion.
function capture(profile: TripleProfile, axis: number, speeds: number[], viscous = .6) {
  const { blocks, duration } = tripleSchedule(profile);
  const rows: IdentificationSample[] = [];
  const six = (v: number) => Array.from({ length: 6 }, (_, i) => i === axis ? v : 0);
  for (let n = 0; n * .02 < duration + .22; ++n) {
    const t = n * .02 - .08;
    const index = blocks.findIndex(b => b.start <= t && t < b.end);
    const block = blocks[index];
    const local = block ? t - block.start : t < blocks[0].start ? t - .5 : t - blocks[2].end;
    const reverse = block ? local > (block.end - block.start) / 2 : t > blocks[2].end;
    const elapsed = reverse && block ? local - (block.end - block.start) / 2 : local;
    const speed = block ? speeds[index] : .08;
    const v = elapsed > .4 && elapsed < 1.2 ? (reverse ? -speed : speed) : 0;
    rows.push({
      timeS: 1_800_000_000 + n * .02, position: six(v * (elapsed - .8)), velocity: six(v),
      effort: six(1.2 + Math.sign(v) * (block ? .4 : 8) + v * viscous),
    });
  }
  return rows;
}

describe("fixed three-speed measurement blocks", () => {
  it.each([
    ["triple_both", 20.92857143, 1, [.08, .14, .2]],
    ["triple_positive_offset", 33.67777778, 2, [.06, .09, .16]],
    ["triple_negative_offset", 33.67777778, 2, [.06, .09, .16]],
    ["triple_negative", 24.26363636, 2, [.06, .11, .16]],
    ["triple_positive", 24.26363636, 2, [.06, .11, .16]],
  ] as const)("mirrors installed profile %s", (profile, seconds, rounds, speeds) => {
    const plan = tripleSchedule(profile);
    expect(plan.duration).toBeCloseTo(seconds, 6);
    expect(plan.rounds).toBe(rounds);
    expect(plan.blocks.map(b => b.target)).toEqual(speeds);
  });

  it.each([0, 1, 2, 3, 4, 5])("uses measured speeds for joint index %i even with narrowly separated intermediate levels", axis => {
    const profile = axis === 1 || axis === 2 ? "triple_negative_offset" : "triple_both";
    const sweep = { axis, profile, startUrad: 0 } as const;
    const raw = capture(profile, axis, [.073, .119, .165]);
    const replay = parseSampleFile(encodeSamples(raw, sweep));
    const fit = fitIdentification("friction", replay.samples, replay.frictionSweep)[axis];
    expect(fit.error).toBeUndefined();
    expect(fit.intercept).toBeCloseTo(.4, 5);
    expect(fit.slope).toBeCloseTo(.6, 5);
    expect(fit.pairing?.stages?.map(b => b.speed?.toFixed(3))).toEqual(["0.073", "0.119", "0.165"]);
    expect(fit.pairing?.stages?.every(b => b.count >= 3)).toBe(true);
    expect(fit.pairing?.stages?.reduce((n, b) => n + b.count, 0)).toBe(fit.count);
    expect(fit.pairing?.stages?.reduce((n, b) => n + b.matched!, 0)).toBe(fit.pairing?.matched);
    expect(fit).toEqual(fitIdentification("friction", raw, sweep)[axis]);
  });

  it("labels missing data, never pairs entry/exit or different stages, and keeps model rejection", () => {
    const sweep = { axis: 0, profile: "triple_both", startUrad: 0 } as const;
    const fit = (samples: IdentificationSample[]) => fitIdentification("friction", samples, sweep)[0];
    const missing = fit(capture(sweep.profile, 0, [.08, 0, .2]));
    expect(missing.error).toBeUndefined();
    expect(missing.pairing?.stages?.[1]).toEqual({ target: .14, count: 0, matched: 0 });
    const idle = fit(capture(sweep.profile, 0, [0, 0, 0]));
    expect(idle.count).toBe(0);
    expect(idle.slope).toBeUndefined();
    const oneWay = capture(sweep.profile, 0, [.12, .12, 0]);
    for (const row of oneWay) {
      if ((row.timeS - oneWay[0].timeS < 10.18) === (row.velocity[0] < 0)) row.velocity[0] = 0;
    }
    expect(fit(oneWay).count).toBe(0);
    expect(fit(capture(sweep.profile, 0, [.11, .11, .11])).slope).toBeUndefined();
    const declining = fit(capture(sweep.profile, 0, [.08, .14, .2], -1));
    expect(declining.error).toContain("下降");
    expect(declining.pairing?.stages).toHaveLength(3);
    expect(fit(oneWay.slice(0, 50)).error).toContain("时长");
  });

  it("keeps the initial count when a stage loses outliers", () => {
    const sweep = { axis: 0, profile: "triple_both", startUrad: 0 } as const;
    const raw = capture(sweep.profile, 0, [.08, .14, .2]);
    for (const row of raw) if (row.velocity[0] === .14 && row.position[0] > .01 && row.position[0] < .025) row.effort[0] += 3;
    const fit = fitIdentification("friction", raw, sweep)[0];
    const mid = fit.pairing!.stages![1];
    expect(mid.matched).toBeGreaterThan(mid.count);
    expect(mid.torque).toBeCloseTo(.4 + .14 * .6, 5);
    expect(fit.slope).toBeCloseTo(.6, 5);
  });
});

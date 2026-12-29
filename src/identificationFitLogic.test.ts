import { describe, expect, it } from "vitest";
import { exampleSamples } from "./identificationDataLogic";
import { gravityRows, predictGravity, solveWindows } from "./offlineGravityLogic";
import { gravityStandardPoses } from "./identificationRangeLogic";
import { fitIdentification, frictionMeasurements, type IdentificationSample } from "./identificationFitLogic";

const six = (value = 0) => Array<number>(6).fill(value);
function poses(angles: number[]) {
  const samples: IdentificationSample[] = [];
  for (const angle of angles) {
    for (let i = 0; i < 10; i++) {
      samples.push({
        timeS: samples.length * 0.04,
        position: six(angle),
        velocity: six(),
        gravity: [0, ...six(angle).slice(1)],
        effort: six(1.2 * angle - 0.15 + (i === 3 ? 5 : 0)),
      });
    }
  }
  return samples;
}

function passes(speeds: number[], coulomb = 0.12, viscous = 0.4) {
  const samples: IdentificationSample[] = [];
  for (const speed of speeds) {
    for (let i = 0; i <= 10; i++) {
      const q = speed * (i - 5) * 0.05;
      const torque = 0.8 + 3 * q + Math.sign(speed) * coulomb + viscous * speed;
      samples.push({
        timeS: samples.length * 0.05,
        position: [0, q, 0, 0, 0, 0],
        velocity: [0, speed, 0, 0, 0, 0],
        effort: [0, torque, 0, 0, 0, 0],
      });
    }
  }
  return samples;
}

// Simulate firmware's float32 decode of 16-bit position and 12-bit velocity.
// Keep the analytic torque so the speed contribution to fit error is isolated.
function feedback(j: number, speeds: number[], round = Math.floor) {
  function decode(value: number, bound: number, codes: number) {
    const raw = round((value + bound) / (2 * bound) * codes);
    return Math.fround(Math.fround(raw * (2 * bound) / codes) - bound);
  }
  return passes(speeds).map(row => ({
    timeS: 1_800_000_000 + row.timeS,
    position: six().map((_, axis) => decode(axis === j ? row.position[1] : 0, 12.5, 65535)),
    velocity: six().map((_, axis) => decode(axis === j ? row.velocity[1] : 0, axis < 3 ? 10 : 30, 4095)),
    effort: six().map((_, axis) => axis === j ? row.effort[1] : 0),
  }));
}

describe("six-axis identification", () => {
  it.each([12,24] as const)("recovers 10 parameters across %i poses, independent of capture frequency", n => {
    const beta = [-.91, -.004, .57, -.149, .142, -.024, .079, .0000007, .00251, -.00071];
    const data = gravityStandardPoses(n).map((q,i)=>Array.from({length:i+5},(_,k)=>{
      const position=q.map((v,j)=>v+Math.cos(j*k)*.001);
      return {timeS:i+k/50,position,velocity:six(),gravity:six(),effort:predictGravity(position,beta)};
    }));
    const fit = solveWindows(data);
    expect(fit.pose_count).toBe(n);
    expect(fit.rank).toBe(10);
    expect(fit.condition).toBeCloseTo(n === 12 ? 37.7088 : 21.9251,0);
    expect(fit.validation_error).toBeLessThan(1.e-10);
    fit.beta.forEach((b,i)=>expect(b).toBeCloseTo(beta[i],9));
    expect(gravityRows(data[0][0].position)[0]).toEqual(Array(10).fill(0));
    const corrupt = structuredClone(data);
    for(const row of corrupt[3]) row.effort[2]+=18;
    const test = solveWindows(corrupt);
    expect(test.held_out[2]).toBeGreaterThan(1);
    expect(test.beta[0]).toBeCloseTo(beta[0],1);
  });

  it("merges repeated stationary holds, does not use sentinels for an unobservable fit", ()=>{
    const samples = exampleSamples("gravity");
    samples.push(...samples.slice(0,20).map(s=>({...s,timeS:s.timeS+20})));
    const fits=fitIdentification("gravity",samples);
    expect(fits).toHaveLength(6);
    expect(fits[0].solution?.pose_count).toBe(12);
    expect(fits[0].slope).toBeUndefined();
    expect(fits[0].intercept).toBeUndefined();
    expect(fits[0].solution?.validation_error).toBeLessThan(.01);
  });

  it("does not piece together short windows separated by feedback loss or motion on another axis", () => {
    const samples = poses([-1, 0, 1, 2, 3]);
    for (const sample of samples.slice(35)) sample.timeS += 0.5;
    samples[45].velocity[4] = 0.05;
    expect(fitIdentification("gravity", samples)[1]).toMatchObject({ count: 3, rejected: 20 });
    expect(fitIdentification("gravity", samples)[1].error).toContain("4 个");
  });

  it("does not turn continuous low-speed drift into multiple static observations", () => {
    const samples = poses([-1, 0, 1, 2, 3, 4, 5, 6]);
    samples.forEach((row, i) => {
      row.position = six(0.00075 * i);
      row.velocity = six(0.01875);
    });
    expect(fitIdentification("gravity", samples)[1].count).toBe(0);
  });

  it("rejects rank-deficient configurations instead of exporting a per-axis line", () => {
    const samples=poses([0,.1,.2,.3,.4,.5,.6,.7,.8,.9,1,1.1]);
    for (const s of samples) s.position.fill(0,1);
    const fit=fitIdentification("gravity",samples)[0];
    expect(fit.error).toContain("秩不足");
    expect(fit.solution).toBeUndefined();
  });

  it("matches each reverse pass only once, cancels varying gravity and trims torque spikes", () => {
    const samples = passes([0.08, -0.08, 0.08, -0.2, 0.2]);
    samples[5].effort[1] += 1;
    const fits = fitIdentification("friction", samples);
    expect(fits[1]).toMatchObject({ count: 17, rejected: 21 });
    expect(fits[1].slope).toBeCloseTo(0.4);
    expect(fits[1].intercept).toBeCloseTo(0.12);
    expect(fits[1].rmse).toBeCloseTo(0);
    expect(fits[1].span).toBeCloseTo(0.12);
    expect(fits[2].error).toContain("正反向");
  });

  it.each([0, 1, 2, 3, 4, 5])("distinguishes both sweep speeds despite quantization on axis index %i", j => {
    for (const round of [Math.floor, Math.round]) {
      const samples = feedback(j, [0.08, -0.08, 0.16, -0.16], round);
      const fit = fitIdentification("friction", samples)[j];
      expect(fit.error).toBeUndefined();
      expect(fit.count).toBe(18);
      // For a uniformly sampled ramp, quantizing position perturbs its
      // least-squares slope by at most 1.5 encoder steps / elapsed time.
      const bound = 1.5 * (25 / 65535) / 0.5;
      expect(Math.abs(fit.points[0].x - 0.08)).toBeLessThan(bound);
      expect(Math.abs(fit.points.at(-1)!.x - 0.16)).toBeLessThan(bound);
      expect(Math.abs(fit.intercept! - 0.12)).toBeLessThan(0.001);
      expect(fit.slope).toBeCloseTo(0.4, 2);
    }
  });

  it("treats one wrist feedback step as steady, but rejects two steps even on finer axes", () => {
    const jitter = feedback(5, [0.08, -0.08, 0.16, -0.16]);
    jitter.forEach((sample, i) => { if (i % 2) sample.velocity[5] += 60 / 4095; });
    expect(fitIdentification("friction", jitter)[5].count).toBe(18);
    for (const j of [0, 3]) {
      const samples = feedback(j, [0.08, -0.08], Math.round);
      for (const s of samples) {
        if (s.velocity[j] < 0) s.velocity[j] -= 2 * (j < 3 ? 20 : 60) / 4095;
      }
      expect(fitIdentification("friction", samples)[j].count).toBe(0);
    }
  });

  it("does not pair unlike passes or infer a second speed from quantization alone", () => {
    expect(fitIdentification("friction", feedback(4, [0.08, -0.16]))[4].count).toBe(0);
    // Decoded half-differences are ~0.0733 and ~0.1319, but travel differs by <0.05.
    const tooClose = feedback(4, [0.08, -0.08, 0.125, -0.125]);
    expect(fitIdentification("friction", tooClose)[4].error).toContain("两档");
  });

  it("requires bidirectional coverage at multiple speeds, repeatable pose and real travel", () => {
    expect(fitIdentification("friction", passes([0.08, 0.2]))[1].count).toBe(0);
    expect(fitIdentification("friction", passes([0.08, -0.08]))[1].error).toContain("两档");
    const samples = passes([0.08, -0.08, 0.2, -0.2]);
    for (const sample of samples) {
      if (sample.velocity[1] < 0) sample.position[3] = 0.2;
    }
    expect(fitIdentification("friction", samples)[1].count).toBe(0);
    for (const sample of samples) sample.position = six();
    expect(fitIdentification("friction", samples)[1].count).toBe(0);
    const coupled = passes([0.08, -0.08, 0.2, -0.2]);
    for (const sample of coupled) sample.velocity[2] = 0.1;
    expect(fitIdentification("friction", coupled)[1].count).toBe(0);
  });

  it("discards reversals, nonsteady motion and inverted torque", () => {
    const speeds = [0.08, -0.08, 0.2, -0.2];
    const samples = passes(speeds);
    samples.forEach((s, i) => { s.velocity[1] *= i % 2 ? 1.3 : 1; });
    expect(fitIdentification("friction", samples)[1].count).toBe(0);
    expect(fitIdentification("friction", passes(speeds, -0.1, -0.4))[1].error).toContain("摩擦参数");
    expect(fitIdentification("friction", passes(speeds, 0.1, -0.01))[1].slope).toBe(0);
  });

  it("rejects malformed arrays, non-finite values, missing model torques and non-monotonic time", () => {
    const samples = poses([0, 1, 2, 3]);
    samples[1].timeS = samples[0].timeS;
    expect(fitIdentification("gravity", samples)[0].error).toContain("时间");
    samples[1].timeS = 0.04;
    samples[1].gravity = undefined;
    expect(fitIdentification("gravity", samples)[1].error).toContain("模型力矩");
    samples[1].effort[1] = NaN;
    expect(fitIdentification("friction", samples)[1].error).toContain("有限值");
    samples[1].effort = [1, 2, 3];
    expect(fitIdentification("gravity", samples)[1].error).toContain("有限值");
  });
});

// A 50 Hz encoder moves consistently even while individual speed codes wobble.
// Synthetic data only. The model is independent of the recovery algorithm.
function noisyPasses(axis = 0, speeds = [.08, -.08, .16, -.16], viscous = .45) {
  const rows: IdentificationSample[] = [];
  const still = (axis + 3) % 6;
  for (const speed of speeds) {
    for (let i = 0; i <= 90; i++) {
      const t = (i - 45) * .02;
      const position = six(), velocity = six(), effort = six();
      position[axis] = Math.round((t * speed + .00045 * Math.sin(i * .8)) * 65535 / 25) * 25 / 65535;
      velocity[axis] = speed + .027 * Math.cos(i * .8);
      velocity[still] = i % 7 === 0 ? -.022 : 0;
      effort[axis] = .5 + .7 * position[axis] + Math.sign(speed) * .14 + viscous * speed;
      rows.push({ timeS: 1_800_000_000 + rows.length * .02, position, velocity, effort });
    }
  }
  return rows;
}

describe("friction under fluctuating speed feedback", () => {
  it.each([0, 1, 2, 3, 4, 5])("recovers two measured speeds and unique pairs on J%i (zero-based)", axis => {
    const rows = noisyPasses(axis);
    const fit = fitIdentification("friction", rows)[axis];
    expect(fit.error).toBeUndefined();
    expect(fit.count).toBeGreaterThan(25);
    expect(fit.span).toBeCloseTo(.08, 2);
    expect(fit.intercept).toBeCloseTo(.14, 2);
    expect(fit.slope).toBeCloseTo(.45, 1);
    expect(fit.rejected + 2 * fit.count).toBe(rows.length);
    expect(fit.count).toBeLessThanOrEqual(rows.filter(s => s.velocity[axis] < 0 && !s.velocity[(axis + 3) % 6]).length);
  });
  it("preserves observations but refuses a strongly decreasing friction curve", () => {
    const fit = fitIdentification("friction", noisyPasses(0, undefined, -.95))[0];
    expect(fit.count).toBeGreaterThanOrEqual(6);
    expect(fit.error).toContain("下降");
    expect(fit.slope).toBeUndefined();
    expect(fit.intercept).toBeUndefined();
    const bands = frictionMeasurements(fit);
    expect(bands).toHaveLength(2);
    expect(bands[0].count + bands[1].count).toBe(fit.count);
    expect(bands[0].speed).toBeCloseTo(.08, 2);
    expect(bands[1].speed).toBeCloseTo(.16, 2);
    expect(bands[0].torque).toBeGreaterThan(bands[1].torque);
  });
  it("describes the actual retained pairs, including missing, single and multiple measured speeds", () => {
    expect(frictionMeasurements(fitIdentification("friction", passes([.08]))[1])).toEqual([]);
    expect(frictionMeasurements(fitIdentification("gravity", poses([0, 1, 2, 3]))[1])).toEqual([]);
    const single = fitIdentification("friction", passes([.11, -.11]))[1];
    expect(single.error).toContain("两档");
    const [band] = frictionMeasurements(single);
    expect(band.count).toBe(single.count);
    expect(band.speed).toBeCloseTo(.11);
    expect(band.torque).toBeCloseTo(.12 + .4 * .11);
    const multi = fitIdentification("friction", passes([.11, -.11, .16, -.16, .25, -.25]))[1];
    const before = JSON.stringify(multi);
    const bands = frictionMeasurements(multi);
    expect(bands.map(b => b.speed.toFixed(2))).toEqual(["0.11", "0.16", "0.25"]);
    expect(bands.reduce((n, b) => n + b.count, 0)).toBe(multi.count);
    expect(JSON.stringify(multi)).toBe(before);
  });
  it("does not rescue one-way travel, a single speed or disjoint poses", () => {
    expect(fitIdentification("friction", noisyPasses(0, [.08, .16]))[0].count).toBe(0);
    expect(fitIdentification("friction", noisyPasses(0, [.08, -.08]))[0].error).toContain("两档");
    const rows = noisyPasses();
    for (const s of rows) if (s.velocity[0] < 0) s.position[5] += .02;
    expect(fitIdentification("friction", rows)[0].count).toBe(0);
  });
  it("never uses speed alone, stitches gaps or averages away reversals or sustained second-axis motion", () => {
    for (const change of [
      (s: IdentificationSample) => { s.position[0] = 0; },
      (s: IdentificationSample) => { s.velocity[0] *= 1.6; },
      (s: IdentificationSample, i: number) => { s.timeS += Math.floor(i / 8) * .25; },
      (s: IdentificationSample, i: number) => { if (!(i % 6)) s.velocity[0] *= -1; },
      (s: IdentificationSample, i: number) => { s.position[2] += .0015 * i; },
      (s: IdentificationSample, i: number) => { s.velocity[2] = i % 2 ? .07 : 0; },
    ]) {
      const samples = noisyPasses();
      samples.forEach(change);
      expect(fitIdentification("friction", samples)[0].count).toBe(0);
    }
  });
});

it.each([.05, .1, .15, .25])("does not turn a continuous %f rad/s² ramp into distinct plateaus", acceleration => {
  const rows: IdentificationSample[] = [];
  for (const direction of [1, -1]) {
    for (let i = 0; i <= .2 / acceleration * 50; i++) {
      const t = direction > 0 ? i / 50 : .2 / acceleration - i / 50;
      const v = direction * (.02 + acceleration * t);
      const position = six(), velocity = six(), effort = six();
      position[0] = .02 * t + acceleration * t * t / 2;
      velocity[0] = v;
      effort[0] = direction * .25 + v * .3;
      rows.push({ timeS: rows.length * .02, position, velocity, effort });
    }
  }
  expect(fitIdentification("friction", rows)[0].count).toBe(0);
});

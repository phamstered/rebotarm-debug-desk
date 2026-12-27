import { describe, expect, it } from "vitest";
import {
  encodeReport, encodeSamples, exampleSamples, MAX_BYTES, MAX_WIDE_SAMPLES, parseSampleFile, parseSamples, readArmSample, sweepOutcome,
} from "./identificationDataLogic";
import { fitIdentification } from "./identificationFitLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

const packet = {
  header: { stamp: { sec: 123, nanosec: 250000000 } },
  name: [...ARM_JOINT_NAMES].reverse(), position: [1, 2, 3, 4, 5, 6],
  velocity: [0, 0, 0, 0, 0, 0], effort: [-1, -2, -3, -4, -5, -6],
};
describe("identification data exchange", () => {
  it("preserves only the three-speed measurement metadata for offline replay", () => {
    const sweep = { axis: 1, profile: "triple_negative_offset", startUrad: -68475 } as const;
    const samples = [readArmSample(packet)];
    const text = encodeSamples(samples, sweep);
    expect(parseSampleFile(text)).toEqual({ samples, frictionSweep: sweep });
    expect(JSON.parse(text).friction_sweep).toEqual({ joint: "joint2", profile: sweep.profile, start_urad: -68475 });
    expect(parseSampleFile(encodeSamples(samples)).frictionSweep).toBeUndefined();
    for (const meta of [null, {}, { joint: "joint7" }, { profile: "custom" }, { start_urad: .1 }]) {
      const data = JSON.parse(text);
      data.friction_sweep = meta === null ? null : { ...data.friction_sweep, ...meta };
      if (meta && !Object.keys(meta).length) delete data.friction_sweep.start_urad;
      expect(() => parseSampleFile(JSON.stringify(data))).toThrow("三档");
    }
    expect(() => parseSampleFile(encodeSamples(exampleSamples("gravity"), sweep))).toThrow("三档");
  });
  it("orders axes by name, keeps source seconds and excludes the actuator in slot seven", () => {
    expect(readArmSample({ ...packet, name: [...packet.name, "finger"], position: [...packet.position, 7],
      velocity: [...packet.velocity, 0], effort: [...packet.effort, 0] })).toEqual({
      position: [6, 5, 4, 3, 2, 1], velocity: packet.velocity, effort: [-6, -5, -4, -3, -2, -1], timeS: 123.25,
    });
    for (const bad of [{ effort: [] }, { velocity: [0,0,0,null,0,0] }, { name: Array(6).fill("joint1") },
      { header: undefined }, { header: { stamp: { sec: 1, nanosec: 1e9 } } }]) {
      expect(() => readArmSample({ ...packet, ...bad })).toThrow();
    }
  });
  it("round trips both sample types and reports only estimated coefficients with explicit provenance", () => {
    for (const kind of ["friction", "gravity"] as const) {
      const samples = parseSamples(encodeSamples(exampleSamples(kind)));
      const fits = fitIdentification(kind, samples);
      const report = JSON.parse(encodeReport(kind, { source: "import", label: "file", samples }, fits));
      expect(report).toMatchObject({ schema: "rebotarm.identification.v1", kind, source: "import" });
      expect(report.joints.map((j: { name: string }) => j.name)).toEqual(ARM_JOINT_NAMES);
      if (kind === "friction") {
        expect(report.joints[1].coulomb_nm).toBeCloseTo(.072, 3);
        expect(report.joints[1].viscous_nm_s_rad).toBeCloseTo(.18, 3);
      } else {
        expect(report.joints[1].scale).toBeCloseTo(1.04, 2);
        expect(report.joints[0].error).toContain("跨度");
        expect(report.joints[0].scale).toBeUndefined();
      }
    }
  });
  it("round trips a full 50 Hz long sweep beyond the old file limit and enforces both caps", () => {
    const samples = Array.from({ length: MAX_WIDE_SAMPLES }, (_, i) => {
      const series = ARM_JOINT_NAMES.map((_, j) => Math.sin(i / 100 + j));
      return { timeS: i / 50, position: series, velocity: series, effort: series };
    });
    const file = encodeSamples(samples);
    expect(file.length).toBeGreaterThan(5 * 1024 * 1024);
    expect(file.length).toBeLessThan(MAX_BYTES);
    const rows = parseSamples(file);
    expect(rows).toHaveLength(MAX_WIDE_SAMPLES);
    expect(rows.at(-1)).toEqual(samples.at(-1));
    expect(() => parseSamples(encodeSamples([...samples, { ...samples[0], timeS: 500 }]))).toThrow("20000");
    expect(() => parseSamples(" ".repeat(MAX_BYTES + 1))).toThrow("16 MiB");
  });
  it("rejects duplicate time, mixed models, missing values, wrong order and excessive inputs", () => {
    const [a,b] = exampleSamples("gravity");
    for (const bad of [[a, a], [a, { ...b, gravity: undefined }], [{ ...a, position: [0] }],
      [{ ...a, effort: [1,1,1,1,1,null] }], [], Array(MAX_WIDE_SAMPLES + 1).fill({})]) {
      expect(() => parseSamples(JSON.stringify({ schema: "rebotarm.samples.v1", joints: ARM_JOINT_NAMES, samples: bad }))).toThrow();
    }
    expect(() => parseSamples(encodeSamples([a]).replace("joint1", "joint7"))).toThrow();
  });
  it.each([
    ["succeeded", "jtc_succeeded"], ["canceled", "jtc_canceled"], ["failed", "jtc_aborted"],
    ["failed", "not_published"], ["canceled", "output_disabled"],
  ])("requires both %s and %s on the matching terminal", (task_phase, evidence) => {
    const result = { op: "trajectory_task_state", terminal: true, command_id: "s", task_phase, evidence };
    expect(sweepOutcome(result, "s")).toBe(task_phase);
    for (const other of ["succeeded", "failed", "canceled"].filter(phase => phase !== task_phase)) {
      expect(sweepOutcome({ ...result, task_phase: other }, "s")).toBeUndefined();
    }
    expect(sweepOutcome(result, "different")).toBeUndefined();
    expect(sweepOutcome({ ...result, terminal: false }, "s")).toBeUndefined();
    expect(sweepOutcome({ ...result, op: "trajectory_command_ack", accepted: true }, "s")).toBeUndefined();
  });
  it("requires a terminal paired with its exact proof and identifier", () => {
    const done = { op: "trajectory_task_state", terminal: true, command_id: "s", task_phase: "succeeded", evidence: "target_observed" };
    expect(sweepOutcome(done, "s")).toBe("succeeded");
    expect(sweepOutcome(done, "old")).toBeUndefined();
    for (const extra of [{ terminal: false }, { evidence: "published" }, { task_phase: "canceled" }, { op: "trajectory_cancel_ack" }]) {
      expect(sweepOutcome({ ...done, ...extra }, "s")).toBeUndefined();
    }
    expect(sweepOutcome({ ...done, task_phase: "canceled", evidence: "hold_observed" }, "s")).toBe("canceled");
  });
});

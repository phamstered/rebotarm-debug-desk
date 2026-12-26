import { describe, expect, it } from "vitest";
import {
  encodeReport, encodeSamples, exampleSamples, MAX_SAMPLES, parseSamples, readArmSample, sweepOutcome,
} from "./identificationDataLogic";
import { fitIdentification } from "./identificationFitLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

const packet = {
  header: { stamp: { sec: 123, nanosec: 250000000 } },
  name: [...ARM_JOINT_NAMES].reverse(), position: [1, 2, 3, 4, 5, 6],
  velocity: [0, 0, 0, 0, 0, 0], effort: [-1, -2, -3, -4, -5, -6],
};
describe("identification data exchange", () => {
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
  it("rejects duplicate time, mixed models, missing values, wrong order and excessive inputs", () => {
    const [a,b] = exampleSamples("gravity");
    for (const bad of [[a, a], [a, { ...b, gravity: undefined }], [{ ...a, position: [0] }],
      [{ ...a, effort: [1,1,1,1,1,null] }], [], Array(MAX_SAMPLES + 1).fill({})]) {
      expect(() => parseSamples(JSON.stringify({ schema: "rebotarm.samples.v1", joints: ARM_JOINT_NAMES, samples: bad }))).toThrow();
    }
    expect(() => parseSamples(encodeSamples([a]).replace("joint1", "joint7"))).toThrow();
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

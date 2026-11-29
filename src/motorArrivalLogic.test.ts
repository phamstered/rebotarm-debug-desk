import { describe, expect, it } from "vitest";
import { MotorArrivalTracker, hasArrivalTarget, type ArrivalFeedback } from "./motorArrivalLogic";
import type { BridgeEnvelope } from "./types";

const command: BridgeEnvelope = { op: "motor_command_v2", mode: 1, active_joint_mask: 2, position: [0, 0, 0, 0, 0, 0, 0] };
function feedback(ms: number, q = 0.009, v = 0): ArrivalFeedback {
  return { header: { stamp: { sec: 1 + Math.floor(ms / 1000), nanosec: (ms % 1000) * 1e6 } }, name: ["joint3", "joint2", "joint1"], position: [9, q, 9], velocity: [9, v, 9] };
}
function arrive(tracker: MotorArrivalTracker) {
  for (const ms of [0, 100, 200]) expect(tracker.observe(command, feedback(ms), ms)).toBe("settling");
  expect(tracker.observe(command, feedback(300), 300)).toBe("arrived");
}
describe("Motor arrival observation", () => {
  it("keeps the inclusive boundary at a nonzero target without accepting physical excess", () => {
    const tracker = new MotorArrivalTracker(), target = {...command, position:[0, 0.3, 0, 0, 0, 0, 0]};
    for (const ms of [0,100,200,300]) tracker.observe(target, feedback(ms,0.31),ms);
    expect(tracker.read(300)).toBe("arrived");
    expect(tracker.observe(target,feedback(400,0.310000001),400)).toBe("moving");
  });
  it.each([-0.01, 0.01, 0])("includes boundary %s with stationary advancing feedback", q => {
    const tracker = new MotorArrivalTracker();
    for (const ms of [0, 100, 200, 300]) tracker.observe(command, feedback(ms, q, 0.01), ms);
    expect(tracker.read(300)).toBe("arrived");
  });
  it("rejects a fast crossing or position just outside the band and requires another full dwell", () => {
    const tracker = new MotorArrivalTracker(); arrive(tracker);
    expect(tracker.observe(command, feedback(400, 0, 0.010001), 400)).toBe("moving");
    expect(tracker.observe(command, feedback(500, 0.010001), 500)).toBe("moving");
    for (const ms of [600, 700, 800]) expect(tracker.observe(command, feedback(ms), ms)).toBe("settling");
    expect(tracker.observe(command, feedback(900), 900)).toBe("arrived");
  });
  it("matches names, requires every selected joint, and rejects missing/duplicate/nonfinite data", () => {
    const tracker = new MotorArrivalTracker();
    expect(tracker.observe({...command, active_joint_mask: 3}, feedback(0), 0)).toBe("moving");
    for (const bad of [ {...feedback(100), velocity: []}, {...feedback(200), name: ["joint2", "joint2"]}, feedback(300, NaN), feedback(400, 0, Infinity), {...feedback(500), name: []} ]) {
      expect(tracker.observe(command, bad, 600)).toBe("waiting");
    }
  });
  it("duplicate frames cannot establish arrival or keep an arrived state fresh", () => {
    const tracker = new MotorArrivalTracker(); arrive(tracker);
    expect(tracker.observe(command, feedback(300), 799)).toBe("arrived");
    expect(tracker.observe(command, feedback(300), 800)).toBe("waiting");
    expect(tracker.observe(command, feedback(400), 900)).toBe("settling");
    expect(tracker.observe(command, feedback(400), 1200)).toBe("settling");
  });
  it("requires source and reception continuity and rejects rollback", () => {
    const tracker = new MotorArrivalTracker(); arrive(tracker);
    expect(tracker.observe(command, feedback(299), 400)).toBe("waiting");
    expect(tracker.observe(command, feedback(500), 500)).toBe("settling");
    expect(tracker.observe(command, feedback(900), 600)).toBe("settling");
    expect(tracker.observe(command, feedback(1000), 1000)).toBe("settling");
    tracker.reset();
    for (const ms of [0,100,200,300]) tracker.observe(command, feedback(ms / 100), ms);
    expect(tracker.read(300)).toBe("settling");
  });
  it("a new target cannot reuse the cached pre-submission frame", () => {
    const tracker = new MotorArrivalTracker(); arrive(tracker); tracker.reset(feedback(300));
    expect(tracker.observe(command, feedback(300), 400)).toBe("waiting");
    expect(tracker.observe(command, feedback(400), 500)).toBe("settling");
    tracker.reset(); expect(tracker.read(600)).toBe("waiting");
  });
  it("only stationary TRACK targets have an arrival predicate, with no command mutation", () => {
    const mit = {...command, op: "joint_command", velocity: 0}; expect(hasArrivalTarget(mit)).toBe(true);
    for (const p of [null, {...mit, velocity: 1}, {...command, mode: 0}, {...command, mode: 2}, {...command, active_joint_mask: 0}, {...command, position: 1}]) expect(hasArrivalTarget(p)).toBe(false);
    const copy = structuredClone(command); arrive(new MotorArrivalTracker()); expect(command).toEqual(copy);
  });
});

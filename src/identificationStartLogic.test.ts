import { describe, expect, it } from "vitest";
import { feedbackValue, StartMonitor, startIssue, validStartCheck } from "./identificationStartLogic";
import { examplePlan, start, startCheck, terminal } from "./test/identificationPeer";
import { readPlan, readReport, readTerminal } from "./identificationActionLogic";

const origin = 1_798_646_701_606_000_000n;
function fixture() {
  const gate = new StartMonitor();
  let now = origin;
  function step(q = 0, v = 0, dt = 10_000_000n) {
    now += dt;
    gate.observe(now, { position: [...start.slice(0, 5), q], velocity: [0, 0, 0, 0, 0, v] });
    expect(validStartCheck(gate.check)).toBe(true);
  }
  function run(n: number, q = 0) {
    for (let i = 0; i < n; ++i) step(q, -0.007326);
  }
  return { step, run, gate };
}

describe("source-time identification preflight", () => {
  it("does not round a rejection down to the inclusive limit", () => {
    expect(feedbackValue(-0.0200001)).toBe("-0.0200001");
    expect(feedbackValue(0.021978)).toBe("0.02198");
    expect(feedbackValue(0.02)).toBe("0.02000");
    expect(startIssue([0.0300001], [0])).toContain("0.0300001 rad");
    expect(startIssue([0.03], [0])).toBe("");
  });

  it("never rounds up a short interval, credits duplicates or bridges gaps", () => {
    const { step, gate } = fixture();
    step();
    for (let i = 0; i < 5; ++i) step(0, 0.02, 50_000_000n);
    step(0, -0.02, 49_999_999n);
    expect(gate.check.quiet_ms).toBe(299);
    step(0, 0, 0n);
    expect(gate.check.ready).toBe(false);
    step(0, -0.02, 1n);
    expect(gate.check).toMatchObject({ ready: false, quiet_ms: 300, reason: "history" });
    for (let i = 0; i < 34; ++i) step(0, 0.02, 50_000_000n);
    expect(gate.check.ready).toBe(true);
    step(0, 0, 50_000_001n);
    expect(gate.check).toMatchObject({ ready: false, reason: "gap", revision: 1 });
    step(0, 0, -1n);
    expect(gate.check.reason).toBe("feedback");
    step(NaN);
    expect(gate.diagnostics()).toBeUndefined();
  });

  it("separates a fresh quiet result from older velocity peaks on the same axis", () => {
    const { step, run, gate } = fixture();
    run(201);
    gate.watch(start);
    step(0, -0.021978);
    expect(gate.check).toMatchObject({ ready: false, reason: "speed", axis: 6, invalidated: "" });
    run(30);
    expect(gate.check.quiet_ms).toBe(290);
    run(1);
    expect(gate.check).toMatchObject({ ready: true, reason: "ready", axis: 0, value: 0 });
    expect(gate.diagnostics()!.recent).toEqual({ axis: 6, stamp: origin + 2_020_000_000n, velocity: -0.021978 });
    expect(gate.diagnostics()!.axes[5]).toEqual({ current: -0.007326, count: 1, peak: 0.021978, span: 0 });
    run(80);
    expect(gate.diagnostics()!.recent).toBeUndefined();
    expect(gate.diagnostics()!.axes[5].count).toBe(0);
  });

  it("distinguishes repeated excursions from a long quiet gap between two velocity peaks", () => {
    const { step, run, gate } = fixture();
    run(201);
    step(0.002);
    expect(gate.check.ready).toBe(true);
    step(-0.0001);
    expect(gate.check).toMatchObject({ ready: false, reason: "span", axis: 6 });
    run(48, -0.0001);
    expect(gate.check.reason).toBe("observing");
    run(88, 0.003);
    expect(gate.check.ready).toBe(false);
    run(48, -0.0001);
    expect(gate.check).toMatchObject({ ready: false, reason: "oscillation", axis: 6 });
    step(-0.0001, 0, 51_000_000n);
    run(80, -0.0001);
    expect(gate.check.ready).toBe(false);
    run(119, -0.0001);
    expect(gate.check).toMatchObject({ ready: false, reason: "history", value: 10 });
    run(1, -0.0001);
    expect(gate.check.ready).toBe(true);
  });

  it.each([-1, 1])(
    "restarts the full observation on a new excursion in direction %i without mislabeling drift",
    (sign) => {
      const { run, gate } = fixture();
      run(201);
      expect(gate.check.ready).toBe(true);
      run(40, sign * 0.003);
      run(40, sign * 0.006);
      run(1, sign * 0.009);
      expect(gate.check).toMatchObject({ ready: false, reason: "observing", value: 2000 });
      run(229, sign * 0.009);
      expect(gate.check).toMatchObject({ ready: false, quiet_ms: 290 });
      run(1, sign * 0.009);
      expect(gate.check.ready).toBe(true);
      run(2, sign * 0.012);
      expect(gate.check).toMatchObject({ ready: false, reason: "observing", value: 1990 });
      run(5, sign * 0.009);
      expect(gate.check.reason).toBe("observing");
      run(100, sign * 0.012);
      expect(gate.check.reason).toBe("oscillation");
      run(110, sign * 0.015);
      expect(gate.check).toMatchObject({ ready: false, reason: "observing" });
      run(121, sign * 0.015);
      expect(gate.check.ready).toBe(true);
    },
  );

  it("rejects malformed, stale or incomplete manager evidence", () => {
    const p = examplePlan();
    for (const field of [
      { ready: false },
      { reason: "fault" },
      { quiet_ms: 299 },
      { axis: 7 },
      { revision: -1 },
      { value: Infinity },
    ]) {
      expect(validStartCheck({ ...startCheck(), ...field })).toBe(false);
    }
    for (const change of [
      { start_quiet_ms: 200 },
      { start_tolerance_rad: 0.003 },
      { start_check: { ...startCheck(), invalidated: "expired" } },
    ])
      expect(() => readPlan({ ...p, ...change }, "gravity", p.settings)).toThrow();
  });

  it("validates per-axis window quality, shows partial evidence and reads older reports", () => {
    const p = examplePlan();
    const r = terminal("sim", p);
    const report = readReport(r.report, "gravity", "sim", p);
    if (report.kind !== "gravity") throw Error("expected gravity report");
    const raw = report.windows[0].stability!;
    for (const change of [
      { effort_std_nm: [1] },
      { effort_std_nm: Array(6).fill(-0.001) },
      { effort_std_nm: Array(6).fill(0.6) },
      { effort_span_nm: Array(6).fill(NaN) },
      { effort_slope_nm_s: Array(6).fill(Infinity) },
      { effort_half_delta_nm: Array(6).fill(0.5) },
      { velocity_peak_rad_s: Array(6).fill(0.02001) },
      { velocity_rms_rad_s: Array(6).fill(0.019) },
      { position_span_rad: undefined },
    ]) {
      const windows = report.windows.map((w) => ({ ...w, stability: { ...raw, ...change } }));
      expect(() => readReport({ ...report, windows }, "gravity", "sim", p)).toThrow();
    }
    const partial = readTerminal(
      {
        ...r,
        success: false,
        task_phase: "failed",
        report: {
          ...report,
          outcome: "failed",
          applicable: false,
          windows: report.windows.slice(0, 2),
        },
      },
      "gravity",
      "sim",
      p,
    );
    expect(partial?.windowReviews).toHaveLength(2);
    expect(partial?.report).toBeUndefined();
    const old = structuredClone(report);
    old.windows.forEach((w) => delete w.stability);
    expect(() => readReport(old, "gravity", "sim", p)).toThrow();
    delete old.preview.start_check;
    delete old.preview.start_tolerance_rad;
    delete old.preview.start_quiet_ms;
    expect(readReport(old, "gravity", "sim").kind).toBe("gravity");
    expect(() => readReport(old, "gravity", "sim", p)).toThrow();
  });
});

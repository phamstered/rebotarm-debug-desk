import { describe, expect, it } from "vitest";
import {
  canSuggestMeasured,
  readFeedback,
  readPlan,
  readReport,
  readServer,
  readTerminal,
  selectSampling,
  settingsIssue,
  defaults,
  stages,
  stageGroups,
  driveIssue,
  checkLocalPath,
  driveKey,
  matchesStart,
  type IdentificationSettings,
  type GravitySettings,
} from "./identificationActionLogic";
import { environment, examplePlan, feedback, server, start, terminal, xml } from "./test/identificationPeer";

const mit = environment();
const gravity = defaults("gravity", "MIT") as GravitySettings;
describe("identification actions v2", () => {
  it.each(["MIT", "POS_VEL"] as const)(
    "requires current controller claims and exact boot, epoch, lease for %s",
    (mode) => {
      const { trajectoryDrive: d, controllers: c, hardwareMode: h } = environment(mode);
      expect(driveIssue("gravity", d, c, h)).toBe("");
      expect(driveIssue("friction", d, c, h) === "").toBe(mode === "MIT");
      expect(driveKey(d)).toContain("12345678901234567890");
      for (const change of [
        { managed: false },
        { discovered: false },
        { fresh: false },
        { ready: false },
        { active: false },
        { joint_mask: 63 },
        { hold_for_switch: true },
        { motion_inhibited: true },
        { identification_locked: true },
        { identification_busy: true },
        { gravity_table_hold: true },
        { gravity_table_version: 1 },
        { identification_action_version: 1 },
        { boot_id: "18446744073709551616" },
        { control_epoch: 0 },
        { source_id: "" },
        { lease_id: mode === "MIT" ? 2 : 0 },
      ])
        expect(driveIssue("gravity", { ...d, ...change }, c, h)).not.toBe("");
      for (const invalid of [
        { ...c, fresh: false },
        { ...c, controllers: c.controllers.slice(1) },
        { ...c, controllers: [...c.controllers, c.controllers[0]] },
        { ...c, controllers: c.controllers.map((v, i) => (i === 1 ? { ...v, claimedInterfaces: [] } : v)) },
        { ...c, controllers: c.controllers.map((v, i) => (i === 2 ? { ...v, typeName: "unknown" } : v)) },
        { ...c, controllers: c.controllers.map((v, i) => (i === 1 ? { ...v, state: "inactive" } : v)) },
      ])
        expect(driveIssue("gravity", d, invalid, h)).not.toBe("");
      expect(driveIssue("gravity", d, c, 3)).not.toBe("");
      if (mode === "POS_VEL") {
        expect(driveIssue("gravity", d, mit.controllers, h)).not.toBe("");
        expect(driveIssue("gravity", d, c, 0)).not.toBe("");
      }
    },
  );

  it("validates every limit, profile, observable joint and feedback threshold", () => {
    expect(gravity).toMatchObject({ speed: 0.5, joint_mask: 30, pose_count: 12, relax_j13: false, max_effort_nm: 10 });
    const check = (patch: Partial<GravitySettings>) => settingsIssue({ ...gravity, ...patch }, mit.trajectoryDrive);
    for (const key of ["speed", "window_s", "settle_s", "max_effort_nm", "timeout_ms", "joint_mask", "pose_count"]) {
      for (const n of [0, -1, Infinity, NaN, 1e60]) expect(check({ [key]: n })).not.toBe("");
    }
    for (let mask = 0; mask <= 127; mask++)
      expect(check({ joint_mask: mask }) === "").toBe(mask > 0 && (mask & ~62) === 0);
    expect(check({ profile: "wide", relax_j13: true })).not.toBe("");
    expect(check({ relax_j13: true, pose_count: 24, max_effort_nm: 28 })).toBe("");
    for (const speed of [0.001, 0.15001, 0.5, 1, 2]) expect(check({ speed })).toBe("");
    expect(check({ speed: 2.0001 })).not.toBe("");
    expect(check({ timeout_ms: 251 })).not.toBe("");
    const pos = environment("POS_VEL");
    const settings = defaults("gravity", "POS_VEL", 0.08) as GravitySettings;
    expect(settings.speed).toBe(0.08);
    expect(settingsIssue({ ...settings, relax_j13: true }, pos.trajectoryDrive)).not.toBe("");
    expect(settingsIssue(settings, { ...pos.trajectoryDrive, motor_speed_limit: 0.06 })).not.toBe("");
  });

  it.each([12, 24] as const)("checks the POS_VEL lease and continuous sample proof for %i poses", (pose_count) => {
    const drive = environment("POS_VEL").trajectoryDrive;
    const base = defaults("gravity", "POS_VEL", 0.5) as GravitySettings;
    expect(base.speed).toBe(0.5);
    const cfg = selectSampling({ ...base, pose_count, speed: 0.2 }, "pos_vel_plateau");
    expect(cfg).toMatchObject({ relax_j13: false, settle_s: 0.3, window_s: 0.2 });
    expect(selectSampling(cfg, "strict")).toEqual({ ...base, pose_count, speed: 0.2 });
    expect(settingsIssue(cfg, drive)).toBe("");
    for (const change of [{ relax_j13: true }, { speed: 0.201 }, { window_s: 0.19 }, { settle_s: 0.29 }])
      expect(settingsIssue({ ...cfg, ...change }, drive)).not.toBe("");
    for (const motor_speed_limit of [0, NaN, Infinity, undefined])
      expect(settingsIssue(cfg, { ...drive, motor_speed_limit })).not.toBe("");
    expect(settingsIssue({ ...cfg, speed: 1.001 }, { ...drive, motor_speed_limit: 2 })).not.toBe("");
    expect(settingsIssue({ ...cfg, drive: "MIT" }, mit.trajectoryDrive)).not.toBe("");
    const plan = examplePlan(cfg);
    expect(readPlan(plan, "gravity", cfg)).toEqual(plan);
    for (const change of [{ motor_speed_limit: 0.199 }, { motor_speed_limit: undefined }, { tolerance_by_joint_rad: [] }])
      expect(() => readPlan({ ...plan, ...change }, "gravity", cfg)).toThrow();
    const r = terminal("short", plan).report;
    expect(readReport(r, "gravity", "short", plan).applicable).toBe(true);
    const report = readReport(r, "gravity", "short", plan);
    if (report.kind !== "gravity") throw new Error("expected gravity");
    for (const change of [
      { review_mask: 1 }, { count: 9 }, { last_ns: "200000000" }, { min_sample_clearance_mm: 79.9 },
      { min_sample_clearance_mm: undefined }, { position: report.windows[0].position.map(q => q + 0.0051) },
    ]) {
      const windows = [{ ...report.windows[0], ...change }, ...report.windows.slice(1)];
      expect(() => readReport({ ...report, windows }, "gravity", "short", plan)).toThrow();
    }
    const legacy = { ...base, speed: 0.15 };
    const old = examplePlan(legacy);
    delete old.motor_speed_limit;
    expect(readPlan(old, "gravity", legacy)).toEqual(old);
    expect(() => readPlan({ ...old, settings: base }, "gravity", base)).toThrow();
  });

  it("pins the gravity model used for friction and excludes it during gravity sampling", () => {
    const cfg = defaults("friction", "MIT");
    const p = { ...examplePlan(cfg), gravity_source: "regressor" as const, gravity_beta: Array(10).fill(0.12) };
    expect(readPlan(p, "friction", cfg)).toEqual(p);
    for (const beta of [undefined, [0.1], Array(10).fill(0), Array(10).fill(Infinity)])
      expect(() => readPlan({ ...p, gravity_beta: beta }, "friction", cfg)).toThrow();
    expect(() =>
      readPlan(
        { ...examplePlan(gravity), gravity_source: "regressor", gravity_beta: p.gravity_beta },
        "gravity",
        gravity,
      ),
    ).toThrow();
    const result = terminal("sweep", p);
    expect(readReport(result.report, "friction", "sweep", p).preview.gravity_beta).toEqual(p.gravity_beta);
    expect(() =>
      readReport(result.report, "friction", "sweep", { ...p, gravity_beta: Array(10).fill(0.15) }),
    ).toThrow();
  });

  it.each([12, 24] as const)("validates every target and bound across all %i poses", (n) => {
    for (const profile of ["standard", "wide"] as const) {
      const cfg = { ...gravity, pose_count: n, profile };
      const p = examplePlan(cfg);
      expect(readPlan(p, "gravity", cfg).segments).toHaveLength(n);
      const check = checkLocalPath(xml, cfg);
      expect(check(p.start, p)).toBe("");
      expect(readReport(terminal("sim", p).report, "gravity", "sim", p).preview.preview_id).toBe(p.preview_id);
      const wrong = structuredClone(p);
      wrong.segments[n - 1].target[1] += 0.001;
      expect(check(p.start, wrong)).not.toBe("");
      const low = structuredClone(p);
      low.segments[2].target = [0.45, -1.1, -0.35, 0.3, -0.25, 0.35];
      expect(() => readPlan(low, "gravity", cfg)).toThrow(/净空/);
      for (const invalid of [
        { segments: p.segments.slice(1) },
        { rank: 9 },
        { condition: 101 },
        { worst_fold_condition: 101 },
        { clearance_mm: 79.9 },
        { model_id: "a" },
        { preview_id: "x" },
        { valid_for_s: 121 },
        { scene: "unknown" },
        { settings: { ...cfg, joint_mask: 62 } },
        { segments: p.segments.map((x) => ({ ...x, target: p.segments[0].target })) },
      ])
        expect(() => readPlan({ ...p, ...invalid }, "gravity", cfg)).toThrow();
    }
  });
  it.each(["standard", "wide", "triple"] as const)(
    "preserves the %s sweep, checks the source URDF and axis",
    (profile) => {
      const cfg: IdentificationSettings = { drive: "MIT", axis: 2, profile, timeout_ms: 250, max_effort_nm: 10 };
      const p = examplePlan(cfg);
      const verify = checkLocalPath(xml, cfg);
      expect(readPlan(p, "friction", cfg)).toEqual(p);
      expect(verify(p.start, p)).toBe("");
      expect(readReport(terminal("f", p).report, "friction", "f", p).kind).toBe("friction");
      p.segments[0].limits![1] += 0.01;
      expect(verify(p.start, p)).not.toBe("");
      expect(verify([0, 0.5, 0, 0, 0, 0], p)).not.toBe("");
      p.segments[0].speeds = [];
      expect(() => readPlan(p, "friction", cfg)).toThrow();
    },
  );
  it.each([
    [-0.02, [0.06, 0.11, 0.16]],
    [-0.07, [0.06, 0.09, 0.16]],
    [-0.7, [0.08, 0.14, 0.2]],
  ] as const)("binds the triple schedule to the confirmed endpoints at %f rad", (q, speeds) => {
    for (const startAngle of [q, -3.14 - q]) {
      const cfg: IdentificationSettings = {
        drive: "MIT",
        axis: 2,
        profile: "triple",
        timeout_ms: 250,
        max_effort_nm: 10,
      };
      const plan = examplePlan(cfg, [0, startAngle, -0.8, 0, 0, 0]);
      expect(plan.segments[0].speeds).toEqual(speeds);
      expect(checkLocalPath(xml, cfg)(plan.start, plan)).toBe("");
      expect(readReport(terminal("side", plan).report, "friction", "side", plan).applicable).toBe(true);
      plan.segments[0].speeds = [0.06, 0.15, 0.16];
      expect(() => readPlan(plan, "friction", cfg)).toThrow();
    }
  });
  it.each([12, 24] as const)("binds measured posture, clearance and review axes for %i poses", (count) => {
    const cfg: GravitySettings = { ...gravity, pose_count: count, sampling_policy: "measured_j123" };
    const plan = examplePlan(cfg);
    expect(settingsIssue(cfg, mit.trajectoryDrive)).toBe("");
    expect(readPlan(plan, "gravity", cfg)).toEqual(plan);
    for (const change of [
      { sampling_policy: "auto" },
      { sampling_policy: null },
      { profile: "wide" },
      { relax_j13: true },
    ]) {
      const s = { ...cfg, ...change } as GravitySettings;
      expect(settingsIssue(s, mit.trajectoryDrive)).not.toBe("");
      expect(() => readPlan({ ...plan, settings: s }, "gravity", s)).toThrow();
    }
    expect(settingsIssue({ ...cfg, drive: "POS_VEL" }, environment("POS_VEL").trajectoryDrive)).not.toBe("");
    expect(() => readPlan({ ...plan, tolerance_by_joint_rad: undefined }, "gravity", cfg)).toThrow();
    expect(() => readPlan({ ...plan, tolerance_by_joint_rad: Array(6).fill(0.1) }, "gravity", cfg)).toThrow();
    expect(() => readPlan(plan, "gravity", gravity)).toThrow();
    const data = readReport(terminal("holds", plan).report, "gravity", "holds", plan);
    if (data.kind !== "gravity") throw Error("fixture");
    expect(data.review_poses).toEqual([3, 5]);
    expect(data.windows[2].review_mask).toEqual(5);
    const w = data.windows[4];
    expect(w.review_mask).toEqual(7);
    for (const change of [
      { review_mask: 5 },
      { review_mask: 8 },
      { min_sample_clearance_mm: 79.99 },
      { min_sample_clearance_mm: undefined },
      ...[0.055001, 0.040001, 0.065001, 0.030001, 0.030001, 0.030001].map((delta, j) => ({
        position: plan.segments[4].target.map((q, k) => (k === j ? q + delta : q)),
      })),
    ]) {
      const windows = data.windows.map((x, i) => (i === 4 ? { ...w, ...change } : x));
      expect(() => readReport({ ...data, windows }, "gravity", "holds", plan)).toThrow();
    }
    const friction = defaults("friction", "MIT");
    const mixed = { ...friction, sampling_policy: "measured_j123" } as IdentificationSettings;
    expect(settingsIssue(mixed, mit.trajectoryDrive)).not.toBe("");
    expect(() => readPlan({ ...examplePlan(friction), settings: mixed }, "friction", mixed)).toThrow();
  });
  it("limits sampling advice to stopped, compatible arrival faults inside the new bounds", () => {
    const cfg = { ...gravity, relax_j13: true };
    const failure = {
      command_id: "a",
      stage: "FAILED" as const,
      stopVerified: true,
      traceId: "a".repeat(32),
      incomplete: false,
      message: "换姿后等待到位超时（5 秒）。\nJ3 目标 -0.800000，实测 -0.744450，偏差 0.055550 rad",
    };
    expect(canSuggestMeasured(failure, cfg)).toBe(true);
    for (const change of [
      { stopVerified: false },
      { history: true },
      { incomplete: true },
      { traceId: undefined },
      { incomplete: undefined },
      { message: failure.message.replace("0.055550", "0.065001") },
      { message: failure.message.replace("J3", "J1") },
      { message: failure.message + "\nJ4 目标 0.3，实测 0.21，偏差 0.09 rad" },
      { message: failure.message + "\nJ2 目标 无效" },
      { message: "等待到位超时" },
    ])
      expect(canSuggestMeasured({ ...failure, ...change }, cfg)).toBe(false);
    expect(canSuggestMeasured(failure, { ...gravity, sampling_policy: "measured_j123" })).toBe(false);
  });
  it("keeps the inclusive 30 mrad preview gate and HOME check independent of sampling tolerance", () => {
    expect(matchesStart(start, start)).toBe(true);
    expect(matchesStart([0, -0.7, -0.8, 0, 0, 0], start)).toBe(false);
    expect(matchesStart([-0.2, -0.7, -0.8, 0.003, 0, 0], start)).toBe(true);
    expect(matchesStart([-0.2, -0.7, -0.8, 0.003001, 0, 0], start)).toBe(true);
    for (const sign of [-1, 1]) {
      for (let j = 0; j < 6; ++j) {
        const q = [...start];
        q[j] += sign * .03;
        expect(matchesStart(q, start)).toBe(true);
        q[j] += sign * .000001;
        expect(matchesStart(q, start)).toBe(false);
      }
    }
    expect(matchesStart([NaN, ...start.slice(1)], start)).toBe(false);
    const check = checkLocalPath(xml, { ...gravity, profile: "wide" });
    expect(check([0, -0.01, -0.01, 0, 0, 0])).toBe("");
    expect(check([0.101, -0.01, -0.01, 0, 0, 0])).toContain("HOME");
  });
  it("validates feedback identity, shape and stage, keeping all execution stages visible", () => {
    const row = feedback("job");
    expect(readFeedback(row, "gravity", "job")).toBe(row);
    for (const bad of [
      { command_id: "old" },
      { stage: "DONE" },
      { kind: "friction" },
      { position: [0] },
      { residual_nm: [0, 0, 0, 0, 0, Infinity] },
      { terminal: true },
      { goal_uuid: "" },
      { pose_index: 12 },
      { message: {} },
    ])
      expect(readFeedback({ ...row, ...bad }, "gravity", "job")).toBeUndefined();
    const all = [...stageGroups("gravity"), ...stageGroups("friction")].flatMap((s) => s.stages);
    for (const s of [
      "WAIT_ARRIVAL",
      "SETTLING",
      "CAPTURING",
      "FORWARD",
      "REVERSE",
      "PAIRING",
      "VALIDATING",
      "VERIFY_STOP",
    ])
      expect(all).toContain(s);
    expect(stages.LOCKED).toContain("锁定");
  });
  it("separates manager availability and motion ownership", () => {
    const reply = {
      op: "identification_server",
      kind: "gravity" as const,
      operation: "get_status" as const,
      bridge_busy: false,
      state: server(),
    };
    expect(readServer(reply, "gravity", "get_status").gravity).toBe("ready");
    expect(() => readServer(reply, "friction", "get_status")).toThrow();
    for (const invalid of [{ version: 1 }, { owner: "gravity" }, { locked: 0 }, { manager_pid: 0 }, { gravity: "up" }])
      expect(() => readServer({ ...reply, state: { ...reply.state, ...invalid } }, "gravity", "get_status")).toThrow();
  });
  it("rejects conflicting windows, inconsistent counts and unverified quality without dropping diagnostics", () => {
    const plan = examplePlan();
    const r = readReport(terminal("demo", plan).report, "gravity", "demo", plan);
    if (r.kind !== "gravity") throw Error("fixture");
    for (const change of [
      { selected_frames: 1 },
      { rejected_frames: 0 },
      { outcome: "canceled" },
      { stop_verified: false },
      { beta: Array(10).fill(0) },
      { peak_held_out: 1.001 },
      { worst_fold_condition: 101 },
      { validation_error: r.baseline_error },
      { review_poses: [1] },
      { windows: r.windows.map((w) => ({ ...w, first_ns: "1" })) },
      { windows: r.windows.map((w) => ({ ...w, review_mask: 2 })) },
      { preview: { ...plan, session: { ...plan.session, control_epoch: 2 } } },
    ])
      expect(() => readReport({ ...r, ...change }, "gravity", "demo", plan)).toThrow();
    expect(readReport({ ...r, applicable: false, peak_held_out: 1.1 }, "gravity", "demo", plan).applicable).toBe(false);
    const p = examplePlan(defaults("friction", "MIT"));
    const fr = readReport(terminal("fr", p).report, "friction", "fr", p);
    if (fr.kind !== "friction") throw Error("fixture");
    for (const invalid of [
      { matched: 1 },
      { edge: -1 },
      { count: 900 },
      { target: 0.05 },
      { speed: 0 },
      { forward: 0 },
      { candidates: 0 },
    ]) {
      const bad = structuredClone(fr);
      Object.assign(bad.bands[0], invalid);
      expect(() => readReport(bad, "friction", "fr", p)).toThrow();
    }
    fr.joints[fr.axis - 1].rmse_nm = 0.1;
    expect(() => readReport(fr, "friction", "fr", p)).toThrow();
    expect(readReport({ ...fr, applicable: false }, "friction", "fr", p).applicable).toBe(false);
  });
  it("requires terminal evidence, rejects mismatched proof and never upgrades diagnostic reports", () => {
    const plan = examplePlan();
    const ok = terminal("s", plan);
    expect(readTerminal(ok, "gravity", "s", plan)?.report).toBeDefined();
    for (const invalid of [
      { command_id: "x" },
      { kind: "friction" },
      { success: false },
      { terminal: false },
      { task_phase: "unknown" },
      { task_phase: "canceled" },
      { stop_verified: false },
      { bridge_stop_verified: false },
    ])
      expect(readTerminal({ ...ok, ...invalid }, "gravity", "s", plan)).toBeUndefined();
    for (const invalid of [
      { command_id: "x" },
      { rank: 9 },
      { beta: [0] },
      { trace_complete: false },
      { schema: "rebotarm.identification.v1" },
      { windows: [] },
      { preview: { ...plan, preview_id: "b".repeat(32) } },
      { baseline_error: NaN },
      { source: "example" },
    ]) {
      const value = readTerminal({ ...ok, report: { ...(ok.report as object), ...invalid } }, "gravity", "s", plan);
      expect(value?.stage).toBe("FAILED");
      expect(value?.report).toBeUndefined();
    }
    expect(readTerminal({ ...ok, task_phase: "failed", success: false }, "gravity", "s", plan)?.report).toBeUndefined();
  });
});

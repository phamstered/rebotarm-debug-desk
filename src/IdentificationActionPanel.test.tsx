import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeEnvelope } from "./types";
import { GravityIdentificationPage } from "./GravityIdentificationPage";
import { environment, examplePlan, feedback, poseEvent, server, start, terminal, xml } from "./test/identificationPeer";
import type { Drive, Plan } from "./identificationActionLogic";

const mock = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("./nativeWorkspaceLogic", async (original) => ({ ...(await original<object>()), nativeDesktop: () => true }));
vi.mock("./terminalLogLogic", async (original) => ({ ...(await original<object>()), useTerminalMessage: vi.fn() }));
vi.mock("./identificationDataLogic", async (original) => ({
  ...(await original<object>()),
  saveIdentificationFile: mock.save,
}));

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = async (name: string | RegExp) =>
  act(async () => {
    fireEvent.click(button(name));
  });
const tick = async (t: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(t);
  });
beforeEach(() => {
  vi.useFakeTimers();
  mock.save.mockReset().mockResolvedValue(true);
});
afterEach(() => vi.useRealTimers());
const confirm = () => screen.getByRole("checkbox", { name: /已核对/ });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
type Reply = (r: BridgeEnvelope) => Promise<BridgeEnvelope>;

async function setup(mode: Drive = "MIT", off = false) {
  const listeners = new Set<(row: BridgeEnvelope) => void>();
  const env = environment(mode);
  const state = server(mode);
  if (off) state.gravity = state.friction = "off";
  let plan: Plan;
  let id = "",
    n = 0;
  const overrides: Record<string, Reply> = {};
  const request = vi.fn(async (r: BridgeEnvelope): Promise<BridgeEnvelope> => {
    const fn = overrides[r.operation || r.op];
    if (fn) return fn(r);
    if (r.op === "identification_server" && (r.kind === "gravity" || r.kind === "friction")) {
      if (r.operation === "start_server") state[r.kind] = "ready";
      if (r.operation === "stop_server") state[r.kind] = "off";
      if (r.operation === "preview") plan = examplePlan(r.settings);
      return {
        op: r.op,
        kind: r.kind,
        operation: r.operation,
        bridge_busy: !!state.owner,
        state: r.operation === "preview" ? plan : { ...state },
      };
    }
    if (r.op === "identification_send_goal") {
      id = r.command_id!;
      return { op: "identification_send_goal_ack", command_id: id, accepted: true };
    }
    if (r.op === "identification_cancel")
      return { op: "identification_cancel_ack", command_id: r.command_id, accepted: true };
    if (r.op === "identification_task_status")
      return { op: r.op, command_id: r.command_id, known: true, terminal: false, status: "executing" };
    throw new Error("unexpected " + r.op);
  });
  const bridge = {
    request,
    onMessage(cb: (row: BridgeEnvelope) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  } as never;
  const props = { ...env, bridge, onSessionActiveChange: vi.fn(), onBusyChange: vi.fn() };
  function emit(row: BridgeEnvelope) {
    act(() => {
      for (const send of listeners) send(row);
    });
  }
  function sample(position = start, v = 0) {
    emit(poseEvent(++n, position, v));
  }
  const view = render(<GravityIdentificationPage {...props} />);
  for (let i = 0; i < 101; ++i) sample();
  await tick(100);
  const sent = (op: string) => request.mock.calls.map(([msg]) => msg).filter((msg) => msg.op === op);
  const goals = () => sent("identification_send_goal");
  async function arm() {
    expect(button(/预览路径|重新预览/)).toBeEnabled();
    await click(/预览路径|重新预览/);
    expect(button(/确认并开始/)).toBeDisabled();
    fireEvent.click(confirm());
    expect(button(/确认并开始/)).toBeEnabled();
  }
  async function run() {
    await arm();
    await click(/确认并开始/);
    return goals().at(-1)!.command_id!;
  }
  return { request, emit, sample, view, props, state, overrides, sent, goals, arm, run, plan: () => plan };
}

describe("shared identification action panels", () => {
  it.each(["gravity", "friction"] as const)("starts and stops just the %s service, never a motion", async (kind) => {
    const h = await setup("MIT", true);
    if (kind === "friction") await click("摩擦力辨识");
    expect(button("预览路径")).toBeDisabled();
    await click("启动服务");
    expect(h.state[kind]).toBe("ready");
    expect(button("预览路径")).toBeEnabled();
    await click("停止服务");
    expect(h.state[kind]).toBe("off");
    expect(h.goals()).toHaveLength(0);
    expect(h.sent("identification_server").filter((x) => x.operation !== "get_status")).toEqual([
      { op: "identification_server", kind, operation: "start_server" },
      { op: "identification_server", kind, operation: "stop_server" },
    ]);
    expect(h.sent("trajectory_command")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "自动重力任务" })).toBeNull();
  });

  it.each(["MIT", "POS_VEL"] as const)(
    "executes only the confirmed %s preview and shows the real state machine",
    async (mode) => {
      const h = await setup(mode);
      await click(/24 姿/);
      if (mode === "MIT") fireEvent.click(screen.getByLabelText(/J1、J3 放宽/));
      else expect(screen.queryByLabelText(/J1、J3 放宽/)).toBeNull();
      const id = await h.run();
      expect(h.goals()).toEqual([
        {
          op: "identification_send_goal",
          kind: "gravity",
          command_id: id,
          request_id: expect.any(String),
          confirmation: "ARMED",
          preview_id: h.plan().preview_id,
        },
      ]);
      expect(h.plan().settings).toMatchObject({
        pose_count: 24,
        drive: mode,
        joint_mask: 30,
        relax_j13: mode === "MIT",
      });
      const f = feedback(id, h.plan());
      h.emit({
        op: "identification_feedback",
        command_id: id,
        kind: "gravity",
        state: { ...f, sequence: 1, stage: "WAIT_ARRIVAL", message: "等待 J1、J3 到位" },
      });
      expect(screen.getByText("等待 J1、J3 到位")).toBeVisible();
      expect(screen.getByText("1 / 24")).toBeVisible();
      expect(screen.getByText("0.0355")).toHaveClass("id-warning");
      h.emit({ op: "identification_feedback", command_id: id, kind: "gravity", state: f });
      expect(screen.getByText("静态采样")).toBeVisible();
      expect(screen.getByRole("list", { name: "执行状态机" }).querySelector('[aria-current="step"]')).toHaveTextContent(
        "采样",
      );
      expect(button("摩擦力辨识")).toBeDisabled();
      expect(button("只读采样与复算")).toBeDisabled();
      h.emit(terminal("old", h.plan()));
      h.emit({ ...terminal(id, h.plan()), terminal: false });
      h.emit({ ...terminal(id, h.plan()), stop_verified: false });
      expect(
        within(screen.getByRole("navigation", { name: "辨识方式" })).getByRole("button", { name: "取消当前任务" }),
      ).toBeVisible();
      expect(button("取消当前任务")).toBeEnabled();
      h.emit(terminal(id, h.plan()));
      expect(screen.getByText("已完成")).toBeVisible();
      expect(screen.getByText("10 / 10")).toBeVisible();
      if (mode === "MIT") expect(screen.getByText(/第 1 姿超出/)).toBeVisible();
      await click("导出 v2 报告");
      const exported = JSON.parse(mock.save.mock.calls[0][1]);
      expect(exported).toMatchObject({ command_id: id, rank: 10, pose_count: 24 });
      expect(exported.beta).toHaveLength(10);
      expect(exported).not.toHaveProperty("gravity_scales");
      expect(h.sent("identification_heartbeat")).toHaveLength(0);
      expect(h.props.onSessionActiveChange).toHaveBeenLastCalledWith(false);
    },
  );

  it.each(["小行程", "大行程", "三档对照"])(
    "sends an axis-only %s request and reads Jetson pair statistics",
    async (profile) => {
      const h = await setup();
      await click("摩擦力辨识");
      await click(profile);
      await click("J3");
      const id = await h.run();
      expect(h.plan().settings).toMatchObject({
        axis: 3,
        profile: profile === "大行程" ? "wide" : profile === "三档对照" ? "triple" : "standard",
      });
      for (const [i, stage] of ["FORWARD", "REVERSE", "PAIRING"].entries()) {
        h.emit({
          op: "identification_feedback",
          command_id: id,
          kind: "friction",
          state: { ...feedback(id, h.plan()), stage, sequence: i + 1, axis: 3 },
        });
      }
      expect(screen.getByText("正反向配对")).toBeVisible();
      h.emit(terminal(id, h.plan()));
      expect(screen.getByText("0.1500")).toBeVisible();
      expect(screen.getAllByText("74 / 70")).toHaveLength(profile === "三档对照" ? 3 : 2);
      expect(h.sent("trajectory_command")).toEqual([]);
      expect(h.goals()[0]).not.toHaveProperty("settings");
    },
  );

  it("shows an editable speed outside advanced settings and invalidates confirmation on edits", async () => {
    const h = await setup();
    const input = screen.getByLabelText("换姿速度 rad/s");
    expect(input).toBeVisible();
    expect(input).toHaveValue(0.5);
    await h.arm();
    fireEvent.change(input, { target: { value: "2.01" } });
    expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
    expect(button("预览路径")).toBeDisabled();
    fireEvent.change(input, { target: { value: "0.63" } });
    await h.arm();
    expect(h.plan().settings).toMatchObject({ speed: 0.63 });
    expect(h.goals()).toHaveLength(0);
  });

  it("keeps POS_VEL strict by default and verifies the selected continuous window in the report", async () => {
    const h = await setup("POS_VEL");
    expect(screen.getByLabelText("换姿速度 rad/s")).toHaveValue(0.2);
    expect(screen.getByLabelText(/严格到位/)).toBeChecked();
    await h.arm();
    fireEvent.click(screen.getByLabelText(/连续短窗/));
    expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
    expect(screen.getByLabelText("静稳时间 s")).toBeDisabled();
    expect(screen.getByLabelText("采样窗口 s")).toHaveValue(0.2);
    fireEvent.click(screen.getByLabelText(/严格到位/));
    expect(screen.getByLabelText("静稳时间 s")).toHaveValue(1.5);
    expect(screen.getByLabelText("采样窗口 s")).toHaveValue(1);
    fireEvent.click(screen.getByLabelText(/连续短窗/));
    const id = await h.run();
    expect(h.plan().settings).toMatchObject({
      sampling_policy: "pos_vel_plateau",
      speed: 0.2,
      settle_s: 0.3,
      window_s: 0.2,
      relax_j13: false,
    });
    h.emit(terminal(id, h.plan()));
    expect(screen.getByText(/POS_VEL 连续短窗/)).toBeVisible();
    const quality = screen.getByLabelText("力矩稳定性评价");
    expect(quality).toHaveTextContent("最大标准差");
    expect(quality).toHaveTextContent("0.0230");
    fireEvent.click(within(quality).getByText("逐姿查看力矩波动与漂移"));
    const select = within(quality).getByLabelText("力矩稳定性姿态");
    fireEvent.change(select, { target: { value: "3" } });
    expect(select).toHaveValue("3");
    expect(within(quality).getByText(/半窗差N·m/)).toBeVisible();
    expect(within(quality).getByText(/优先复核第 1 姿 J6/)).toBeVisible();
    expect(within(quality).getByRole("table", { name: "六轴角度与速度统计" })).toBeVisible();
    fireEvent.click(screen.getByText(/查看 12 姿采样窗口/));
    expect(screen.getByText("采样最小净空 mm")).toBeVisible();
  });

  it("requires a fresh preview when changing sampling policy and shows measured J2 review", async () => {
    const h = await setup();
    expect(screen.getByLabelText(/严格到位/)).toBeChecked();
    await h.arm();
    fireEvent.click(screen.getByLabelText(/按实测姿态采样/));
    expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
    expect(h.goals()).toHaveLength(0);
    await click("大行程");
    expect(screen.queryByLabelText(/按实测姿态采样/)).toBeNull();
    await click("小行程");
    expect(screen.getByLabelText(/严格到位/)).toBeChecked();
    fireEvent.click(screen.getByLabelText(/按实测姿态采样/));
    const id = await h.run();
    expect(h.plan().settings).toMatchObject({ sampling_policy: "measured_j123", relax_j13: false });
    expect(h.plan().tolerance_by_joint_rad).toEqual([0.055, 0.04, 0.065, 0.03, 0.03, 0.03]);
    h.emit(terminal(id, h.plan()));
    expect(screen.getByText(/第 3、5 姿超出/)).toHaveTextContent("J1、J2、J3");
    fireEvent.click(screen.getByText(/查看 12 姿采样窗口/));
    expect(screen.getByText("采样最小净空 mm")).toBeVisible();
    expect(screen.getByText("J1、J2、J3")).toBeVisible();
  });
  it("offers a manual preview after a verified arrival timeout without changing settings", async () => {
    const h = await setup();
    fireEvent.click(screen.getByLabelText(/J1、J3 放宽/));
    const id = await h.run();
    h.emit({
      op: "identification_result",
      kind: "gravity",
      command_id: id,
      success: false,
      terminal: true,
      task_phase: "failed",
      bridge_stop_verified: true,
      stop_verified: true,
      message: "换姿后等待到位超时（5 秒）。第 3 姿，J3 目标 -0.800000，实测 -0.744450，偏差 0.055550 rad",
      report: { trace_id: "d".repeat(32), trace_complete: true, review_poses: [1, 2] },
    });
    expect(screen.getByText(/先检查是否碰桌/)).toBeVisible();
    expect(screen.getByLabelText(/J1、J3 放宽/)).toBeChecked();
    expect(h.goals()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /导出 v2/ })).toBeNull();
  });
  it("only permits friction on MIT and never arms in a browser or an outdated session", async () => {
    const h = await setup("POS_VEL");
    await click("摩擦力辨识");
    expect(button("预览路径")).toBeDisabled();
    expect(screen.getByText(/需要普通七轴 MIT/)).toBeVisible();
    await click("重力辨识");
    h.view.rerender(<GravityIdentificationPage {...h.props} actionVersion={1} />);
    expect(button("预览路径")).toBeDisabled();
    expect(h.goals()).toHaveLength(0);
  });

  it.each([
    "edit",
    "urdf",
    "epoch",
    "motion",
    "stale",
    "controller",
    "lock",
    "output",
    "playback",
    "hold",
    "off",
    "topic",
    "tab",
  ])("disarms on %s", async (change) => {
    const h = await setup();
    await h.arm();
    const p = h.props;
    switch (change) {
      case "edit":
        await click(/24 姿/);
        break;
      case "urdf":
        h.view.rerender(<GravityIdentificationPage {...p} urdf={xml + " "} />);
        break;
      case "epoch":
        h.view.rerender(
          <GravityIdentificationPage {...p} trajectoryDrive={{ ...p.trajectoryDrive, control_epoch: 26 }} />,
        );
        break;
      case "motion":
        h.sample(start, 0.03);
        break;
      case "stale":
        await tick(650);
        break;
      case "controller":
        h.view.rerender(<GravityIdentificationPage {...p} controllers={{ ...p.controllers, fresh: false }} />);
        break;
      case "lock":
        h.view.rerender(
          <GravityIdentificationPage {...p} trajectoryDrive={{ ...p.trajectoryDrive, identification_locked: true }} />,
        );
        break;
      case "output":
        h.view.rerender(<GravityIdentificationPage {...p} hardwareMode={3} />);
        break;
      case "playback":
        h.view.rerender(<GravityIdentificationPage {...p} liveBlocked="回放中" />);
        break;
      case "hold":
        h.view.rerender(
          <GravityIdentificationPage {...p} trajectoryDrive={{ ...p.trajectoryDrive, gravity_table_hold: true }} />,
        );
        break;
      case "off":
        await click("停止服务");
        break;
      case "topic":
        h.view.rerender(<GravityIdentificationPage {...p} topic="/other" />);
        break;
      case "tab":
        await click("摩擦力辨识");
        await click("重力辨识");
        break;
    }
    if (change === "motion") {
      expect(confirm()).not.toBeChecked();
      expect(confirm()).toBeDisabled();
      expect(button(/确认并开始/)).toBeDisabled();
    } else expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
    expect(h.goals()).toHaveLength(0);
  });
  it("rejects the latest changed feedback before the next render and never silently changes the thresholds", async () => {
    const h = await setup();
    await h.arm();
    const submit = button(/确认并开始/);
    h.sample([-0.2, -0.7, -0.8, 0.0301, 0, 0]);
    fireEvent.click(submit);
    expect(h.goals()).toHaveLength(0);
    expect(screen.getByText(/起点变化超过/)).toBeVisible();
    fireEvent.change(screen.getByLabelText("模型力矩上限 N·m"), { target: { value: "" } });
    expect(button("预览路径")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("模型力矩上限 N·m"), { target: { value: "28" } });
    expect(button("预览路径")).toBeEnabled();
  });
  it.each(["MIT", "POS_VEL"] as const)(
    "retains the %s preview on a single spike and never auto-rearms",
    async (mode) => {
      const h = await setup(mode);
      await h.arm();
      h.sample(start, -0.021978);
      expect(screen.getByText("预览保留 · 等待静稳")).toBeVisible();
      expect(screen.getByText(/0.02198 rad\/s/)).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(confirm()).toBeDisabled();
      for (let n = 0; n < 15; n++) h.sample(start, 0.02);
      expect(button(/确认并开始/)).toBeDisabled();
      h.sample(start, 0.02);
      expect(confirm()).toBeEnabled();
      expect(confirm()).not.toBeChecked();
      expect(button(/确认并开始/)).toBeDisabled();
      expect(screen.getByText(/本机最近一次超速.*J1 -0.02198 rad\/s.*早 320 ms/)).toBeVisible();
      expect(screen.queryByText(/须 ≤ 0.02 rad\/s。/)).toBeNull();
      expect(h.goals()).toHaveLength(0);
      fireEvent.click(confirm());
      await click(/确认并开始/);
      expect(h.goals()).toHaveLength(1);
      expect(h.sent("identification_server").filter((m) => m.operation === "preview")).toHaveLength(1);
    },
  );

  it("cancels consent on a spike even if React batches the entire recovery", async () => {
    const h = await setup();
    await h.arm();
    act(() => {
      h.sample(start, 0.021978);
      for (let i = 0; i < 18; i++) h.sample();
      fireEvent.click(button(/确认并开始/));
    });
    expect(confirm()).not.toBeChecked();
    expect(h.goals()).toHaveLength(0);
    expect(screen.getByText("预览就绪")).toBeVisible();
  });

  it("retains the returned plan when motion begins during planning", async () => {
    const h = await setup("POS_VEL");
    const reply = deferred<BridgeEnvelope>();
    h.overrides.preview = async () => reply.promise;
    await click("预览路径");
    const req = h.sent("identification_server").at(-1)!;
    h.sample(start, 0.139194);
    await act(async () => reply.resolve({ ...req, bridge_busy: false, state: examplePlan(req.settings) }));
    expect(confirm()).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
    for (let n = 0; n < 16; n++) h.sample();
    expect(confirm()).toBeEnabled();
    expect(confirm()).not.toBeChecked();
    expect(h.goals()).toHaveLength(0);
  });

  it("retains a 30 mrad shift, then invalidates any larger excursion even if it returns", async () => {
    const h = await setup();
    await h.arm();
    const q = [...start];
    q[5] = 0.03;
    h.sample(q);
    expect(confirm()).toBeDisabled();
    for (let i = 0; i < 116; i++) h.sample(q);
    expect(confirm()).toBeEnabled();
    expect(confirm()).not.toBeChecked();
    fireEvent.click(confirm());
    expect(button(/确认并开始/)).toBeEnabled();
    act(() => {
      h.sample([...q.slice(0, 5), 0.030001]);
      h.sample(q);
    });
    expect(screen.getByText(/J6 实测起点变化超过/)).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /已核对/ })).toBeNull();
    expect(h.goals()).toHaveLength(0);
  });

  it("requires the manager's independent start check and disarms on a server-only interruption", async () => {
    const h = await setup();
    await h.arm();
    h.state.start_check = {
      ...h.state.start_check!,
      ready: false,
      reason: "oscillation",
      axis: 6,
      quiet_ms: 0,
      revision: 2,
    };
    for (let i = 0; i < 3; i++) {
      h.sample();
      await tick(310);
    }
    expect(screen.getByText(/Jetson 上次核验.*J6 反复往返/)).toBeVisible();
    expect(confirm()).toBeDisabled();
    h.state.start_check = { ...server().start_check!, revision: 2 };
    for (let i = 0; i < 4; i++) {
      h.sample();
      await tick(300);
    }
    expect(confirm()).toBeEnabled();
    expect(confirm()).not.toBeChecked();
    fireEvent.click(confirm());
    h.state.start_check = { ...h.state.start_check, revision: 3 };
    for (let i = 0; i < 4; i++) {
      h.sample();
      await tick(300);
    }
    expect(confirm()).not.toBeChecked();
    expect(h.goals()).toHaveLength(0);
  });

  it("rechecks the manager at submission even when a speed excursion was missed between polls", async () => {
    const h = await setup();
    await h.arm();
    h.state.start_check = { ...server().start_check!, revision: 1 };
    await click(/确认并开始/);
    expect(h.goals()).toHaveLength(0);
    expect(confirm()).not.toBeChecked();
    expect(screen.getByText(/上次确认后静稳曾中断/)).toBeVisible();
    fireEvent.click(confirm());
    await click(/确认并开始/);
    expect(h.goals()).toHaveLength(1);
  });

  it("does not submit after moving and recovering during the final server check", async () => {
    const h = await setup();
    await h.arm();
    const reply = deferred<BridgeEnvelope>();
    h.overrides.get_status = async () => reply.promise;
    await click(/确认并开始/);
    expect(screen.getByText("核验执行起点")).toBeVisible();
    h.sample(start, 0.139194);
    for (let i = 0; i < 16; ++i) h.sample();
    await act(async () =>
      reply.resolve({
        op: "identification_server",
        operation: "get_status",
        kind: "gravity",
        bridge_busy: false,
        state: h.state,
      }),
    );
    expect(h.goals()).toHaveLength(0);
    expect(confirm()).not.toBeChecked();
    expect(button(/确认并开始/)).toBeDisabled();
  });

  it("checks expiry locally and requires a new preview even with identical settings", async () => {
    const h = await setup();
    h.overrides.preview = async (r) => ({
      op: r.op,
      operation: r.operation,
      kind: r.kind,
      bridge_busy: false,
      state: { ...examplePlan(r.settings), valid_for_s: 1 },
    });
    await h.arm();
    for (let i = 0; i < 4; i++) {
      h.sample();
      await tick(300);
    }
    expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
    expect(screen.getByText(/预览已过期/)).toBeVisible();
  });
  it("correlates a cancel before acknowledgement and keeps the lock until a fresh stop proof", async () => {
    const h = await setup();
    const ack = deferred<BridgeEnvelope>();
    h.overrides.identification_send_goal = () => ack.promise;
    const id = await h.run();
    await click("取消当前任务");
    expect(h.sent("identification_cancel")).toEqual([{ op: "identification_cancel", command_id: id }]);
    await act(async () => ack.resolve({ op: "identification_send_goal_ack", command_id: id, accepted: true }));
    expect(button("取消中，等待停稳")).toBeDisabled();
    h.emit({ op: "identification_status", command_id: id, status: "awaiting_stop", busy: true, terminal: false });
    expect(screen.getByText("核验停稳")).toBeVisible();
    expect(button("预览路径")).toBeDisabled();
    h.overrides.identification_task_status = async (r) => ({
      op: r.op,
      command_id: id,
      known: true,
      terminal: true,
      busy: false,
      status: "canceled",
      result: {
        op: "identification_result",
        command_id: id,
        task_phase: "canceled",
        terminal: true,
        success: false,
        stop_verified: true,
        bridge_stop_verified: true,
        message: "已停止",
      },
    });
    await click("核验状态");
    expect(screen.getByText("已取消")).toBeVisible();
    expect(screen.queryByRole("button", { name: /导出 v2/ })).toBeNull();
    expect(h.goals()).toHaveLength(1);
  });
  it("separates stop-server from cancel, permits exact retry and requires the original proof", async () => {
    const h = await setup();
    const id = await h.run();
    h.overrides.identification_cancel = async () => ({
      op: "identification_cancel_ack",
      command_id: "old",
      accepted: true,
    });
    await click("取消当前任务");
    expect(button("取消当前任务")).toBeEnabled();
    await click("停止服务并取消");
    expect(h.state.gravity).toBe("off");
    expect(button("预览路径")).toBeDisabled();
    h.emit({
      op: "identification_result",
      command_id: id,
      task_phase: "canceled",
      terminal: true,
      success: false,
      stop_verified: true,
      bridge_stop_verified: true,
      message: "原任务已停止",
    });
    expect(button("启动服务")).toBeEnabled();
  });
  it.each(["timeout", "pending", "wrong-id"] as const)(
    "keeps ambiguous %s locked, reconnects only to the same robot and never repeats",
    async (cause) => {
      const h = await setup();
      h.overrides.identification_send_goal = async (r) => {
        if (cause === "timeout") throw new Error("timeout");
        return {
          op: cause === "pending" ? "identification_pending" : "identification_send_goal_ack",
          command_id: cause === "pending" ? r.command_id : "old",
          accepted: true,
        };
      };
      const id = await h.run();
      expect(screen.getByText("待核验")).toBeVisible();
      h.view.rerender(<GravityIdentificationPage {...h.props} connected={false} />);
      expect(button("取消当前任务")).toBeDisabled();
      h.overrides.identification_task_status = async (r) => ({
        op: r.op,
        command_id: id,
        known: true,
        terminal: true,
        busy: false,
        status: "succeeded",
        result: terminal(id, h.plan()),
      });
      await act(async () => h.view.rerender(<GravityIdentificationPage {...h.props} />));
      expect(screen.getByText("已完成")).toBeVisible();
      expect(h.goals()).toHaveLength(1);
      expect(h.sent("identification_heartbeat")).toHaveLength(0);
    },
  );
  it("never accepts reordered progress, another manager or a mismatched task session", async () => {
    const h = await setup();
    const id = await h.run();
    const f = feedback(id, h.plan());
    const emit = (extra: object) =>
      h.emit({ op: "identification_feedback", kind: "gravity", command_id: id, state: { ...f, ...extra } });
    emit({});
    for (const bad of [
      { sequence: 1 },
      { sequence: 2 },
      { sequence: 3, pose_count: 24 },
      { sequence: 3, goal_uuid: "a".repeat(32) },
      { sequence: 3, session: { ...f.session, manager_pid: 57 } },
      { sequence: 3, session: { ...f.session, source_id: "42" } },
    ]) {
      emit({ ...bad, stage: "MOVING" });
      expect(screen.getByText("静态采样")).toBeVisible();
    }
    emit({ sequence: 3, stage: "CHECK_SAMPLE" });
    expect(screen.getByText("窗口检查")).toBeVisible();
    h.emit({ ...terminal(id, h.plan()), bridge_stop_verified: false });
    expect(button("取消当前任务")).toBeEnabled();
    h.emit(terminal(id, h.plan()));
    expect(screen.getByText("已完成")).toBeVisible();
  });
  it("retains the unknown-task warning even when the management service says ready", async () => {
    const h = await setup();
    const id = await h.run();
    h.overrides.identification_task_status = async (r) => ({ op: r.op, command_id: id, known: false });
    await click("核验状态");
    expect(screen.getByRole("alert")).toHaveTextContent("任务状态未知");
    h.state.last = { ...terminal(id, h.plan()), stage: "SUCCEEDED" };
    await click("核验状态");
    expect(screen.getByRole("alert")).toHaveTextContent("任务状态未知");
    expect(button("预览路径")).toBeDisabled();
    h.overrides.identification_task_status = async (r) => ({
      op: r.op,
      command_id: id,
      known: true,
      terminal: true,
      busy: false,
      status: "canceled",
      result: terminal(id, h.plan()),
    });
    await click("核验状态");
    expect(screen.getByRole("alert")).toHaveTextContent("终态与原任务不匹配");
    expect(h.goals()).toHaveLength(1);
  });
  it("keeps the stopped task still while next-start telemetry changes, then checks a new preview live", async () => {
    const h = await setup("POS_VEL");
    fireEvent.click(screen.getByLabelText(/连续短窗/));
    const id = await h.run();
    const f = { ...feedback(id, h.plan()), pose_index: 7 };
    h.emit({ op: "identification_feedback", command_id: id, kind: "gravity", state: f });
    const message = "采样中检测到运动。J5 速度 0.021978 rad/s，漂移 0.001526 rad";
    const success = terminal(id, h.plan());
    const report = success.report as { windows: unknown[]; trace_id: string };
    const failure = {
      ...success,
      message,
      success: false,
      task_phase: "failed",
      report: {
        kind: "gravity",
        command_id: id,
        trace_id: report.trace_id,
        trace_complete: true,
        windows: report.windows.slice(0, 7),
      },
    };
    h.emit(failure);
    h.state.last = failure;
    const execution = screen.getByRole("region", { name: "执行进度" });
    const record = screen.getByRole("region", { name: "辨识结果" });
    expect(execution).toHaveTextContent("任务失败");
    expect(record).toHaveTextContent(message);
    expect(record).toHaveTextContent("中断前完成 7 姿");
    expect(record).toHaveTextContent("已核验停稳");
    fireEvent.click(within(record).getByText("逐姿查看力矩波动与漂移"));
    const select = within(record).getByLabelText("力矩稳定性姿态");
    fireEvent.change(select, { target: { value: "4" } });
    const status = execution.textContent;
    for (const v of [0.021978, 0.007326, 0.036631, 0]) {
      h.sample(start, v);
      await tick(100);
      expect(execution.textContent).toBe(status);
    }
    expect(execution).toHaveTextContent("末次反馈 · 第 8 / 12 姿");
    expect(execution).toHaveTextContent("速度绝对值 ≤ 0.020 rad/s，漂移 ≤ 0.002 rad");
    expect(within(execution).queryByLabelText("起点静稳诊断")).toBeNull();
    expect(screen.queryByLabelText("起点静稳诊断")).toBeNull();
    expect(screen.getByText("采样").closest("li")).toHaveAttribute("data-seen", "true");
    await click("下次预览的起点诊断");
    h.sample(start, 0.021978);
    expect(button("预览路径")).toBeDisabled();
    expect(screen.getByLabelText("起点静稳诊断")).toHaveTextContent("等待静稳");
    for (let i = 0; i < 7; ++i) {
      h.sample();
      await tick(100);
    }
    h.emit({ op: "identification_feedback", command_id: id, kind: "gravity", state: { ...f, sequence: 10 } });
    expect(screen.getByRole("region", { name: "辨识结果" })).toBe(record);
    expect(select).toHaveValue("4");
    expect(select).toBeVisible();
    expect(execution.textContent).toBe(status);
    expect(h.goals()).toHaveLength(1);
    await click("预览路径");
    expect(screen.queryByText(message)).toBeNull();
    expect(within(execution).getByLabelText("起点静稳诊断")).toHaveTextContent("等待静稳");
    expect(confirm()).toBeDisabled();
    for (let i = 0; i < 20; ++i) h.sample();
    expect(confirm()).toBeEnabled();
    expect(confirm()).not.toBeChecked();
    expect(h.goals()).toHaveLength(1);
  });
  it("does not regress from stop verification on a late cancel query or manager feedback", async () => {
    const h = await setup();
    const id = await h.run();
    const status = deferred<BridgeEnvelope>();
    h.overrides.identification_task_status = () => status.promise;
    await click("核验状态");
    h.emit({ op: "identification_status", command_id: id, status: "awaiting_stop", busy: true, terminal: false });
    expect(screen.getByText("核验停稳")).toBeVisible();
    await act(async () =>
      status.resolve({
        op: "identification_task_status",
        command_id: id,
        known: true,
        terminal: false,
        status: "canceling",
      }),
    );
    expect(screen.getByText("核验停稳")).toBeVisible();
    h.emit({ op: "identification_feedback", command_id: id, kind: "gravity", state: feedback(id, h.plan()) });
    expect(screen.getByText("核验停稳")).toBeVisible();
    expect(screen.queryByText("已停稳，正在采样")).toBeNull();
    expect(button("取消中，等待停稳")).toBeDisabled();
    expect(button("预览路径")).toBeDisabled();
    expect(h.goals()).toHaveLength(1);
  });
  it("keeps live safety warnings visible and does not invent a pose on historical failures", async () => {
    const h = await setup();
    const id = crypto.randomUUID();
    h.state.last = {
      kind: "gravity",
      command_id: id,
      terminal: true,
      success: false,
      stage: "FAILED",
      stop_verified: true,
      message: "静稳或采样超时",
    };
    h.sample();
    await tick(1000);
    expect(screen.getByText(/上次任务记录/)).toBeVisible();
    expect(screen.queryByText(/末次反馈/)).toBeNull();
    expect(screen.getByText("六轴反馈已过期")).toBeVisible();
    expect(button("预览路径")).toBeDisabled();
    h.sample();
    await tick(100);
    await click("下次预览的起点诊断");
    h.view.rerender(
      <GravityIdentificationPage
        {...h.props}
        trajectoryDrive={{ ...h.props.trajectoryDrive, identification_locked: true }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("保护锁定");
    expect(screen.getByText("静稳或采样超时")).toBeVisible();
    expect(screen.queryByLabelText("起点静稳诊断")).toBeNull();
    expect(button("预览路径")).toBeDisabled();
    h.emit({ op: "disconnected" });
    expect(screen.queryByText("静稳或采样超时")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("已断线");
    expect(h.goals()).toHaveLength(0);
  });
  it("keeps a partial trace and prior review markers without exporting a failed model", async () => {
    const h = await setup();
    const id = await h.run();
    h.emit({
      op: "identification_result",
      kind: "gravity",
      command_id: id,
      success: false,
      terminal: true,
      task_phase: "failed",
      bridge_stop_verified: true,
      stop_verified: true,
      message: "第 4 姿超时",
      report: { trace_id: "d".repeat(32), trace_complete: false, review_poses: [1, 2] },
    });
    expect(screen.getByText(/中断前第 1、2 姿/)).toBeVisible();
    expect(screen.getByText(/未完整落盘/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /导出 v2/ })).toBeNull();
  });
  it("invalidates an otherwise valid preview from a changed controller session", async () => {
    const h = await setup();
    h.overrides.preview = async (r) => {
      const plan = examplePlan(r.settings);
      plan.session.source_id = "2";
      return { op: r.op, operation: r.operation, kind: r.kind, bridge_busy: false, state: plan };
    };
    await click("预览路径");
    expect(screen.getByText(/当前管理进程或驱动会话不一致/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /确认并开始/ })).toBeNull();
  });
  it("ignores old responses after switching robots and does not cancel or query another robot's job", async () => {
    const h = await setup();
    const ack = deferred<BridgeEnvelope>();
    h.overrides.identification_send_goal = () => ack.promise;
    const id = await h.run();
    await act(async () => h.view.rerender(<GravityIdentificationPage {...h.props} connectionKey="b" />));
    await act(async () => ack.resolve({ op: "identification_send_goal_ack", command_id: id, accepted: true }));
    h.emit(terminal(id, h.plan()));
    await tick(1500);
    expect(h.sent("identification_task_status")).toHaveLength(0);
    expect(screen.queryByText("已完成")).toBeNull();
    expect(h.sent("identification_cancel")).toHaveLength(0);
  });
  it.each(["negative", "error"])("retires correlated pre-dispatch %s, revokes confirmation", async (method) => {
    const h = await setup();
    h.overrides.identification_send_goal = async (r) => {
      if (method === "error") {
        h.emit({ op: "error", request_id: r.request_id, message: "未下发" });
        throw new Error("未下发");
      }
      return { op: "identification_send_goal_ack", command_id: r.command_id, accepted: false, message: "未下发" };
    };
    await h.run();
    expect(screen.getByText("未下发")).toBeVisible();
    expect(screen.queryByRole("button", { name: "取消当前任务" })).toBeNull();
    expect(button("预览路径")).toBeEnabled();
  });
});

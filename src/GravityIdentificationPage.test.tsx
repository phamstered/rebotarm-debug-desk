import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GravityIdentificationPage } from "./GravityIdentificationPage";
import type { BridgeEnvelope } from "./types";
import { ARM_JOINT_NAMES } from "./positionLogic";
import { encodeSamples, exampleSamples } from "./identificationDataLogic";

const mock = vi.hoisted(() => ({ invoke: vi.fn(), native: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));
vi.mock("./nativeWorkspaceLogic", async original => ({ ...await original<object>(), nativeDesktop: () => mock.native }));
vi.mock("./terminalLogLogic", async original => ({ ...await original<object>(), useTerminalMessage: vi.fn() }));
function fixture() {
  const listeners = new Set<(message: BridgeEnvelope) => void>();
  const request = vi.fn(async (m: BridgeEnvelope): Promise<BridgeEnvelope> => m.op === "gravity_id_status"
    ? { op: m.op, busy: false } : { op: m.op + "_ack", command_id: m.command_id, accepted: true });
  const bridge = { request, onMessage(listener: (message: BridgeEnvelope) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } } as never;
  function emit(event: BridgeEnvelope) { act(() => listeners.forEach(listener => listener(event))); }
  function sample(index: number) {
    const row = example[index];
    const millis = Math.round(row.timeS * 1000);
    emit({ op: "topic_message", topic: "/stm32/joint_states", data: {
      ...row, velocity: index === 0 ? Array(6).fill(0) : row.velocity, name: ARM_JOINT_NAMES, header: { stamp: { sec: 100 + Math.floor(millis / 1000), nanosec: millis % 1000 * 1e6 } },
    } });
  }
  return { bridge, emit, request, sample };
}
const example = exampleSamples("friction");
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
beforeEach(() => { mock.native = false; mock.invoke.mockReset(); });

describe("identification workspace", () => {
  it("supports offline analysis without a Bridge request or a path to motion", () => {
    const { bridge, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected={false} />);
    click("查看示例");
    expect(screen.getByRole("heading", { name: /逐轴结果.*4 \/ 6/ })).toBeVisible();
    expect(button("开始只读采样")).toBeDisabled();
    click("摩擦力辨识");
    click("查看示例");
    expect(screen.getByRole("heading", { name: /逐轴结果.*6 \/ 6/ })).toBeVisible();
    click("J5");
    expect(button("启动 J5 自动往返")).toBeDisabled();
    click("清空");
    expect(button("导出参数报告")).toBeDisabled();
    expect(request).not.toHaveBeenCalled();
  });
  it("records the actual source stream without issuing commands, and fences disconnected sessions", async () => {
    const { bridge, sample, emit, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected />);
    click("摩擦力辨识");
    sample(0);
    await waitFor(() => expect(button("开始只读采样")).toBeEnabled());
    click("开始只读采样");
    for (let i = 1; i < 204; i++) sample(i);
    click("停止采样并拟合");
    expect(within(screen.getAllByRole("row")[1]).getByText("已拟合")).toBeVisible();
    expect(request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
    emit({ op: "disconnected" });
    expect(button("导出样本")).toBeDisabled();
    expect(button("开始只读采样")).toBeDisabled();
  });
  it("submits only a confirmed axis, cancels via the native task and waits for proof even before ACK", async () => {
    mock.native = true;
    const { bridge, sample, emit, request } = fixture();
    let resolve!: (reply: BridgeEnvelope) => void;
    render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
    request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    click("摩擦力辨识");
    sample(0);
    const arm = screen.getByRole("checkbox", { name: /已核对轴号/ });
    await waitFor(() => expect(arm).toBeEnabled());
    expect(button("启动 J2 自动往返")).toBeDisabled();
    fireEvent.click(arm);
    click("J3");
    expect(arm).not.toBeChecked();
    fireEvent.click(arm);
    click("启动 J3 自动往返");
    const m = request.mock.calls.at(-1)![0];
    expect(m).toEqual({ op: "trajectory_command", command_id: expect.any(String), friction_joint: "joint3", confirmation: "ARMED" });
    mock.invoke.mockResolvedValueOnce({ id: 24, kind: "trajectory", command_id: m.command_id });
    click("中止自动往返");
    await waitFor(() => expect(mock.invoke).toHaveBeenCalledWith("native_trajectory_cancel", { id: 24, commandId: m.command_id }));
    const terminal = { op: "trajectory_task_state", terminal: true, task_phase: "canceled", evidence: "hold_observed" };
    emit({ ...terminal, command_id: "old" });
    emit({ ...terminal, command_id: m.command_id, evidence: "requested" });
    expect(button("自动重力任务")).toBeDisabled();
    emit({ ...terminal, command_id: m.command_id });
    await act(async () => resolve({ op: "trajectory_command_ack", command_id: m.command_id, accepted: true }));
    expect(button("自动重力任务")).toBeEnabled();
    expect(button("导出样本")).toBeDisabled();
    expect(screen.getByText(/已核验停止/)).toBeVisible();
  });
  it("discards a passive capture when hardware or playback invalidates the session", async () => {
    const { bridge, sample } = fixture();
    const view = render(<GravityIdentificationPage bridge={bridge} connected />);
    click("摩擦力辨识");
    sample(0);
    await waitFor(() => expect(button("开始只读采样")).toBeEnabled());
    click("开始只读采样");
    sample(1);
    view.rerender(<GravityIdentificationPage bridge={bridge} connected liveBlocked="回放时禁止采样和运动" />);
    await waitFor(() => expect(screen.getByText(/已丢弃中断的样本/)).toBeVisible());
    expect(button("导出样本")).toBeDisabled();
  });
  it("retries early cancellation and recovers a missed event only from the original task's terminal proof", async () => {
    mock.native = true;
    const { bridge, sample, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
    click("摩擦力辨识");
    sample(0);
    const arm = screen.getByRole("checkbox", { name: /已核对轴号/ });
    await waitFor(() => expect(arm).toBeEnabled());
    fireEvent.click(arm);
    click("启动 J2 自动往返");
    const id = request.mock.calls.at(-1)![0].command_id;
    mock.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 55, kind: "trajectory", command_id: id });
    click("中止自动往返");
    const proof = { op: "trajectory_task_state", terminal: true, command_id: id, task_phase: "canceled", evidence: "hold_observed" };
    let queries = 0;
    request.mockImplementation(async m => {
      if (m.op !== "trajectory_task_status") return { op: m.op, busy: false };
      queries++;
      return { ...m, known: true, terminal: true, busy: false, task_phase: "canceled",
        result: queries === 1 ? { ...proof, command_id: "unrelated" } : proof };
    });
    await waitFor(() => expect(mock.invoke).toHaveBeenCalledWith("native_trajectory_cancel", { id: 55, commandId: id }), { timeout: 2000 });
    await waitFor(() => expect(queries).toBe(1), { timeout: 2000 });
    expect(button("自动重力任务")).toBeDisabled();
    await waitFor(() => expect(button("自动重力任务")).toBeEnabled(), { timeout: 2500 });
    expect(screen.getByText(/已核验停止/)).toBeVisible();
    expect(request.mock.calls.filter(([m]) => m.op === "trajectory_command")).toHaveLength(1);
  });
  afterEach(() => { vi.useRealTimers(); });
  it.each(["target_observed", "jtc_succeeded"])("fits only recorded feedback after a matching %s result", async evidence => {
    // Keep the single initial frame inside its 500 ms validity window under CPU load.
    vi.useFakeTimers();
    mock.native = true;
    const { bridge, sample, emit, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
    click("摩擦力辨识");
    sample(0);
    const arm = screen.getByRole("checkbox", { name: /已核对轴号/ });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(arm).toBeEnabled();
    fireEvent.click(arm);
    click("启动 J2 自动往返");
    expect(request.mock.calls.at(-1)![0].op).toBe("trajectory_command");
    const id = request.mock.calls.at(-1)![0].command_id;
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(/轨迹请求已提交/)).toBeVisible();
    for (let i = 204; i < 408; i++) sample(i);
    const event = { op: "trajectory_task_state", command_id: id, terminal: true, task_phase: "succeeded" };
    emit({ ...event, evidence: "published" });
    expect(button("导出参数报告")).toBeDisabled();
    emit({ ...event, evidence });
    expect(button("导出参数报告")).toBeEnabled();
    expect(within(screen.getAllByRole("row")[2]).getByText("已拟合")).toBeVisible();
    expect(screen.getByRole("heading", { name: /逐轴结果.*1 \/ 6/ })).toBeVisible();
  });
});

describe("identification operation transitions", () => {
  const confirmation = () => screen.getByRole("checkbox", { name: /已核对轴号/ });
  const status = () => screen.getByRole("status");
  afterEach(() => { vi.useRealTimers(); });
  async function ready() {
    // Flush the initial remote lookup, the first feedback refresh and its
    // disarm effects before interacting with the newly enabled controls.
    vi.useFakeTimers();
    mock.native = true;
    const api = fixture();
    const props = { bridge: api.bridge, connected: true, sweepSupported: true, connectionKey: "robot-a" };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    api.sample(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(confirmation()).toBeEnabled();
    return { ...api, props, view };
  }

  it("uses distinct start and stop targets, clears confirmation and separates the current trace from prior fits", async () => {
    const { sample, request } = await ready();
    click("查看示例");
    fireEvent.click(confirmation());
    const start = button("开始只读采样");
    const stop = button("停止采样并拟合");
    expect(stop).toBeDisabled();
    fireEvent.click(start);
    fireEvent.click(start);
    expect(start).toBeDisabled();
    expect(stop).toBeEnabled();
    expect(confirmation()).not.toBeChecked();
    expect(status()).toHaveTextContent("只读采样中");
    expect(screen.queryByRole("img", { name: "实测点和拟合直线" })).toBeNull();
    expect(screen.queryByRole("group", { name: "分速率实测力矩" })).toBeNull();
    expect(button("导出参数报告")).toBeDisabled();
    sample(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(screen.getByRole("img", { name: /J2 本轮力矩/ })).toBeVisible();
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(status()).toHaveTextContent("样本不足或无效");
    expect(button("导出参数报告")).toBeDisabled();
    expect(button("导出样本")).toBeEnabled();
    expect(request.mock.calls.map(([m]) => m.op)).toEqual(["gravity_id_status"]);
  });

  it("revokes confirmation on motion, still allows passive capture and preserves an explicitly labeled previous dataset on an empty run", async () => {
    const { sample } = await ready();
    click("查看示例");
    fireEvent.click(confirmation());
    sample(1);
    expect(confirmation()).toBeDisabled();
    expect(confirmation()).not.toBeChecked();
    expect(screen.getByText(/请等待六轴停稳/)).toBeVisible();
    click("开始只读采样");
    click("停止采样并拟合");
    expect(status()).toHaveTextContent("未收到新样本");
    expect(screen.getByRole("heading", { name: /上一次逐轴结果.*6 \/ 6/ })).toBeVisible();
    expect(screen.getByRole("heading", { name: "上一次 · J2 · 库仑与黏性摩擦" })).toBeVisible();
    expect(button("导出样本")).toBeEnabled();
  });

  it("does not offer motion while the initial gravity task lookup is unresolved", async () => {
    mock.native = true;
    const { bridge, sample, request } = fixture();
    let resolve!: (m: BridgeEnvelope) => void;
    request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
    click("摩擦力辨识");
    sample(0);
    await waitFor(() => expect(button("开始只读采样")).toBeEnabled());
    expect(confirmation()).toBeDisabled();
    expect(screen.getByText(/等待远端任务核验/)).toBeVisible();
    await act(async () => resolve({ op: "gravity_id_status", command_id: "remote", busy: true, status: "executing" }));
    expect(button("自动重力任务")).toHaveAttribute("aria-pressed", "true");
    expect(button("中止辨识")).toBeEnabled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("blocks duplicate starts and cancels, and does not let a late ACK undo a remote stop", async () => {
    const { request, emit } = await ready();
    let resolve!: (m: BridgeEnvelope) => void;
    request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    click("启动 J2 自动往返");
    const command_id = request.mock.calls.at(-1)![0].command_id;
    expect(status()).toHaveTextContent("J2 自动往返 · 等待受理");
    expect(request.mock.calls.filter(([m]) => m.op === "trajectory_command")).toHaveLength(1);
    mock.invoke.mockResolvedValueOnce({ id: 42, kind: "trajectory", command_id });
    const abort = button("中止自动往返");
    fireEvent.click(abort);
    fireEvent.click(abort);
    expect(abort).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(status()).toHaveTextContent("等待中止结果");
    expect(mock.invoke).toHaveBeenCalledTimes(2);
    await act(async () => resolve({ op: "trajectory_command_ack", command_id, accepted: true }));
    expect(status()).toHaveTextContent("等待中止结果");
    expect(button("等待中止结果")).toBeDisabled();
    emit({ op: "trajectory_task_state", command_id, task_phase: "canceled", terminal: true, evidence: "hold_observed" });
    expect(status()).toHaveTextContent("已核验停止");
    expect(confirmation()).not.toBeChecked();
    expect(button("启动 J2 自动往返")).toBeDisabled();
  });

  it.each([
    ["failed", "jtc_aborted", "JTC 中止了轨迹", "error_code=-5 终点误差超限"],
    ["failed", "not_published", "轨迹未执行", "JTC 拒绝目标"],
    ["canceled", "jtc_canceled", "JTC 已取消轨迹", "用户请求取消"],
    ["canceled", "hold_observed", "驱动处于保持状态", "轨迹所属窗口续租超时"],
    ["canceled", "output_disabled", "输出已关闭", "已收到 DISABLE"],
  ])("discards a sweep and explains %s/%s even if the result precedes the ACK", async (task_phase, evidence, label, message) => {
    const { request, sample, emit } = await ready();
    let resolve!: (m: BridgeEnvelope) => void;
    request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    const command_id = request.mock.calls.at(-1)![0].command_id;
    sample(1);
    emit({ op: "trajectory_task_state", command_id, terminal: true, task_phase, evidence, message });
    await act(async () => resolve({ op: "trajectory_command_ack", command_id, accepted: true }));
    expect(status()).toHaveTextContent(label);
    expect(status()).toHaveTextContent(message);
    expect(status()).toHaveTextContent("本轮未采用");
    expect(button("导出样本")).toBeDisabled();
    expect(button("自动重力任务")).toBeEnabled();
  });

  it.each(["target_observed", "jtc_succeeded"])("discards interrupted samples even when %s arrives after a remote stop", async evidence => {
    const { sample, emit, request } = await ready();
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(/轨迹请求已提交/)).toBeVisible();
    const command_id = request.mock.calls.at(-1)![0].command_id;
    sample(1);
    emit({ op: "trajectory_task_state", command_id, task_phase: "stopping", terminal: false });
    expect(status()).toHaveTextContent("远端已进入停止流程");
    expect(button("等待中止结果")).toBeDisabled();
    emit({ op: "trajectory_task_state", command_id, task_phase: "succeeded", terminal: true, evidence });
    expect(button("导出样本")).toBeDisabled();
    expect(status()).toHaveTextContent("未采用本次样本");
  });

  it("recovers an aborted JTC goal by ID after a missed terminal without replaying or fitting", async () => {
    const { request, sample, emit } = await ready();
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    const command_id = request.mock.calls.at(-1)![0].command_id;
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    sample(1);
    emit({ op: "trajectory_task_state", command_id, task_phase: "stopping", terminal: false, message: "等待 JTC 停止" });
    expect(status()).toHaveTextContent("等待 JTC 停止");
    const result = { op: "trajectory_task_state", command_id, terminal: true, task_phase: "failed",
      evidence: "jtc_aborted", message: "error_code=-5 终点误差超限" };
    request.mockImplementationOnce(async m => ({ ...m, known: true, terminal: true, busy: false, task_phase: "succeeded", result }))
      .mockImplementationOnce(async m => ({ ...m, known: true, terminal: true, busy: false, task_phase: "failed", result }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(button("自动重力任务")).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(status()).toHaveTextContent("JTC 中止了轨迹");
    expect(status()).toHaveTextContent(result.message);
    expect(button("导出样本")).toBeDisabled();
    expect(button("自动重力任务")).toBeEnabled();
    expect(request.mock.calls.map(([m]) => m.op)).toEqual([
      "gravity_id_status", "trajectory_command", "trajectory_task_status", "trajectory_task_status",
    ]);
  });

  it("rejects late replies, a stale cancel snapshot and same-ID events after changing robot", async () => {
    const { props, view, request, emit } = await ready();
    let reply!: (m: BridgeEnvelope) => void;
    let snapshot!: (result: unknown) => void;
    request.mockImplementationOnce(() => new Promise(done => { reply = done; }));
    mock.invoke.mockImplementationOnce(() => new Promise(done => { snapshot = done; }));
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    const command_id = request.mock.calls.at(-1)![0].command_id;
    click("中止自动往返");
    emit({ op: "disconnected" });
    expect(status()).toHaveTextContent("失联待核验");
    view.rerender(<GravityIdentificationPage {...props} connectionKey="robot-b" />);
    await act(async () => {
      reply({ op: "trajectory_command_ack", command_id, accepted: false, evidence: "not_published" });
      snapshot({ id: 5, kind: "trajectory", command_id });
    });
    const terminal = { op: "trajectory_task_state", command_id, task_phase: "canceled", terminal: true, evidence: "hold_observed" };
    emit(terminal);
    expect(status()).toHaveTextContent("请重连原机器人");
    expect(button("失联待核验")).toBeDisabled();
    expect(mock.invoke).toHaveBeenCalledTimes(1);
    view.rerender(<GravityIdentificationPage {...props} />);
    emit(terminal);
    expect(status()).toHaveTextContent("已核验停止");
    expect(button("自动重力任务")).toBeEnabled();
  });

  it("fences stale file completions and leaves the new import locked until it finishes", async () => {
    const { props, view } = await ready();
    function load(name: string) {
      let resolve!: (data: string) => void;
      const text = vi.fn(() => new Promise<string>(done => { resolve = done; }));
      fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [{ name, size: 32, text }] } });
      return { resolve, text };
    }
    fireEvent.click(confirmation());
    const old = load("old.json");
    expect(status()).toHaveTextContent("正在导入");
    expect(confirmation()).not.toBeChecked();
    expect(load("duplicate.json").text).not.toHaveBeenCalled();
    view.rerender(<GravityIdentificationPage {...props} connectionKey="robot-b" />);
    const current = load("current.json");
    await act(async () => old.resolve(encodeSamples(example)));
    expect(button("导入中…")).toBeDisabled();
    expect(button("查看示例")).toBeDisabled();
    expect(screen.queryByText("old.json")).toBeNull();
    await act(async () => current.resolve(encodeSamples(example)));
    expect(screen.getByText("current.json")).toBeVisible();
    expect(button("导出参数报告")).toBeEnabled();
    const broken = load("invalid.json");
    await act(async () => broken.resolve("invalid"));
    expect(status()).toHaveTextContent("导入失败");
    expect(screen.getByText("current.json")).toBeVisible();
    expect(button("导入样本")).toBeEnabled();
  });
});

it("clears the confirmation when opening a file picker even without a selection and preserves interruption feedback", async () => {
  mock.native = true;
  const { bridge, sample, emit } = fixture();
  const view = render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
  click("摩擦力辨识");
  sample(0);
  const confirm = screen.getByRole("checkbox", { name: /已核对轴号/ });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  click("导入样本");
  expect(confirm).not.toBeChecked();
  click("开始只读采样");
  emit({ op: "disconnected" });
  view.rerender(<GravityIdentificationPage bridge={bridge} connected={false} />);
  expect(screen.getByRole("status")).toHaveTextContent("连接中断，已丢弃本轮样本");
  expect(button("导出样本")).toBeDisabled();
});

describe("wide identification plans", () => {
  beforeEach(() => { mock.native = true; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const refreshPosition = () => act(async () => { await vi.advanceTimersByTimeAsync(150); });
  const rangeModel = "<robot>" + ARM_JOINT_NAMES.map(name =>
    `<joint name="${name}" type="revolute"><limit lower="-2" upper="2"/></joint>`).join("") + "</robot>";
  const wideCheck = () => screen.getByRole("checkbox", { name: "大行程确认" });
  const sweepCheck = () => screen.getByRole("checkbox", { name: /已核对轴号/ });

  const homeModel = rangeModel.replaceAll('lower="-2" upper="2"', 'lower="-3.14" upper="0"');
  function homeFrame(api: ReturnType<typeof fixture>, sec: number, q: number) {
    api.emit({ op: "topic_message", topic: "/stm32/joint_states", data: {
      name: ARM_JOINT_NAMES, position: [0, q, -.01, 0, 0, 0], velocity: Array(6).fill(0),
      effort: Array(6).fill(0), header: { stamp: { sec, nanosec: 0 } },
    } });
  }

  it.each([[-.01, "negative", "向负方向往返"], [-3.12, "positive", "向正方向往返"]] as const)(
    "binds the confirmed single-sided sweep to %s and freezes its preview", async (q, direction, label) => {
      const api = fixture();
      render(<GravityIdentificationPage bridge={api.bridge} connected sweepSupported directionSupported urdf={homeModel} />);
      click("摩擦力辨识");
      homeFrame(api, 101, q);
      await refreshPosition();
      expect(screen.getByText(label)).toBeVisible();
      expect(button("启动 J2 自动往返")).toBeDisabled();
      fireEvent.click(sweepCheck());
      homeFrame(api, 102, q + (q > -1 ? -.001 : .001));
      await refreshPosition();
      click("启动 J2 自动往返");
      expect(api.request.mock.calls.at(-1)![0]).toEqual({
        op: "trajectory_command", command_id: expect.any(String), confirmation: "ARMED",
        friction_joint: "joint2", friction_direction: direction, friction_start_urad: Math.round(q * 1e6),
      });
      homeFrame(api, 103, -.2);
      await refreshPosition();
      expect(screen.getByText(label)).toBeVisible();
      expect(button("中止自动往返")).toBeEnabled();
    });

  it.each([
    [-.2, "triple_both", "0.08、0.14、0.20", "20.9"],
    [-.068475, "triple_negative_offset", "0.06、0.09、0.16", "33.7"],
    [-3.07, "triple_positive_offset", "0.06、0.09、0.16", "33.7"],
    [-.01, "triple_negative", "0.06、0.11、0.16", "24.3"],
  ] as const)("binds the three-speed preview from %s and sends no custom trajectory", async (q, profile, speeds, duration) => {
    const api = fixture();
    render(<GravityIdentificationPage bridge={api.bridge} connected sweepSupported directionSupported tripleSupported urdf={homeModel} />);
    click("摩擦力辨识");
    homeFrame(api, 101, q);
    await refreshPosition();
    expect(button("两档（默认）")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sweepCheck());
    click("三档对照");
    expect(sweepCheck()).not.toBeChecked();
    expect(screen.getByLabelText("小行程预览")).toHaveTextContent(speeds);
    expect(screen.getByLabelText("小行程预览")).toHaveTextContent(duration + " 秒");
    if (profile === "triple_negative_offset") {
      expect(screen.getByLabelText("小行程预览")).toHaveTextContent(/先向正方向.*→ -0.0285.*↔ -0.1885/);
    }
    fireEvent.click(sweepCheck());
    click("启动 J2 自动往返");
    expect(api.request.mock.calls.at(-1)![0]).toEqual({
      op: "trajectory_command", command_id: expect.any(String), confirmation: "ARMED",
      friction_joint: "joint2", friction_profile: profile, friction_start_urad: Math.round(q * 1e6),
    });
    homeFrame(api, 102, -.12);
    await refreshPosition();
    expect(button("两档（默认）")).toBeDisabled();
    expect(screen.getByLabelText("小行程预览")).toHaveTextContent(speeds);
  });

  it("requires three-speed support and disarms when the offset or range changes", async () => {
    const api = fixture();
    const props = { bridge: api.bridge, connected: true, sweepSupported: true, directionSupported: true, wideSupported: true, urdf: homeModel };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    homeFrame(api, 10, -.051);
    await refreshPosition();
    expect(button("三档对照")).toBeDisabled();
    view.rerender(<GravityIdentificationPage {...props} tripleSupported />);
    click("三档对照");
    fireEvent.click(sweepCheck());
    homeFrame(api, 11, -.049);
    click("启动 J2 自动往返");
    expect(sweepCheck()).not.toBeChecked();
    await refreshPosition();
    fireEvent.click(sweepCheck());
    click("大行程");
    expect(screen.queryByText("三档对照")).toBeNull();
    click("小行程");
    expect(button("两档（默认）")).toHaveAttribute("aria-pressed", "true");
    expect(sweepCheck()).not.toBeChecked();
    click("三档对照");
    fireEvent.click(sweepCheck());
    view.rerender(<GravityIdentificationPage {...props} />);
    expect(sweepCheck()).not.toBeChecked();
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
  });

  it.each(["jtc_succeeded", "target_observed"])("only analyzes three stages after a matching JTC success (%s)", async evidence => {
    const api = fixture();
    render(<GravityIdentificationPage bridge={api.bridge} connected sweepSupported tripleSupported urdf={homeModel} />);
    click("摩擦力辨识");
    homeFrame(api, 100, -.2);
    await refreshPosition();
    click("三档对照");
    fireEvent.click(sweepCheck());
    click("启动 J2 自动往返");
    const command_id = api.request.mock.calls.at(-1)![0].command_id;
    await act(async () => {
      homeFrame(api, 101, -.2);
      for (const [sec, speed] of [[104, .078], [108, -.078], [117, .194], [118, -.194]]) {
        for (let i = 0; i < 31; i++) {
          const six = (v: number) => [0, v, 0, 0, 0, 0];
          api.emit({ op: "topic_message", topic: "/stm32/joint_states", data: {
            name: ARM_JOINT_NAMES, header: { stamp: { sec, nanosec: i * 20000000 } },
            position: six(-.2 + speed * (i - 15) / 50), velocity: six(speed),
            effort: six(1 + Math.sign(speed) * .25 + speed * .5),
          } });
        }
      }
      homeFrame(api, 122, -.2);
      api.emit({ op: "trajectory_task_state", command_id, terminal: true, task_phase: "succeeded", evidence });
    });
    if (evidence !== "jtc_succeeded") {
      expect(screen.getByText(/三档对照缺少 JTC 成功回执/)).toBeVisible();
      expect(button("导出样本")).toBeDisabled();
      return;
    }
    const bands = screen.getByRole("group", { name: "分速率实测力矩" });
    expect(bands).toHaveTextContent(/初配 → 保留.*0.08 → 0.0780.*0.14 → —.*0 → 0 对.*0.20 → 0.1940/);
    expect(screen.getByRole("status")).toHaveTextContent("拟合完成");
    expect(button("导出参数报告")).toBeEnabled();
    expect(sweepCheck()).not.toBeChecked();
    click("两档（默认）");
    expect(bands).toHaveTextContent("目标 → 实测速率");
    click("J1");
    expect(within(screen.getByLabelText("当前任务")).getByRole("status")).toHaveTextContent("本轮仅测试 J2");
  });

  it.each(["disconnect", "model", "clear"])("retains separate successful three-speed runs until %s", async reset => {
    const api = fixture();
    const props = { bridge: api.bridge, connected: true, sweepSupported: true, tripleSupported: true, urdf: rangeModel };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    homeFrame(api, 100, -.2);
    await refreshPosition();
    click("三档对照");
    async function run(n: number, sec: number, failed = false) {
      click("J" + n);
      fireEvent.click(sweepCheck());
      click("启动 J" + n + " 自动往返");
      const command = api.request.mock.calls.at(-1)![0];
      expect(command).toMatchObject({ op: "trajectory_command", friction_joint: "joint" + n, friction_profile: "triple_both" });
      if (n > 1) expect(button("复看 J1")).toBeDisabled();
      homeFrame(api, sec, -.2);
      homeFrame(api, sec + 21, -.2);
      api.emit({ op: "trajectory_task_state", command_id: command.command_id, terminal: true,
        task_phase: failed ? "failed" : "succeeded", evidence: failed ? "jtc_aborted" : "jtc_succeeded" });
      await refreshPosition();
    }
    await run(1, 101);
    await run(2, 123);
    await run(3, 145, true);
    expect(screen.queryByText("复看 J3")).toBeNull();
    expect(button("复看 J2")).toBeEnabled();
    fireEvent.click(sweepCheck());
    expect(sweepCheck()).toBeChecked();
    const before = api.request.mock.calls.length;
    click("复看 J1");
    expect(sweepCheck()).not.toBeChecked();
    expect(button("J1")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("J1 三档对照")).toBeVisible();
    expect(button("导出样本")).toBeEnabled();
    click("复看 J2");
    expect(screen.getByText("J2 三档对照")).toBeVisible();
    expect(api.request.mock.calls).toHaveLength(before);
    if (reset === "clear") click("清空全部样本");
    else if (reset === "disconnect") api.emit({ op: "disconnected" });
    else view.rerender(<GravityIdentificationPage {...props} urdf={homeModel} />);
    expect(screen.queryByLabelText("本次连接的三档记录")).toBeNull();
    expect(button("导出样本")).toBeDisabled();
  });

  it("blocks an unsupported or out-of-range start and offers the manual midpoint without moving", async () => {
    const api = fixture();
    const props = { bridge: api.bridge, connected: true, sweepSupported: true, urdf: homeModel };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    homeFrame(api, 10, -.03);
    await refreshPosition();
    expect(sweepCheck()).toBeDisabled();
    expect(screen.getByText(/单侧往返需要更新/)).toBeVisible();
    expect(screen.getByText(/姿态库 → 关节中点/)).toBeVisible();
    view.rerender(<GravityIdentificationPage {...props} directionSupported />);
    fireEvent.click(sweepCheck());
    homeFrame(api, 11, -.034);
    await refreshPosition();
    expect(sweepCheck()).not.toBeChecked();
    homeFrame(api, 12, 0);
    await refreshPosition();
    expect(sweepCheck()).toBeDisabled();
    expect(screen.getByText(/距两端限位/)).toBeVisible();
    view.rerender(<GravityIdentificationPage {...props} directionSupported urdf="" />);
    expect(sweepCheck()).toBeDisabled();
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
  });

  it("uses the latest frame before sending, even before the preview refreshes", async () => {
    const api = fixture();
    render(<GravityIdentificationPage bridge={api.bridge} connected sweepSupported directionSupported urdf={homeModel} />);
    click("摩擦力辨识");
    homeFrame(api, 10, -.129);
    await refreshPosition();
    fireEvent.click(sweepCheck());
    homeFrame(api, 11, -.131);
    click("启动 J2 自动往返");
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
    expect(sweepCheck()).not.toBeChecked();
    await refreshPosition();
    expect(screen.getByText("双侧往返")).toBeVisible();
    fireEvent.click(sweepCheck());
    click("启动 J2 自动往返");
    expect(api.request.mock.calls.at(-1)![0]).toEqual({
      op: "trajectory_command", command_id: expect.any(String), confirmation: "ARMED", friction_joint: "joint2",
    });
    await refreshPosition();
  });

  it("requires a supported native connection and revokes both friction confirmations on edits or import", async () => {
    const { bridge, sample, request, emit } = fixture();
    const props = { bridge, connected: true, urdf: rangeModel, sweepSupported: true };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    expect(button("大行程")).toBeDisabled();
    view.rerender(<GravityIdentificationPage {...props} wideSupported />);
    sample(0);
    await refreshPosition();
    expect(sweepCheck()).toBeEnabled();
    fireEvent.click(sweepCheck());
    click("大行程");
    expect(sweepCheck()).not.toBeChecked();
    expect(sweepCheck()).toBeDisabled();
    fireEvent.click(wideCheck());
    fireEvent.click(sweepCheck());
    click("导入样本");
    expect(wideCheck()).not.toBeChecked();
    expect(sweepCheck()).not.toBeChecked();
    fireEvent.click(wideCheck());
    fireEvent.click(sweepCheck());
    click("J3");
    expect(wideCheck()).not.toBeChecked();
    expect(sweepCheck()).not.toBeChecked();
    fireEvent.click(wideCheck());
    fireEvent.click(sweepCheck());
    click("启动 J3 自动往返");
    const goal = request.mock.calls.at(-1)![0];
    expect(goal).toMatchObject({ op: "trajectory_command", friction_joint: "joint3", confirmation: "ARMED",
      range_confirmation: "URDF_90", range_preview: "-1800000:1800000" });
    expect(button("大行程")).toBeDisabled();
    expect(button("大行程")).toHaveAttribute("aria-pressed", "true");
    emit({ op: "trajectory_task_state", command_id: goal.command_id, terminal: true, task_phase: "canceled", evidence: "hold_observed" });
    expect(button("小行程")).toHaveAttribute("aria-pressed", "true");
    expect(sweepCheck()).not.toBeChecked();
  });

  const managedProps = () => ({
    connected:true, urdf:rangeModel, tableSupported:true, managedSupported:true, wideSupported:true, hardwareMode:1,
    trajectoryDrive:{discovered:true, managed:true, fresh:true, active:true, ready:true, drive_mode:"MIT" as const,
      gravity_table_version:2, gravity_table_hold:false, message:"", identification:"gravity" as const, joint_mask:127, control_epoch:5, boot_id:"345", source_id:"21", lease_id:0,
      hold_for_switch:false, motion_inhibited:false},
    controllers:{available:true, fresh:true, manager:"/controller_manager", message:"", controllers:[
      {name:"joint_state_broadcaster",typeName:"joint_state_broadcaster/JointStateBroadcaster"},
      {name:"gravity_id_arm_controller",typeName:"joint_trajectory_controller/JointTrajectoryController"},
      {name:"gravity_id_gripper_controller",typeName:"joint_trajectory_controller/JointTrajectoryController"},
      {name:"gravity_identification_controller",typeName:"microros_stm32h723_bridge/GravityIdentificationController"},
    ].map(c => ({...c,state:"active"}))},
  });
  const checkGravity = () => screen.getByRole("checkbox",{name:"安全确认"});
  const frameAt = (api:ReturnType<typeof fixture>, sec:number, j2:number) => api.emit({
    op:"topic_message",topic:"/stm32/joint_states",data:{
      name:ARM_JOINT_NAMES,position:[0,j2,-1,0,0,0],velocity:Array(6).fill(0),effort:Array(6).fill(0),
      header:{stamp:{sec,nanosec:0}},
    },
  });

  it("requires V2 on the Bridge and active driver and disarms on a low approach or latched hold", async () => {
    const api = fixture(), props = managedProps();
    const view = render(<GravityIdentificationPage {...props} tableSupported={false} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    expect(screen.getByText(/请更新 Bridge 和控制栈后重连/)).toBeVisible();
    expect(checkGravity()).toBeDisabled();
    const drive = props.trajectoryDrive;
    view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge}
      trajectoryDrive={{...drive, gravity_table_version: undefined}} />);
    await refreshPosition();
    expect(screen.getByText(/等待重力辨识驱动确认桌面净空检查 V2/)).toBeVisible();
    expect(checkGravity()).toBeDisabled();
    view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    frameAt(api, 2, -.7);
    await refreshPosition();
    expect(checkGravity()).toBeEnabled();
    fireEvent.click(screen.getByText(/查看 12 段/));
    expect(within(screen.getByRole("table", {name:"各段桌面净空"})).getAllByRole("row")).toHaveLength(13);
    fireEvent.click(checkGravity());
    api.emit({op:"topic_message",topic:"/stm32/joint_states",data:{
      name:ARM_JOINT_NAMES,position:[.45,-1.1,-.35,.3,-.25,.35],velocity:Array(6).fill(0),
      effort:Array(6).fill(0),header:{stamp:{sec:3,nanosec:0}},
    }});
    await refreshPosition();
    expect(screen.getByText(/桌面净空不足，gripper_finger_right/)).toBeVisible();
    expect(checkGravity()).not.toBeChecked();
    expect(checkGravity()).toBeDisabled();
    view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge}
      trajectoryDrive={{...drive, gravity_table_hold: true, hold_for_switch: true}} />);
    frameAt(api, 4, -.7);
    await refreshPosition();
    expect(screen.getByText(/桌面净空不足，已锁存保持/)).toBeVisible();
    expect(checkGravity()).toBeDisabled();
    expect(api.request.mock.calls.some(([m]) => m.op === "gravity_id_send_goal")).toBe(false);
  });

  it.each([false,true])("binds the managed gravity start, holds the gripper and shows only verified results (wide=%s)", async wide => {
    const api = fixture(), props = managedProps();
    render(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    frameAt(api, 1, -.7012);
    await refreshPosition();
    expect(button("自动重力任务")).toHaveAttribute("aria-pressed","true");
    expect(screen.queryByText("/StartGravityID")).not.toBeInTheDocument();
    expect(screen.queryByText(/写入 Jetson YAML/)).not.toBeInTheDocument();
    expect(screen.getByText("专用 JTC · MIT")).toBeVisible();
    expect(within(screen.getByRole("table",{name:"小行程重力姿态"})).getAllByRole("row")).toHaveLength(14);
    if (wide) {
      click("大行程");
      expect(checkGravity()).toBeDisabled();
      fireEvent.click(wideCheck());
    }
    expect(checkGravity()).toBeEnabled();
    expect(button("启动自动辨识")).toBeDisabled();
    fireEvent.click(checkGravity());
    frameAt(api, 2, -.702);
    await refreshPosition();
    expect(checkGravity()).toBeChecked();
    click("启动自动辨识");
    await refreshPosition();
    const msg = api.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")![0];
    expect(msg).toMatchObject({gravity_route:"managed_mit_v1", managed_start_urad:"0,-701200,-1000000,0,0,0",
      mode:0, joint_mask:30, lock_gripper:true, write_yaml:false, hot_reload:false, confirmation:"ARMED"});
    if (wide) expect(msg).toMatchObject({range_confirmation:"URDF_90",
      range_preview:"-1200000:1200000,-1600000:-150000,-1800000:-150000,-1000000:1000000,-1000000:1000000,-1500000:1500000"});
    else expect(msg).not.toHaveProperty("range_preview");
    api.emit({op:"gravity_id_status",command_id:msg.command_id,status:"awaiting_stop",terminal:false,busy:true});
    expect(screen.queryByRole("table",{name:"重力拟合参数"})).not.toBeInTheDocument();
    api.emit({op:"gravity_id_result",command_id:msg.command_id,task_phase:"succeeded",success:true,terminal:true,
      gravity_scales:[1,1.05,1.05,1.05,1.05,1],torque_biases_nm:[0,.04,.04,.04,.04,0],
      rmse_per_joint:[0,0,0,0,0,0],rmse_total:0,yaml_path:"",fault_code:0,message:"fitted 4 joints; rejected joint-pose samples: 2"});
    expect(button("查看拟合结果")).toBeEnabled();
    expect(screen.getByText(/已拟合 4 个关节，剔除 2 个关节姿态样本/)).toBeVisible();
    expect(within(screen.getByRole("table",{name:"重力拟合参数"})).getAllByText("1.0500")).toHaveLength(4);
    expect(button("导出 JSON")).toBeEnabled();
  });

  const posVelProps = () => {
    const base = managedProps();
    return {
      ...base, profilesSupported: true,
      trajectoryDrive: { ...base.trajectoryDrive, identification: "gravity_pos_vel" as const,
        drive_mode: "POS_VEL" as const, lease_id: 99, motor_speed_limit: .2, gravity_drive_identity: "345:5:21:99" },
      controllers: { ...base.controllers, controllers: base.controllers.controllers.map((c, i) => ({
        ...c,
        typeName: i === 3 ? "microros_stm32h723_bridge/PosVelGravityIdentificationController" : c.typeName,
        claimedInterfaces: i === 1 ? ARM_JOINT_NAMES.flatMap(j => [j + "/position", j + "/velocity"]) :
          i === 2 ? ["gripper_finger_left_joint/velocity", "gripper_finger_left_joint/position"] : [],
      })) },
    };
  };

  it.each([false, true])("only sends POS_VEL on its own seven-joint session, wide=%s", async wide => {
    const api = fixture();
    render(<GravityIdentificationPage {...posVelProps()} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    expect(screen.getByText("专用 JTC · POS_VEL")).toBeVisible();
    expect(screen.getByText(/该值不限制电机实际输出/)).toBeVisible();
    expect(screen.queryByText("MIT 编码上限")).toBeNull();
    expect(screen.queryByLabelText("放宽 J1、J3 到位容差")).toBeNull();
    if (wide) {
      click("大行程");
      expect(checkGravity()).toBeDisabled();
      fireEvent.click(wideCheck());
    }
    expect(checkGravity()).toBeEnabled();
    fireEvent.click(checkGravity());
    click("启动自动辨识");
    await refreshPosition();
    const msg = api.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")![0];
    expect(msg).toMatchObject({ gravity_route:"managed_pos_vel_v1", gravity_drive_identity:"345:5:21:99",
      managed_start_urad:"0,-700000,-1000000,0,0,0", mode:0, joint_mask:30, lock_gripper:true,
      write_yaml:false, hot_reload:false, confirmation:"ARMED" });
    expect(msg.range_confirmation).toBe(wide ? "URDF_90" : undefined);
    const fit = { op:"gravity_id_result", command_id:msg.command_id, task_phase:"succeeded", success:true, terminal:true,
      gravity_scales:[1,1.05,1.05,1.05,1.05,1], torque_biases_nm:[0,.04,.04,.04,.04,0],
      rmse_per_joint:[0,0,0,0,0,0], rmse_total:0, yaml_path:"", fault_code:0,
      message:"fitted 4 joints; rejected joint-pose samples: 0" };
    api.emit({ ...fit, gravity_profile: 4 });
    expect(screen.queryByRole("table",{name:"重力拟合参数"})).toBeNull();
    api.emit({ ...fit, gravity_profile: wide ? 8 : 7 });
    expect(button("导出 JSON")).toBeEnabled();
    expect(screen.getByText(wide ? /POS_VEL · 大行程/ : /POS_VEL · 小行程/)).toBeVisible();
  });

  it("blocks POS_VEL for stale or mismatched evidence, excessive speed and any effort claim", async () => {
    const api = fixture(), props = posVelProps();
    const view = render(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    fireEvent.click(checkGravity());
    expect(checkGravity()).toBeChecked();
    const conflict = props.controllers.controllers.map((c, i) => i === 3 ? { ...c, claimedInterfaces: ["joint1/effort"] } : c);
    for (const change of [
      { hardwareMode: 0 }, { profilesSupported: false }, { controllers: { ...props.controllers, controllers: conflict } },
      ...[{ lease_id: 0 }, { gravity_drive_identity: "345:5:21:100" }, { source_id: "22" }, { joint_mask: 63 },
        { motor_speed_limit: .1 }, { fresh: false }, { drive_mode: "MIT" as const }].map(d => ({
          trajectoryDrive: { ...props.trajectoryDrive, ...d },
        })),
    ]) {
      view.rerender(<GravityIdentificationPage {...props} {...change} bridge={api.bridge} />);
      expect(checkGravity()).not.toBeChecked();
      expect(checkGravity()).toBeDisabled();
    }
    expect(api.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")).toBeUndefined();
  });

  it("opts in for standard MIT only and retains the review flags even when a later pose fails", async () => {
    const api = fixture(), base = managedProps();
    const props = { ...base, profilesSupported: true,
      trajectoryDrive: { ...base.trajectoryDrive, gravity_drive_identity: "345:5:21:0" } };
    const view = render(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    const relaxed = () => screen.getByLabelText("放宽 J1、J3 到位容差");
    expect(relaxed()).not.toBeChecked();
    fireEvent.click(checkGravity());
    fireEvent.click(relaxed());
    expect(checkGravity()).not.toBeChecked();
    click("大行程");
    expect(screen.queryByLabelText("放宽 J1、J3 到位容差")).toBeNull();
    click("小行程");
    expect(relaxed()).not.toBeChecked();
    fireEvent.click(relaxed());
    fireEvent.click(checkGravity());
    view.rerender(<GravityIdentificationPage {...props} profilesSupported={false} bridge={api.bridge} />);
    expect(checkGravity()).not.toBeChecked();
    view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    expect(relaxed()).not.toBeChecked();
    fireEvent.click(relaxed());
    fireEvent.click(checkGravity());
    click("启动自动辨识");
    await refreshPosition();
    const msg = api.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")![0];
    expect(msg).toMatchObject({ gravity_route:"managed_mit_measured_v1", gravity_drive_identity:"345:5:21:0" });
    const review = "第 1 姿 J1、J3 超过 0.030 rad，待复核";
    api.emit({ op: "gravity_id_feedback", phase: 5, pose_index: 0, pose_count: 12, command_id: msg.command_id,
      active_joint_mask: 30, fault_code: 0, rmse_running: 0, message: review,
      measured_effort_nm: Array(6).fill(.4), model_effort_nm: Array(6).fill(.3), residual_nm: Array(6).fill(.1) });
    expect(screen.getByText("采样中，有姿态待复核")).toBeVisible();
    expect(screen.queryByText("等待到位，暂不采样")).toBeNull();
    click("中止辨识");
    expect(screen.getByText("正在请求中止")).toBeVisible();
    await refreshPosition();
    expect(screen.getByText("中止已受理，等待任务结束")).toBeVisible();
    expect(screen.queryByText("采样中，有姿态待复核")).toBeNull();
    api.emit({op:"gravity_id_result", gravity_profile:6, command_id:msg.command_id, task_phase:"failed", success:false,
      terminal:true, message:"换姿后等待到位超时\n" + review + "\n第 9 姿 J3 超过 0.030 rad，待复核" });
    expect(screen.getByLabelText("待复核姿态")).toHaveTextContent(/第 1 姿 J1、J3.*第 9 姿 J3.*卡滞/);
    expect(relaxed()).not.toBeChecked();
    expect(checkGravity()).not.toBeChecked();
    expect(screen.queryByRole("button",{name:"导出 JSON"})).toBeNull();
  });

  it.each(["timeout", "converge", "cancel", "disconnect"])("shows measured arrival errors only while waiting (%s)", async outcome => {
    const api = fixture();
    render(<GravityIdentificationPage {...managedProps()} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    fireEvent.click(checkGravity());
    click("启动自动辨识");
    await refreshPosition();
    const { command_id } = api.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")![0];
    const rows = ARM_JOINT_NAMES.map((_, i) =>
      `J${i + 1} 目标 0.450000，实测 0.400000，偏差 0.050000 rad`).join("\n");
    const event = { op: "gravity_id_feedback", phase: 4, pose_index: 0, pose_count: 12, command_id,
      active_joint_mask: 30, fault_code: 0, rmse_running: 0, message: "等待到位，最多 5 秒，暂不采样。\n" + rows };
    api.emit({ ...event, command_id: "other" });
    expect(screen.queryByLabelText("到位偏差")).toBeNull();
    api.emit(event);
    expect(screen.getByRole("status")).toHaveTextContent("等待到位，暂不采样");
    expect(screen.getByLabelText("到位偏差")).toHaveTextContent(/J1 目标.*J6 目标.*实测 0.400000/);
    expect(screen.getByText("等待采样")).toBeVisible();
    const table = screen.getByRole("table", { name: "最近一次采样力矩" });
    expect(within(table).getAllByText("—")).toHaveLength(18);
    expect(button("查看到位偏差")).toBeEnabled();
    expect(button("中止辨识")).toBeEnabled();
    if (outcome === "timeout") {
      api.emit({ op: "gravity_id_result", command_id, terminal: true, task_phase: "failed", success: false,
        fault_code: 0, message: "换姿后等待到位超时（5 秒）。\n" + rows });
      expect(screen.getByText(/换姿后等待到位超时/)).toHaveTextContent(/J1 目标.*J6 目标.*0.050000 rad/);
      expect(screen.getByRole("status")).toHaveTextContent("辨识失败");
      expect(button("查看任务结果")).toBeEnabled();
      expect(screen.queryByRole("button", { name: "导出 JSON" })).toBeNull();
    } else if (outcome === "converge") {
      api.emit({ ...event, message: "" });
      expect(screen.queryByLabelText("到位偏差")).toBeNull();
      api.emit({ ...event, phase: 5, message: "", residual_nm: Array(6).fill(0),
        measured_effort_nm: Array(6).fill(1), model_effort_nm: Array(6).fill(1) });
      expect(screen.getByText("姿态 1")).toBeVisible();
      api.emit({ ...event, phase: 3, pose_index: 1, message: "" });
    } else if (outcome === "cancel") {
      click("中止辨识");
      await refreshPosition();
      api.emit(event);
    } else api.emit({ op: "disconnected" });
    expect(screen.queryByLabelText("到位偏差")).toBeNull();
    expect(screen.getByRole("status")).not.toHaveTextContent("等待到位，暂不采样");
    expect(screen.queryByRole("button", { name: "查看到位偏差" })).toBeNull();
    expect(api.request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal")).toHaveLength(1);
  });

  const measuredHome = [-.0700, -.0105, -.0280, .0181, .0143, -.0158];
  async function previewHome(q: number[]) {
    const api = fixture();
    const urdf = rangeModel.replace(/(name="joint[23]".*?lower=)"-2" upper="2"/g, '$1"-3.14" upper="0"');
    render(<GravityIdentificationPage {...managedProps()} urdf={urdf} bridge={api.bridge} />);
    const frame = (sec: number, position: number[]) => api.emit({
      op: "topic_message", topic: "/stm32/joint_states", data: {
        name: ARM_JOINT_NAMES, position, velocity: Array(6).fill(0), effort: Array(6).fill(0),
        header: { stamp: { sec, nanosec: 0 } },
      },
    });
    frame(1, q);
    await refreshPosition();
    click("大行程");
    return { frame, goals: () => api.request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal") };
  }

  it("previews the HOME approach and binds the measured start with both confirmations and unchanged targets", async () => {
    const { goals } = await previewHome(measuredHome);
    expect(screen.getByText(/六轴最大偏差 J1 为 0.0700 rad/)).toHaveTextContent("J2、J3 将从实测位置");
    expect(screen.queryByText(/起点超出大行程区间/)).toBeNull();
    expect(within(screen.getByRole("table", { name: "大行程区间" })).getByText("-0.0105")).toBeVisible();
    expect(wideCheck()).toBeEnabled();
    expect(checkGravity()).toBeDisabled();
    fireEvent.click(wideCheck());
    expect(button("启动自动辨识")).toBeDisabled();
    fireEvent.click(checkGravity());
    expect(goals()).toHaveLength(0);
    click("启动自动辨识");
    await refreshPosition();
    expect(goals()).toHaveLength(1);
    expect(goals()[0][0]).toMatchObject({
      gravity_route: "managed_mit_v1", managed_start_urad: "-70000,-10500,-28000,18100,14300,-15800",
      range_confirmation: "URDF_90",
      range_preview: "-1200000:1200000,-1600000:-157000,-1800000:-157000,-1000000:1000000,-1000000:1000000,-1500000:1500000",
    });
  });

  it.each(["确认", "启动"])("rechecks the latest HOME boundary at %s before the next preview frame", async when => {
    const { frame, goals } = await previewHome([.1, ...measuredHome.slice(1)]);
    fireEvent.click(wideCheck());
    if (when === "启动") fireEvent.click(checkGravity());
    frame(2, [.100001, ...measuredHome.slice(1)]);
    if (when === "确认") fireEvent.click(checkGravity());
    else click("启动自动辨识");
    expect(goals()).toHaveLength(0);
    expect(checkGravity()).not.toBeChecked();
    expect(wideCheck()).not.toBeChecked();
    await refreshPosition();
    expect(wideCheck()).toBeDisabled();
    expect(screen.getAllByText(/J1 距 HOME 0.100001 rad/).length).toBeGreaterThan(0);
  });

  it("retains the 0.003 rad drift check even within HOME", async () => {
    const { frame, goals } = await previewHome(measuredHome);
    fireEvent.click(wideCheck());
    fireEvent.click(checkGravity());
    frame(2, [-.074, ...measuredHome.slice(1)]);
    click("启动自动辨识");
    expect(goals()).toHaveLength(0);
    expect(wideCheck()).not.toBeChecked();
    expect(screen.getByText(/起点变化超过 0.003 rad/)).toBeVisible();
  });

  it("revokes managed confirmation for live drift, stale groups, changed epochs and disabled outputs", async () => {
    const api = fixture(), props = managedProps();
    const view = render(<GravityIdentificationPage {...props} bridge={api.bridge} />);
    frameAt(api, 1, -.7);
    await refreshPosition();
    fireEvent.click(checkGravity());
    frameAt(api, 2, -.704);
    click("启动自动辨识");
    expect(checkGravity()).not.toBeChecked();
    expect(screen.getByText(/本次未发送|起点已变化/)).toBeVisible();
    await refreshPosition();
    fireEvent.click(checkGravity());
    expect(checkGravity()).toBeChecked();
    view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge} trajectoryDrive={{...props.trajectoryDrive,control_epoch:6}} />);
    expect(checkGravity()).not.toBeChecked();
    for (const changed of [
      {controllers:{...props.controllers,fresh:false}}, {controllers:{...props.controllers,controllers:[]}},
      {hardwareMode:3}, {managedSupported:false}, {trajectoryDrive:{...props.trajectoryDrive,hold_for_switch:true}},
      {trajectoryDrive:{...props.trajectoryDrive,joint_mask:63}}, {trajectoryDrive:{...props.trajectoryDrive,fresh:false}},
    ]) {
      view.rerender(<GravityIdentificationPage {...props} bridge={api.bridge} {...changed} />);
      expect(checkGravity()).toBeDisabled();
    }
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
  });

  it("opens the friction preset without moving and clears confirmation on a stale or duplicate controller group", async () => {
    const api = fixture(), props = managedProps();
    const controllers = {...props.controllers, controllers:[
      {name:"joint_state_broadcaster", typeName:"joint_state_broadcaster/JointStateBroadcaster"},
      {name:"arm_trajectory_controller", typeName:"joint_trajectory_controller/JointTrajectoryController"},
      {name:"gripper_trajectory_controller", typeName:"joint_trajectory_controller/JointTrajectoryController"},
      {name:"gravity_compensation_controller", typeName:"microros_stm32h723_bridge/GravityCompensationController"},
    ].map(c=>({...c, state:"active"}))};
    const viewProps = {...props, bridge:api.bridge, controllers, sweepSupported:true, directionSupported:true,
      trajectoryDrive:{...props.trajectoryDrive,identification:"friction" as const}};
    const view = render(<GravityIdentificationPage {...viewProps}/>);
    frameAt(api, 1, -.7);
    await refreshPosition();
    expect(button("摩擦力辨识")).toHaveAttribute("aria-pressed", "true");
    expect(sweepCheck()).toBeEnabled();
    fireEvent.click(sweepCheck());
    expect(sweepCheck()).toBeChecked();
    view.rerender(<GravityIdentificationPage {...viewProps} sweepModelReady={false}/>);
    expect(screen.getByText(/等待 MoveIt 提供六轴模型/)).toBeVisible();
    expect(sweepCheck()).toBeDisabled();
    expect(sweepCheck()).not.toBeChecked();
    view.rerender(<GravityIdentificationPage {...viewProps} sweepModelReady/>);
    expect(sweepCheck()).toBeEnabled();
    fireEvent.click(sweepCheck());
    view.rerender(<GravityIdentificationPage {...viewProps} controllers={{...controllers, fresh:false}}/>);
    expect(sweepCheck()).toBeDisabled();
    expect(sweepCheck()).not.toBeChecked();
    const duplicate = [...controllers.controllers.slice(0,3), controllers.controllers[0]];
    view.rerender(<GravityIdentificationPage {...viewProps} controllers={{...controllers,controllers:duplicate}}/>);
    expect(sweepCheck()).toBeDisabled();
    for (const mode of ["POS_VEL", "MIT"] as const) {
      view.rerender(<GravityIdentificationPage {...viewProps} trajectoryDrive={{...viewProps.trajectoryDrive,
        identification:"none", drive_mode:mode}}/>);
      expect((sweepCheck() as HTMLInputElement).disabled).toBe(mode !== "MIT");
      expect(sweepCheck()).not.toBeChecked();
    }
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
  });

  it("directs ordinary MIT to the dedicated mode and never submits a legacy gravity goal", async () => {
    const api = fixture(), props = managedProps(), open=vi.fn();
    render(<GravityIdentificationPage {...props} bridge={api.bridge} onControl={open}
      trajectoryDrive={{...props.trajectoryDrive, identification:"none"}} />);
    click("自动重力任务");
    frameAt(api, 1, -.7);
    await refreshPosition();
    expect(checkGravity()).toBeDisabled();
    click("打开控制模式");
    expect(open).toHaveBeenCalledOnce();
    expect(api.request.mock.calls.every(([m]) => m.op === "gravity_id_status")).toBe(true);
  });

  it("previews all gravity targets and does not silently fall back on a changed or invalid range", async () => {
    const { bridge, emit, request } = fixture();
    const props = { bridge, connected: true, tableSupported: true, urdf: rangeModel, wideSupported: true };
    const view = render(<GravityIdentificationPage {...props} />);
    const frame = (sec: number, j2: number) => emit({ op: "topic_message", topic: "/stm32/joint_states",
      data: { name: ARM_JOINT_NAMES, position: [0, j2, -1, 0, 0, 0], velocity: Array(6).fill(0), effort: Array(6).fill(0),
        header: { stamp: { sec, nanosec: 0 } } } });
    const check = () => screen.getByRole("checkbox", { name: "安全确认" });
    click("自动重力任务");
    click("大行程");
    frame(100, 0);
    await refreshPosition();
    expect(screen.getByText(/J2 起点超出/)).toBeVisible();
    expect(wideCheck()).toBeDisabled();
    frame(101, -1);
    await refreshPosition();
    expect(wideCheck()).toBeEnabled();
    fireEvent.click(screen.getByText(/查看六轴 12 个目标姿态/));
    expect(within(screen.getByRole("table", { name: "大行程重力姿态" })).getAllByRole("row")).toHaveLength(13);
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    fireEvent.click(screen.getByLabelText("J1"));
    expect(wideCheck()).not.toBeChecked();
    expect(check()).not.toBeChecked();
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    view.rerender(<GravityIdentificationPage {...props} urdf="<robot/>" />);
    expect(button("大行程")).toHaveAttribute("aria-pressed", "true");
    expect(wideCheck()).toBeDisabled();
    expect(check()).not.toBeChecked();
    expect(button("启动自动辨识")).toBeDisabled();
    view.rerender(<GravityIdentificationPage {...props} />);
    frame(102, -1);
    await refreshPosition();
    expect(wideCheck()).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/换姿速度/), { target: { value: ".2" } });
    expect(wideCheck()).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/换姿速度/), { target: { value: ".15" } });
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    await act(async () => click("启动自动辨识"));
    expect(request.mock.calls.at(-1)![0]).toMatchObject({ op: "gravity_id_send_goal", mode: 0, range_confirmation: "URDF_90",
      range_preview: "-1200000:1200000,-1600000:-150000,-1800000:-150000,-1000000:1000000,-1000000:1000000,-1500000:1500000" });
  });

  it("retains both gravity confirmations for fresh in-range feedback and revokes them on motion or loss of eligibility", async () => {
    const { bridge, emit, request } = fixture();
    const props = { bridge, connected: true, tableSupported: true, wideSupported: true, urdf: rangeModel };
    const view = render(<GravityIdentificationPage {...props} />);
    const tick = async (sec: number, j2: number, speed = 0) => {
      emit({ op: "topic_message", topic: "/stm32/joint_states", data: {
        name: ARM_JOINT_NAMES, position: [0, j2, -1, 0, 0, 0], velocity: [0, 0, 0, 0, speed, 0],
        effort: Array(6).fill(0), header: { stamp: { sec, nanosec: 0 } },
      } });
      await refreshPosition();
    };
    const check = () => screen.getByRole("checkbox", { name: "安全确认" });
    click("自动重力任务");
    click("大行程");
    await tick(100, -1);
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    await tick(101, -.99);
    expect(wideCheck()).toBeChecked();
    expect(check()).toBeChecked();
    await tick(102, -.99, .021);
    expect(wideCheck()).toBeDisabled();
    expect(wideCheck()).not.toBeChecked();
    expect(check()).not.toBeChecked();
    await tick(103, -1);
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    await tick(104, 0);
    expect(wideCheck()).toBeDisabled();
    expect(check()).not.toBeChecked();
    await tick(105, -1);
    fireEvent.click(wideCheck());
    fireEvent.click(check());
    view.rerender(<GravityIdentificationPage {...props} wideSupported={false} />);
    expect(button("大行程")).toHaveAttribute("aria-pressed", "true");
    expect(wideCheck()).not.toBeChecked();
    expect(check()).not.toBeChecked();
    expect(button("启动自动辨识")).toBeDisabled();
    expect(request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal")).toHaveLength(0);
  });

  it("checks the latest gravity start against the confirmed interval even before the next preview refresh", async () => {
    const { bridge, emit, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected tableSupported urdf={rangeModel} wideSupported />);
    click("自动重力任务");
    click("大行程");
    const frame = (sec: number, j2: number) => emit({ op: "topic_message", topic: "/stm32/joint_states",
      data: { name: ARM_JOINT_NAMES, position: [0, j2, -1, 0, 0, 0], velocity: Array(6).fill(0),
        effort: Array(6).fill(0), header: { stamp: { sec, nanosec: 0 } } } });
    frame(100, -1);
    await refreshPosition();
    const check = screen.getByRole("checkbox", { name: "安全确认" });
    const confirmRange = screen.getByRole("checkbox", { name: "大行程确认" });
    fireEvent.click(confirmRange);
    fireEvent.click(check);
    frame(101, -.14);
    click("启动自动辨识");
    expect(request.mock.calls.map(([message]) => message.op)).toEqual(["gravity_id_status"]);
    expect(screen.getByText(/本次未发送，J2 起点超出/)).toBeVisible();
    expect(confirmRange).not.toBeChecked();
    expect(check).not.toBeChecked();
    expect(button("大行程")).toHaveAttribute("aria-pressed", "true");
  });
});

it("separates measured pairing, a weak viscous term and the frame cap on an offline replay", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const rows = [.08, -.08, .16, -.16].flatMap((speed, pass) =>
    Array.from({ length: 91 }, (_, i) => ({
      timeS: (91 * pass + i) / 50,
      position: [speed * (i - 45) / 50, 0, 0, 0, 0, 0],
      velocity: [speed, 0, 0, i % 7 === 0 ? -.022 : 0, 0, 0],
      effort: [Math.sign(speed) * (.8 + (i % 2 ? .06 : -.06)) + .1 * speed, 0, 0, 0, 0, 0],
    })));
  const f = { name: "sweep.json", size: 100, text: async () => encodeSamples(rows) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [f] } });
  fireEvent.click(await screen.findByRole("button", { name: "查看已拟合的 J1" }));
  const stats = screen.getByRole("group", { name: "实测配对统计" });
  expect(stats).toHaveTextContent(/时间窗复核.*正向 \d+ 帧.*反向 \d+ 帧.*初配 \d+ 对.*保留 \d+ 对/);
  expect(stats).toHaveTextContent("请勿直接用于补偿");
  expect(screen.getByRole("group", { name: "分速率实测力矩" })).toBeVisible();
  expect(screen.getByRole("img", { name: "实测点和拟合直线" }).querySelector("line")).not.toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(/J1 · \d+ 对 · 黏性待复核/);
  expect(screen.getByText(/上限 8,?000/)).toBeVisible();
  expect(button("导出样本")).toBeEnabled();
  expect(button("启动 J1 自动往返")).toBeDisabled();
  click("J2");
  expect(screen.getByText("未形成有效配对")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("J2 · 0 对");
  expect(screen.queryByRole("group", { name: "分速率实测力矩" })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("opens imported three-speed samples on the measured axis without changing the motion profile", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const metadata = { axis: 5, profile: "triple_both", startUrad: -43100 } as const;
  const file = { name: "J6.json", size: 100, text: async () => encodeSamples(example.slice(0, 15), metadata) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [file] } });
  await waitFor(() => expect(button("J6")).toHaveAttribute("aria-pressed", "true"));
  expect(button("两档（默认）")).toHaveAttribute("aria-pressed", "true");
  expect(button("启动 J6 自动往返")).toBeDisabled();
  expect(screen.queryByLabelText("本次连接的三档记录")).toBeNull();
  expect(screen.getAllByText(/记录时长与三档行程不符/)[0]).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

it("exposes measured torque on the sampled axis without authorizing a rejected model or motion", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const rows = [.078, -.078, .153, -.153].flatMap((speed, pass) =>
    Array.from({ length: 51 }, (_, i) => ({
      timeS: (51 * pass + i) / 50,
      position: [speed * (i - 25) / 50, 0, 0, 0, 0, 0],
      velocity: [speed, 0, 0, 0, 0, 0],
      effort: [2 + Math.sign(speed) * (pass < 2 ? 1.3785 : 1.3398), 0, 0, 0, 0, 0],
    })));
  const f = { name: "J1.json", size: 100, text: async () => encodeSamples(rows) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [f] } });
  const other = await screen.findByRole("button", { name: "查看 J1 的实测配对" });
  expect(button("J2")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(other);
  const bands = screen.getByRole("group", { name: "分速率实测力矩" });
  expect(bands).toHaveTextContent(/0.0780 rad\/s.*1.3785 N·m.*0.1530 rad\/s.*1.3398 N·m/);
  expect(screen.getByRole("status")).toHaveTextContent(/J1 · \d+ 对 · 模型不适用/);
  expect(screen.getByRole("group", { name: "实测配对统计" })).toHaveTextContent(/未生成参数.*阻力随速率升高而下降/);
  const plot = screen.getByRole("img", { name: "实测配对点" });
  expect(plot.querySelectorAll("circle").length).toBeGreaterThan(6);
  expect(plot.querySelector("line")).toBeNull();
  expect(screen.queryByText("━ 拟合")).toBeNull();
  expect(button("导出参数报告")).toBeDisabled();
  expect(button("导出样本")).toBeEnabled();
  expect(button("启动 J1 自动往返")).toBeDisabled();
  click("清空");
  expect(screen.queryByRole("group", { name: "分速率实测力矩" })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

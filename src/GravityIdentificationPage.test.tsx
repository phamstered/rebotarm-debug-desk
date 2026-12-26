import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  it("keeps the sweep locked until a matching target and fits only recorded feedback", async () => {
    mock.native = true;
    const { bridge, sample, emit, request } = fixture();
    render(<GravityIdentificationPage bridge={bridge} connected sweepSupported />);
    click("摩擦力辨识");
    sample(0);
    const arm = screen.getByRole("checkbox", { name: /已核对轴号/ });
    await waitFor(() => expect(arm).toBeEnabled());
    fireEvent.click(arm);
    click("启动 J2 自动往返");
    const id = request.mock.calls.at(-1)![0].command_id;
    await screen.findByText(/轨迹已发布/);
    for (let i = 204; i < 408; i++) sample(i);
    const event = { op: "trajectory_task_state", command_id: id, terminal: true, task_phase: "succeeded" };
    emit({ ...event, evidence: "published" });
    expect(button("导出参数报告")).toBeDisabled();
    emit({ ...event, evidence: "target_observed" });
    expect(button("导出参数报告")).toBeEnabled();
    expect(within(screen.getAllByRole("row")[2]).getByText("已拟合")).toBeVisible();
    expect(screen.getByRole("heading", { name: /逐轴结果.*1 \/ 6/ })).toBeVisible();
  });
});

describe("identification operation transitions", () => {
  const confirmation = () => screen.getByRole("checkbox", { name: /已核对轴号/ });
  const status = () => screen.getByRole("status");
  async function ready() {
    mock.native = true;
    const api = fixture();
    const props = { bridge: api.bridge, connected: true, sweepSupported: true, connectionKey: "robot-a" };
    const view = render(<GravityIdentificationPage {...props} />);
    click("摩擦力辨识");
    api.sample(0);
    await waitFor(() => expect(confirmation()).toBeEnabled());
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
    expect(button("导出参数报告")).toBeDisabled();
    sample(1);
    expect(await screen.findByRole("img", { name: /J2 本轮力矩/ })).toBeVisible();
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
    await waitFor(() => expect(status()).toHaveTextContent("等待停稳核验"));
    expect(mock.invoke).toHaveBeenCalledTimes(2);
    await act(async () => resolve({ op: "trajectory_command_ack", command_id, accepted: true }));
    expect(status()).toHaveTextContent("等待停稳核验");
    expect(button("等待停稳核验")).toBeDisabled();
    emit({ op: "trajectory_task_state", command_id, task_phase: "canceled", terminal: true, evidence: "hold_observed" });
    expect(status()).toHaveTextContent("已核验停止");
    expect(confirmation()).not.toBeChecked();
    expect(button("启动 J2 自动往返")).toBeDisabled();
  });

  it("reflects a Bridge-initiated stop before a terminal and discards the interrupted samples", async () => {
    const { sample, emit, request } = await ready();
    fireEvent.click(confirmation());
    click("启动 J2 自动往返");
    await screen.findByText(/轨迹已发布/);
    const command_id = request.mock.calls.at(-1)![0].command_id;
    sample(1);
    emit({ op: "trajectory_task_state", command_id, task_phase: "stopping", terminal: false });
    expect(status()).toHaveTextContent("远端已进入停止流程");
    expect(button("等待停稳核验")).toBeDisabled();
    emit({ op: "trajectory_task_state", command_id, task_phase: "succeeded", terminal: true, evidence: "target_observed" });
    expect(button("导出样本")).toBeDisabled();
    expect(status()).toHaveTextContent("未采用本次样本");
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

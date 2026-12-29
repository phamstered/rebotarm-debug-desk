import { terminalOutput } from "./test/terminal";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GravityActionPanel } from "./GravityActionPanel";
import { useGravityAction } from "./useGravityAction";
import { defaultGravityIdGoalForm } from "./gravityIdentificationLogic";
import type { BridgeEnvelope } from "./types";

const doubles = vi.hoisted(() => ({
  request: vi.fn(),
  listener: undefined as ((message: BridgeEnvelope) => void) | undefined,
  onSession: vi.fn(),
  save: vi.fn(),
}));
vi.mock("./identificationDataLogic", () => ({ saveIdentificationFile: doubles.save }));

const bridge = {
  request: doubles.request,
  onMessage(listener: (message: BridgeEnvelope) => void) {
    doubles.listener = listener;
    return () => { doubles.listener = undefined; };
  },
} as never;

const ack = (m: BridgeEnvelope) => ({ op: m.op + "_ack", accepted: true, command_id: m.command_id });
const idle = { op: "gravity_id_status", busy: false };
const zero = [0, 0, 0, 0, 0, 0];
const feedback = {
  op: "gravity_id_feedback", phase: 5, pose_index: 2, pose_count: 8, active_joint_mask: 30,
  residual_nm: [0.1, 0, 0, 0, 0, 0], measured_effort_nm: [1, 0, 0, 0, 0, 0], model_effort_nm: [0.9, 0, 0, 0, 0, 0],
  rmse_running: 0, fault_code: 0, message: "capturing pose 2",
};
const result = {
  op: "gravity_id_result", terminal: true, task_phase: "succeeded", success: true, fault_code: 0,
  gravity_scales: [1, 1.2, 1, 1, 1, 1], torque_biases_nm: zero,
  rmse_per_joint: [0.01, 0.01, 0.01, 0.01, 0.01, 0.01], rmse_total: 0.02,
  yaml_path: "/tmp/g.yaml", message: "fitted 4 joints; hot_reload deferred: offline",
};
const started = () => doubles.request.mock.calls.find(([m]) => m.op === "gravity_id_send_goal")![0] as BridgeEnvelope;
const startButton = () => screen.getByRole("button", { name: "启动自动辨识" });
const abortButton = () => screen.getByRole("button", { name: "中止辨识" });
const arm = () => screen.getByRole("checkbox", { name: "安全确认" });
const emit = (message: BridgeEnvelope) =>
  act(() => doubles.listener?.({ command_id: started().command_id, ...message }));

async function setup() {
  const user = userEvent.setup();
  const view = render(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected bridge={bridge} onSessionActiveChange={doubles.onSession} />);
  await waitFor(() => expect(arm()).toBeEnabled());
  return { user, view };
}

async function startTask() {
  const context = await setup();
  await context.user.click(arm());
  await context.user.click(startButton());
  return context;
}

beforeEach(() => {
  doubles.onSession.mockClear();
  doubles.request.mockReset().mockImplementation(async (m: BridgeEnvelope) => m.op === "gravity_id_status" ? idle : ack(m));
  doubles.save.mockReset().mockResolvedValue(true);
});

describe("GravityActionPanel", () => {
  it("refuses a low approach on both confirmation and dispatch even before the next render", async () => {
    let actual = zero;
    const unsafe = [0, -1.6, -.6, 1.4, -1.5, -2.2];
    const user = userEvent.setup();
    render(<GravityActionPanel connected bridge={bridge} positions={zero} latestStationaryPositions={() => actual} />);
    await waitFor(() => expect(arm()).toBeEnabled());
    actual = unsafe;
    await user.click(arm());
    expect(arm()).not.toBeChecked();
    expect(screen.getByText(/前往第 1 姿时桌面净空不足/)).toBeVisible();
    actual = zero;
    await user.click(arm());
    expect(startButton()).toBeEnabled();
    actual = unsafe;
    await user.click(startButton());
    expect(screen.getByText(/本次未发送，前往第 1 姿时桌面净空不足/)).toBeVisible();
    expect(startButton()).toBeDisabled();
    expect(doubles.request.mock.calls.some(([m]) => m.op === "gravity_id_send_goal")).toBe(false);
  });

  it("requires ARMED, warns about the gripper, and starts with observable joints and no persistent changes", async () => {
    const { user } = await setup();
    expect(screen.getByText(/主动 HOLD.*前馈.*超时/)).toBeVisible();
    expect(screen.getByText(/保持夹爪启动时的原始位置/)).toBeVisible();
    expect(startButton()).toBeDisabled();
    await user.click(arm());
    expect(startButton()).toBeEnabled();
    await user.click(startButton());
    expect(started()).toMatchObject({ op: "gravity_id_send_goal", confirmation: "ARMED", joint_mask: 30,
      mode: 0, write_yaml: false, hot_reload: false, lock_gripper: true });
    expect(started().command_id).not.toEqual(started().request_id);
    expect(doubles.onSession).toHaveBeenLastCalledWith(true);
    expect(arm()).not.toBeChecked();
    expect(abortButton()).toBeEnabled();
  });

  it("has no unsupported PAYLOAD mode or removed calibration entry and never turns an empty selection into all axes", async () => {
    const { user } = await setup();
    await user.click(screen.getByText("Jetson 启动条件"));
    expect(screen.queryByRole("button", { name: /Joint4/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("辨识模式")).toBeNull();
    expect(screen.getByText(/拒绝 PAYLOAD_SUBMODE/)).toBeVisible();
    await user.click(arm());
    for (const name of ["J2", "J3", "J4", "J5"]) await user.click(screen.getByRole("checkbox", { name }));
    expect(arm()).not.toBeChecked();
    expect(arm()).toBeDisabled();
    expect(startButton()).toBeDisabled();
    expect(screen.getByText("请至少选择一个拟合关节")).toBeVisible();
    expect(doubles.request).not.toHaveBeenCalledWith(expect.objectContaining({ op: "gravity_id_send_goal" }));
  });

  it("resets arming on edits, including hot reload, and allows explicit selection of all joints", async () => {
    const { user } = await setup();
    await user.click(screen.getByLabelText("J1"));
    await user.click(screen.getByLabelText("J6"));
    await user.click(arm());
    await user.click(screen.getByText(/远端保存、热加载/));
    await user.click(screen.getByLabelText(/拟合成功后请求热加载/));
    expect(screen.getByText(/将请求更新已选轴/)).toBeVisible();
    expect(arm()).not.toBeChecked();
    await user.click(arm());
    await user.click(startButton());
    expect(started()).toMatchObject({ joint_mask: 63, hot_reload: true, write_yaml: false });
  });

  it("shows one-based progress, capture values, logs, cancel and result with hot-reload outcome", async () => {
    const { user } = await startTask();
    emit(feedback);
    expect(screen.getByText("CAPTURING")).toBeVisible();
    expect(screen.getByText("姿态 3/8")).toBeVisible();
    expect(await terminalOutput("Gravity")).toContain("capturing pose 2");
    emit({ ...feedback, phase: 3, pose_index: 3, residual_nm: zero, measured_effort_nm: zero, model_effort_nm: zero });
    expect(within(screen.getByRole("table")).getByText("0.9000")).toBeVisible();
    await user.click(abortButton());
    expect(doubles.request).toHaveBeenCalledWith(expect.objectContaining({ op: "gravity_id_cancel", command_id: started().command_id }));
    expect(startButton()).toBeDisabled();
    emit({ op: "gravity_id_status", status: "awaiting_stop" });
    expect(screen.getByText("等待固件停稳")).toBeVisible();
    expect(abortButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "核验任务" })).toBeEnabled();
    emit(result);
    expect(screen.getByText("/tmp/g.yaml")).toBeVisible();
    expect(screen.getByText(/hot_reload deferred/)).toBeVisible();
    expect(doubles.onSession).toHaveBeenLastCalledWith(false);
    await user.click(screen.getByLabelText("J1"));
    await user.click(screen.getByRole("button", { name: "导出 JSON" }));
    expect(doubles.save).toHaveBeenCalledOnce();
    const exported = JSON.parse(doubles.save.mock.calls[0][1]);
    expect(exported.joints[0]).toHaveProperty("error");
    expect(exported.joints[1]).toMatchObject({ name: "joint2", scale: 1.2, count: 8 });
  });

  it("retains the task across old IDs, early DONE, incomplete or contradictory results and idle", async () => {
    const { user } = await startTask();
    for (const message of [
      { ...result, command_id: "old" }, { ...feedback, phase: 9 }, { op: "gravity_id_status", status: "idle" },
      { ...result, terminal: false }, { ...result, gravity_scales: [] }, { ...result, gravity_scales: zero }, { ...result, success: false },
    ]) {
      emit(message);
      expect(abortButton()).toBeEnabled();
      expect(startButton()).toBeDisabled();
    }
    emit(result);
    expect(abortButton()).toBeDisabled();
    expect(arm()).toBeEnabled();
    await user.click(arm());
    expect(startButton()).toBeEnabled();
  });

  it("allows cancellation before acceptance and ignores a late ACK after cancellation or final failure", async () => {
    let resolve!: (reply: unknown) => void;
    doubles.request.mockImplementation(async (m: BridgeEnvelope) => m.op === "gravity_id_send_goal"
      ? new Promise(done => { resolve = done; }) : m.op === "gravity_id_status" ? idle : ack(m));
    const { user } = await startTask();
    expect(screen.getByLabelText("J2")).toBeDisabled();
    await user.click(abortButton());
    await act(async () => resolve(ack(started())));
    expect(screen.getByText("中止已受理，等待任务结束")).toBeVisible();
    expect(abortButton()).toBeDisabled();
    emit({ op: "gravity_id_result", terminal: true, task_phase: "failed", success: false, message: "拒绝目标" });
    expect(screen.getByText("拒绝目标")).toBeVisible();
    expect(abortButton()).toBeDisabled();
    expect(arm()).toBeEnabled();
  });

  it("preserves an uncertain command across disconnect and accepts only matching proof on reconnect", async () => {
    let resolve!: (value: unknown) => void;
    doubles.request.mockImplementation(async (m: BridgeEnvelope) => m.op === "gravity_id_send_goal"
      ? new Promise(done => { resolve = done; }) : idle);
    const { user, view } = await startTask();
    emit(feedback);
    emit({ op: "disconnected" });
    view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected={false} bridge={bridge} onSessionActiveChange={doubles.onSession} />);
    await act(async () => resolve(ack(started())));
    expect(screen.getByText("连接中断，停止未确认")).toBeVisible();
    expect(screen.queryByText("CAPTURING")).toBeNull();
    expect(startButton()).toBeDisabled();
    expect(doubles.onSession).toHaveBeenLastCalledWith(true);
    const command_id = started().command_id;
    const retained = { op: "gravity_id_task_status", command_id, known: true, terminal: true, status: "succeeded", busy: false };
    doubles.request.mockResolvedValueOnce({ ...retained, result: { ...result, command_id: "another" } });
    view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected bridge={bridge} onSessionActiveChange={doubles.onSession} />);
    expect(await screen.findByText(/终态与原任务不匹配/)).toBeVisible();
    expect(abortButton()).toBeEnabled();
    expect(doubles.request).toHaveBeenLastCalledWith({ op: "gravity_id_task_status", command_id });
    doubles.request.mockResolvedValueOnce({ ...retained, result: { ...result, command_id } });
    await user.click(screen.getByRole("button", { name: "核验任务" }));
    expect(screen.getByText("拟合成功")).toBeVisible();
    expect(doubles.onSession).toHaveBeenLastCalledWith(false);
    expect(doubles.request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal")).toHaveLength(1);
  });

  it("keeps ambiguous submissions locked and rejects wrong cancellation IDs", async () => {
    const { user } = await setup();
    doubles.request.mockResolvedValueOnce({ op: "gravity_id_pending", message: "结果未知" });
    await user.click(arm());
    await user.click(startButton());
    expect(screen.getByText("结果未知")).toBeVisible();
    doubles.request.mockResolvedValueOnce({ op: "gravity_id_cancel_ack", command_id: "wrong", accepted: true });
    await user.click(abortButton());
    expect(screen.getByText(/未确认取消受理/)).toBeVisible();
    expect(arm()).toBeDisabled();
    expect(abortButton()).toBeEnabled();
  });

  it("releases a correlated negative admission only and does not arm again", async () => {
    const { user } = await setup();
    doubles.request.mockImplementationOnce(async (m: BridgeEnvelope) => ({ ...ack(m), accepted: false, message: "未下发" }));
    await user.click(arm());
    await user.click(startButton());
    expect(screen.getByText("未下发")).toBeVisible();
    expect(abortButton()).toBeDisabled();
    expect(arm()).toBeEnabled();
    expect(arm()).not.toBeChecked();
  });
});

it("revokes arming when replay or a hidden panel blocks starting and preserves the cancel path", async () => {
  const { user, view } = await setup();
  await user.click(arm());
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} startBlocked="回放中" />);
  expect(arm()).not.toBeChecked();
  expect(startButton()).toBeDisabled();
  expect(screen.getByText("回放中")).toBeVisible();
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} />);
  expect(startButton()).toBeDisabled();
  await user.click(arm());
  await user.click(startButton());
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} startBlocked="未就绪" />);
  expect(abortButton()).toBeEnabled();
  await user.click(abortButton());
  expect(doubles.request).toHaveBeenLastCalledWith(expect.objectContaining({ op: "gravity_id_cancel", command_id: started().command_id }));
});

it("does not export controller priors after conflicting feedback masks", async () => {
  await startTask();
  emit({ ...feedback, active_joint_mask: 63 });
  emit(feedback);
  emit(result);
  expect(screen.getByRole("button", { name: "导出 JSON" })).toBeDisabled();
  expect(screen.queryByRole("table", { name: "重力拟合参数" })).toBeNull();
});

it("keeps an in-progress task locked against delayed admission errors after a positive status check", async () => {
  const { user } = await setup();
  doubles.request.mockRejectedValueOnce(new Error("请求超时"));
  await user.click(arm());
  await user.click(startButton());
  const { command_id, request_id } = started();
  expect(screen.getByText("请求超时")).toBeVisible();
  emit({ op: "error", request_id, command_id: "wrong", message: "迟到的错误" });
  expect(abortButton()).toBeEnabled();
  doubles.request.mockResolvedValueOnce({
    op: "gravity_id_task_status", command_id, known: true, terminal: false, status: "executing", busy: true,
  });
  await user.click(screen.getByRole("button", { name: "核验任务" }));
  emit({ op: "error", request_id, message: "迟到的错误" });
  expect(screen.getByText("执行中")).toBeVisible();
  expect(abortButton()).toBeEnabled();
  expect(arm()).toBeDisabled();
});

it("recovers an existing task on load and requires verified fit selection before exporting", async () => {
  doubles.request.mockResolvedValueOnce({ op: "gravity_id_status", busy: true, command_id: "external-task", status: "executing" });
  render(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} />);
  await waitFor(() => expect(abortButton()).toBeEnabled());
  expect(arm()).toBeDisabled();
  expect(screen.getByText("任务 external-task")).toBeVisible();
  expect(screen.getByText(/已恢复任务/)).toBeVisible();
  expect(screen.getByText(/本次拟合关节.*待核验/)).toBeVisible();
  act(() => doubles.listener?.({ ...result, command_id: "external-task" }));
  expect(arm()).toBeEnabled();
  expect(screen.getByRole("button", { name: "导出 JSON" })).toBeDisabled();
});

it("does not recover or cancel a pending task on a different robot", async () => {
  const { view } = await startTask();
  const oldListener = doubles.listener;
  const command_id = started().command_id;
  const before = doubles.request.mock.calls.length;
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected bridge={bridge} connectionKey="other-robot" />);
  expect(screen.getByText(/请连接原机器人/)).toBeVisible();
  expect(screen.getByRole("button", { name: "核验任务" })).toBeDisabled();
  act(() => doubles.listener?.({ ...result, command_id }));
  expect(screen.queryByText("拟合成功")).toBeNull();
  expect(abortButton()).toBeDisabled();
  expect(arm()).toBeDisabled();
  expect(doubles.request.mock.calls).toHaveLength(before);
  act(() => oldListener?.({ ...result, command_id }));
  expect(screen.queryByText("拟合成功")).toBeNull();
  doubles.request.mockResolvedValueOnce({ op: "gravity_id_task_status", command_id, known: true, terminal: false,
    status: "awaiting_stop", busy: true });
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected bridge={bridge} />);
  await waitFor(() => expect(abortButton()).toBeEnabled());
  expect(doubles.request).toHaveBeenLastCalledWith({ op: "gravity_id_task_status", command_id });
  act(() => oldListener?.({ ...result, command_id }));
  expect(screen.getByText("等待固件停稳")).toBeVisible();
  emit(result);
  expect(screen.getByText("拟合成功")).toBeVisible();
});

it("keeps arming blocked until an inconsistent initial state has been rechecked", async () => {
  const user = userEvent.setup();
  doubles.request.mockResolvedValueOnce({ ...idle, command_id: "still-halting", status: "awaiting_stop" });
  render(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} />);
  expect(await screen.findByText(/任务状态字段冲突/)).toBeVisible();
  expect(arm()).toBeDisabled();
  doubles.request.mockResolvedValueOnce({ ...idle, command_id: "", status: "unknown", known: false, terminal: false });
  await user.click(screen.getByRole("button", { name: "核验任务" }));
  expect(arm()).toBeEnabled();
  expect(startButton()).toBeDisabled();
});

it("signals availability only after a verified idle or terminal state", async () => {
  const user = userEvent.setup();
  const available = vi.fn();
  doubles.request.mockRejectedValueOnce(new Error("状态查询超时"));
  const view = render(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} onAvailabilityChange={available} />);
  expect(await screen.findByText("状态查询超时")).toBeVisible();
  expect(available).not.toHaveBeenCalledWith(true);
  let reply!: (value: unknown) => void;
  doubles.request.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  await user.click(screen.getByRole("button", { name: "核验任务" }));
  expect(screen.getByRole("button", { name: "核验中…" })).toBeDisabled();
  expect(available).toHaveBeenLastCalledWith(false);
  await act(async () => reply(idle));
  expect(available).toHaveBeenLastCalledWith(true);
  await user.click(arm());
  await user.dblClick(startButton());
  expect(doubles.request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal")).toHaveLength(1);
  expect(available).toHaveBeenLastCalledWith(false);
  emit({ ...result, terminal: false });
  expect(available).toHaveBeenLastCalledWith(false);
  emit(result);
  expect(available).toHaveBeenLastCalledWith(true);
  view.unmount();
  expect(available).toHaveBeenLastCalledWith(false);
});

it("allows abort to preempt verification, preserves its ACK across stale replies and rechecks after reconnect", async () => {
  const { user, view } = await startTask();
  const command_id = started().command_id;
  const status = { op: "gravity_id_task_status", known: true, command_id, terminal: false, busy: true, status: "executing" };
  let stale!: (value: unknown) => void;
  doubles.request.mockImplementationOnce(() => new Promise(resolve => { stale = resolve; }));
  await user.click(screen.getByRole("button", { name: "核验任务" }));
  expect(abortButton()).toBeEnabled();
  await user.dblClick(abortButton());
  expect(doubles.request.mock.calls.filter(([m]) => m.op === "gravity_id_cancel")).toHaveLength(1);
  await act(async () => stale(status));
  expect(abortButton()).toBeDisabled();
  expect(screen.getByText("中止已受理，等待任务结束")).toBeVisible();
  doubles.request.mockRejectedValueOnce(new Error("查询超时"));
  await user.click(screen.getByRole("button", { name: "核验任务" }));
  expect(abortButton()).toBeDisabled();
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} connected={false} />);
  expect(screen.getByRole("button", { name: "核验任务" })).toBeDisabled();
  doubles.request.mockResolvedValueOnce({ ...status, status: "awaiting_stop" });
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} connected />);
  expect(await screen.findByText("等待固件停稳")).toBeVisible();
  expect(abortButton()).toBeDisabled();
  expect(arm()).toBeDisabled();
  emit(result);
  expect(arm()).toBeEnabled();
});

it("retries an unconfirmed abort and keeps stop evidence when a late ACK arrives", async () => {
  const { user } = await startTask();
  doubles.request.mockRejectedValueOnce(new Error("取消超时"));
  await user.click(abortButton());
  expect(screen.getByText("取消超时")).toBeVisible();
  expect(screen.getByText("任务状态未确认")).toBeVisible();
  expect(abortButton()).toBeEnabled();
  let reply!: (value: unknown) => void;
  doubles.request.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  await user.click(abortButton());
  expect(screen.getByRole("button", { name: "发送中…" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "核验任务" })).toBeDisabled();
  emit({ op: "gravity_id_status", status: "awaiting_stop" });
  await act(async () => reply({ op: "gravity_id_cancel_ack", accepted: true, command_id: started().command_id }));
  expect(screen.getByText("等待固件停稳")).toBeVisible();
  expect(abortButton()).toBeDisabled();
  expect(arm()).toBeDisabled();
});

it("does not resend a cancellation accepted on the remote side", async () => {
  doubles.request.mockResolvedValueOnce({ op: "gravity_id_status", busy: true, command_id: "task", status: "canceling" });
  render(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} bridge={bridge} />);
  expect(await screen.findByText("中止已受理，等待任务结束")).toBeVisible();
  expect(abortButton()).toBeDisabled();
  expect(screen.getByRole("button", { name: "核验任务" })).toBeEnabled();
  act(() => doubles.listener?.({ op: "gravity_id_result", terminal: true, command_id: "task",
    task_phase: "canceled", success: false, message: "任务已取消" }));
  expect(screen.getByText("已取消")).toBeVisible();
  expect(arm()).toBeEnabled();
});

it("serializes same-batch calls and never lets a late cancellation overwrite the terminal result", async () => {
  const { result: hook } = renderHook(() => useGravityAction(bridge, true, ""));
  await waitFor(() => expect(hook.current.available).toBe(true));
  act(() => hook.current.setArmed(true));
  const form = defaultGravityIdGoalForm();
  await act(async () => { await Promise.all([hook.current.start(form), hook.current.start(form)]); });
  expect(doubles.request.mock.calls.filter(([m]) => m.op === "gravity_id_send_goal")).toHaveLength(1);
  let reply!: (value: unknown) => void;
  doubles.request.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  act(() => {
    void hook.current.abort();
    void hook.current.abort();
    void hook.current.query();
  });
  expect(doubles.request.mock.calls.map(([m]) => m.op)).toEqual([
    "gravity_id_status", "gravity_id_send_goal", "gravity_id_cancel",
  ]);
  emit(result);
  await act(async () => reply({ op: "gravity_id_cancel_ack", accepted: true, command_id: started().command_id }));
  expect(hook.current.state.status).toBe("succeeded");
  expect(hook.current.available).toBe(true);
  expect(hook.current.armed).toBe(false);
});

it("distinguishes the MIT encoding envelope from per-axis output caps and blocks unsupported higher tasks", async () => {
  const { view, user } = await setup();
  const input = screen.getByLabelText("前馈上限 · N·m");
  const limits = screen.getByRole("group", { name: "各轴前馈上限（N·m）" });
  expect(input).toHaveValue(10);
  expect(input).toHaveAttribute("max", "28");
  const proximal = within(limits).getByText("J1–J3").parentElement!;
  const distal = within(limits).getByText("J4–J6").parentElement!;
  expect(within(proximal).getByText("28 N·m")).toBeVisible();
  expect(within(proximal).getByText("10 N·m")).toBeVisible();
  expect(within(distal).getByText("10 N·m")).toBeVisible();
  expect(within(distal).getByText("6.3 N·m")).toBeVisible();
  const change = (value: string) => fireEvent.change(input, { target: { value } });
  change("5.5");
  expect(within(limits).getAllByText("5.5 N·m")).toHaveLength(2);
  await user.click(arm());
  change("28");
  expect(arm()).not.toBeChecked();
  expect(arm()).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("需要新版 Bridge");
  view.rerender(<GravityActionPanel positions={zero} latestStationaryPositions={() => zero} connected bridge={bridge} wideSupported />);
  expect(within(proximal).getByText("24.3 N·m")).toBeVisible();
  expect(within(distal).getByText("6.3 N·m")).toBeVisible();
  await user.click(arm());
  change("28.01");
  expect(arm()).not.toBeChecked();
  expect(arm()).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("不得超过 28 N·m");
  change("28");
  await user.click(arm());
  await user.click(startButton());
  expect(started().max_effort_nm).toBe(28);
  expect(started().range_confirmation).toBeUndefined();
});

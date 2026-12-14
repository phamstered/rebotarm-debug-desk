import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeClient } from "./bridge";
import { RobotRuntimePanel, runtimeState } from "./RobotRuntimePanel";
import { terminalPublish } from "./terminalLogLogic";
import type { BridgeEnvelope, RobotTaskState } from "./types";

vi.mock("./terminalLogLogic", () => ({terminalPublish: vi.fn()}));
afterEach(() => {cleanup(); vi.useRealTimers(); vi.clearAllMocks();});

function receipt(command_id: string, phase: RobotTaskState["phase"] = "running", supervised = true): BridgeEnvelope {
  const terminal = ["succeeded", "canceled", "failed"].includes(phase);
  return {op:"runtime_state", runtime:{command_id, phase, supervised, terminal, busy:!terminal,
    revision: terminal ? "12" : "10", kind:"group", plan:"demo", stage:"joint", message:phase}};
}
function setup(fn: (req: BridgeEnvelope) => Promise<BridgeEnvelope>) {
  const request = vi.fn(fn);
  const bridge = {request} as unknown as BridgeClient;
  const view = render(<RobotRuntimePanel active bridge={bridge}/>);
  return {request, bridge, view};
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));

it("only observes autonomous tasks and never adopts a remote session through a read", async () => {
  const {request, view} = setup(async () => receipt("local","running",false));
  expect(request).not.toHaveBeenCalled();
  click("手动检查状态");
  await screen.findByText(/本机自主/);
  expect((screen.getByText("取消本次任务") as HTMLButtonElement).disabled).toBe(true);
  view.unmount();
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toEqual({op:"runtime_task",operation:"observe"});
});

it("requires an installed plan ID and fresh consent, renews only its own task and cancels when hidden", async () => {
  const {request, bridge, view} = setup(async msg =>
    receipt(msg.command_id!, msg.operation === "cancel" ? "canceled" : "running"));
  const plan = screen.getByLabelText("动作组配置名");
  const consent = screen.getByRole("checkbox");
  fireEvent.change(plan,{target:{value:"../../etc"}});
  fireEvent.click(consent);
  click("启动监督任务");
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(plan,{target:{value:"demo"}});
  expect((consent as HTMLInputElement).checked).toBe(false);
  fireEvent.click(consent);
  await act(async () => {click("启动监督任务");});
  const command = request.mock.calls[0][0];
  expect(command).toMatchObject({operation:"submit",plan:"demo",kind:"group",confirmation:"ARMED"});
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
    operation:"heartbeat",command_id:command.command_id}),2500));
  view.rerender(<RobotRuntimePanel bridge={bridge} active={false}/>);
  await waitFor(() => expect(request.mock.calls.at(-1)?.[0]).toEqual({
    op:"runtime_task",operation:"cancel",command_id:command.command_id}));
  await screen.findByText("已取消");
  view.rerender(<RobotRuntimePanel bridge={bridge} active/>);
  expect(request.mock.calls.filter(([m]) => m.operation === "submit")).toHaveLength(1);
});

it("never retries an ambiguous submission and only clears the matching receipt", async () => {
  const {request} = setup(async msg => {
    if (msg.operation === "observe") return receipt(msg.command_id!, "failed");
    throw new Error("unknown");
  });
  click("验证感知链路");
  await screen.findByText("待核验");
  click("验证感知链路");
  expect(request).toHaveBeenCalledOnce();
  click("手动检查状态");
  await screen.findByText("失败");
  expect(request.mock.calls[1][0].command_id).toBe(request.mock.calls[0][0].command_id);
  expect(() => runtimeState(receipt("old"), "new")).toThrow();
  const wrong = receipt("new");
  wrong.runtime!.terminal = true;
  expect(() => runtimeState(wrong,"new")).toThrow();
});

it("reports a definite rejection without retaining a nonexistent task", async () => {
  const {request} = setup(async msg => ({op:"runtime_rejected", command_id:msg.command_id, message:"未授权"}));
  click("验证感知链路");
  await waitFor(() => expect(terminalPublish).toHaveBeenCalledWith(expect.objectContaining({message:"未授权"})));
  expect(screen.queryByText("待核验")).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});

it("allows pause during an outstanding heartbeat and drops its late reply", async () => {
  vi.useFakeTimers();
  let finish!: (msg: BridgeEnvelope) => void;
  const {request} = setup(msg => msg.operation === "heartbeat"
    ? new Promise(resolve => {finish = resolve;})
    : Promise.resolve(receipt(msg.command_id!, msg.operation === "pause" ? "paused" : "running")));
  fireEvent.change(screen.getByLabelText("动作组配置名"), {target:{value:"demo"}});
  fireEvent.click(screen.getByRole("checkbox"));
  await act(async () => {click("启动监督任务");});
  await act(async () => {await vi.advanceTimersByTimeAsync(501);});
  expect(request.mock.calls[1][0].operation).toBe("heartbeat");
  await act(async () => {click("暂停");});
  expect(request.mock.calls[2][0].operation).toBe("pause");
  await act(async () => {finish(receipt(request.mock.calls[1][0].command_id!));});
  expect(screen.getByText("已暂停")).toBeTruthy();
  expect((screen.getByText("继续执行") as HTMLButtonElement).disabled).toBe(true);
});

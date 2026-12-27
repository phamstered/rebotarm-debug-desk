import { readTerminal } from "./terminalLogLogic";
import { act, renderHook, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { defaultProfile } from "./types";
import { useArmModeWorkflow, workflowSteps, type ArmProgress } from "./armModeWorkflowLogic";
import { ArmModeWorkflow } from "./ArmModeWorkflow";

const mock = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke, Channel: class { onmessage = (_event: ArmProgress) => {}; } }));

describe("arm mode workflow", () => {
  it("passes explicit supported drive options to the native transaction", async () => {
    mock.invoke.mockResolvedValue({ok:true,message:"verified",detail:"",exitCode:0});
    const hook = renderHook(() => useArmModeWorkflow(defaultProfile, true));
    await act(async () => { await hook.result.current.run("trajectory", true, {mode:"POS_VEL",speedLimit:.2}); });
    expect(mock.invoke).toHaveBeenLastCalledWith("start_arm_mode", expect.objectContaining({
      mode:"trajectory",supportConfirmed:true,trajectoryDrive:{mode:"POS_VEL",speedLimit:.2},
    }));
  });
  it("shows MoveIt for regular trajectories, friction model discovery and independent planner calls", () => {
    expect(workflowSteps("trajectory").map((s) => s.id)).toContain("planner");
    expect(workflowSteps("friction-id").map((s) => s.id)).toContain("planner");
    expect(workflowSteps("moveit").map((s) => s.id)).toEqual(["prepare", "planner", "ready"]);
    for (const mode of ["teleop", "vla", "gravity-id", "stop", "disable-stop"]) {
      expect(workflowSteps(mode).map((s) => s.id)).not.toContain("planner");
    }
  });
  it("uses actual native events and freezes failures at the current step", async () => {
    let complete!: (v: unknown) => void;
    mock.invoke.mockImplementation((_name, args) => new Promise((resolve) => { complete = resolve; args.onProgress.onmessage({stage: "cleanup", message: "正在清理", failed: false}); }));
    const hook = renderHook(() => useArmModeWorkflow(defaultProfile, true));
    let pending!: Promise<unknown>;
    act(() => { pending = hook.result.current.run("trajectory"); });
    expect(hook.result.current.workflow).toMatchObject({stage: "cleanup", running: true});
    await act(async () => { complete({ ok: false, message: "failed", detail: "owner did not exit" }); await pending; });
    expect(hook.result.current.workflow).toMatchObject({stage: "cleanup", failed: true, running: false});
    render(<ArmModeWorkflow workflow={hook.result.current.workflow} />);
    expect(screen.getByText("清理旧进程").closest("li")).toHaveAttribute("data-state", "failed");
    expect(screen.getByRole("alert")).toHaveTextContent("控制操作失败");
    expect(screen.queryByText("owner did not exit")).toBeNull();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect((await readTerminal(0)).entries.some(e=>e.source==="Controller"&&e.message.includes("owner did not exit"))).toBe(true);
    act(() => { mock.invoke.mock.calls.at(-1)![1].onProgress.onmessage({stage: "startup", message: "late", failed: false}); });
    expect(hook.result.current.workflow?.stage).toBe("cleanup");
  });

  it.each(["disable-stop", "force-exit"])("does not report %s success from progress before final native verification", async mode => {
    let finish!: (result: unknown) => void;
    mock.invoke.mockImplementation((_command, args) => new Promise(resolve => {
      finish = resolve;
      args.onProgress.onmessage({ stage: "verify", failed: false, message: "核验七轴反馈" });
      args.onProgress.onmessage({ stage: "ready", failed: false, message: "进程已退出" });
    }));
    const hook = renderHook(() => useArmModeWorkflow(defaultProfile, true));
    let pending!: Promise<unknown>;
    act(() => { pending = hook.result.current.run(mode, true); });
    expect(hook.result.current.workflow).toMatchObject({ stage: "verify", running: true });
    expect(workflowSteps(mode).map(step => step.id)).toEqual(["prepare", "safe-stop", "cleanup", "verify", "ready"]);
    await act(async () => { finish({ ok: false, detail: "七轴关闭回执缺失" }); await pending; });
    expect(hook.result.current.workflow).toMatchObject({ stage: "verify", running: false, failed: true, message: "七轴关闭回执缺失" });
  });

  it("discards old operation and connection events, including completion", async () => {
    const operations: Array<{ channel: {onmessage: (v: ArmProgress) => void}; resolve: (v: unknown) => void }> = [];
    mock.invoke.mockImplementation((_name, args) => new Promise((resolve) => { operations.push({ channel: args.onProgress, resolve }); }));
    const hook = renderHook(({ host }) => useArmModeWorkflow({ ...defaultProfile, host }, true), {initialProps: {host: "one"}});
    let pending!: Promise<unknown>;
    act(() => { pending = hook.result.current.run("trajectory"); });
    hook.rerender({host: "two"});
    await act(async () => {
      operations[0].channel.onmessage({stage: "ready", message: "old host", failed: false});
      operations[0].resolve({ok: true, message: "old"}); await pending;
    });
    expect(hook.result.current.workflow).toBeNull();
  });

  it("shows stop as a cleanup flow and never shows fictitious start or verify nodes", () => {
    render(<ArmModeWorkflow workflow={{mode: "stop", stage: "cleanup", message: "stopping", failed: false, running: true}} />);
    expect(screen.queryByText("启动控制器")).not.toBeInTheDocument();
    expect(screen.queryByText("核验反馈")).not.toBeInTheDocument();
    expect(screen.getByText("清理旧进程").closest("li")).toHaveAttribute("data-state", "current");
    expect(screen.getByText("完成").closest("li")).toHaveAttribute("data-state", "waiting");
  });

  it("does not invent arm cleanup/startup steps for an independent camera restart", async () => {
    mock.invoke.mockResolvedValue({ok: true, message: "camera ready"});
    const hook = renderHook(() => useArmModeWorkflow(defaultProfile, true));
    await act(async () => { await hook.result.current.run("realsense"); });
    expect(hook.result.current.workflow).toBeNull();
  });
});


it("keeps verified completion visible while retaining diagnostic output", async () => {
  const view = render(<ArmModeWorkflow workflow={{mode:"stop", stage:"cleanup", message:"清理中", failed:false, running:true}} />);
  expect(screen.getByRole("region", {name:"控制器启动流程"})).toBeVisible();
  view.rerender(<ArmModeWorkflow workflow={{mode:"stop", stage:"ready", message:"已核验退出完成", failed:false, running:false}} />);
  expect(screen.getByRole("progressbar")).toHaveValue(4);
  expect((await readTerminal(0)).entries.some(e=>e.message==="已核验退出完成")).toBe(true);
});


it.each(["MIT", "POS_VEL"] as const)("shows %s profile and only advances on real stages", async mode => {
  let finish!: (v: unknown) => void;
  mock.invoke.mockImplementation((_name, args) => new Promise(resolve => {
    finish = resolve;
    args.onProgress.onmessage({stage:"startup",message:"start",failed:false});
  }));
  const hook = renderHook(() => useArmModeWorkflow(defaultProfile, true));
  let pending!: Promise<unknown>;
  act(() => { pending = hook.result.current.run("trajectory", true, {mode,speedLimit:.2}); });
  const view = render(<ArmModeWorkflow workflow={hook.result.current.workflow}/>);
  expect(screen.getByText(`Trajectory · ${mode}`)).toBeVisible();
  expect(screen.getByRole("progressbar")).toHaveValue(3);
  act(() => { mock.invoke.mock.calls.at(-1)![1].onProgress.onmessage({stage:"planner",message:"planner",failed:false}); });
  view.rerender(<ArmModeWorkflow workflow={hook.result.current.workflow}/>);
  expect(screen.getByRole("progressbar")).toHaveValue(4);
  act(() => { mock.invoke.mock.calls.at(-1)![1].onProgress.onmessage({stage:"verify",message:"verify",failed:false}); });
  view.rerender(<ArmModeWorkflow workflow={hook.result.current.workflow}/>);
  expect(screen.getByRole("progressbar")).toHaveValue(5);
  await act(async () => { finish({ok:true,message:"ready"}); await pending; });
  view.rerender(<ArmModeWorkflow workflow={hook.result.current.workflow}/>);
  expect(screen.getByRole("progressbar")).toHaveValue(7);
});


it("shows force exit as shutdown, cleanup and verification without startup", async () => {
  const view=render(<ArmModeWorkflow workflow={{mode:"force-exit",stage:"safe-stop",message:"等待关闭",failed:false,running:true}}/>);
  expect(screen.queryByText("启动控制器")).toBeNull();
  expect(screen.queryByText("启动 MoveIt")).toBeNull();
  expect(screen.getByText("安全停止").closest("li")).toHaveAttribute("data-state","current");
  view.rerender(<ArmModeWorkflow workflow={{mode:"force-exit",stage:"verify",message:"核验失败",failed:true,running:false}}/>);
  expect(screen.getByText("核验反馈").closest("li")).toHaveAttribute("data-state","failed");
  expect(screen.getByText("完成").closest("li")).toHaveAttribute("data-state","waiting");
  expect((await readTerminal(0)).entries.some(e=>e.message==="核验失败" && e.level==="error")).toBe(true);
});

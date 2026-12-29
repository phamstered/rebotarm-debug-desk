import { openTerminal } from "./terminalLogLogic";
vi.mock("./terminalLogLogic", async importOriginal => ({ ...await importOriginal<typeof import("./terminalLogLogic")>(), openTerminal: vi.fn() }));
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { defaultProfile, type TrajectoryDriveStatus } from "./types";
import { StatusPage } from "./StatusPage";

const drive: TrajectoryDriveStatus = { discovered:true, fresh:true, managed:true, ready:true, active:true,
  drive_mode:"MIT", motor_speed_limit:.2, motion_inhibited:false, hold_for_switch:false, message:"" };
const baseProps = {
  stage: "connected",
  sshOk: true,
  bridgeUp: true,
  localPort: 18765,
  profile: { ...defaultProfile, name: "desk" },
  hello: { bridgeVersion: "0.1.0", rosDistro: "humble" },
  agentStatus: {
    loadState: "loaded",
    activeState: "active",
    subState: "running",
    result: "success",
    mainPid: 9,
    unitFileState: "enabled",
    description: "agent",
  },
  agentError: "",
  agentChecked: true,
  hardwareStatus: { mode: 0, mode_name: "HOLD", fault_code: 0, last_command_sequence: 42 },
  jointState: { name: ["j1"], position: [0.1] },
  jointStateSample: { data: {}, count: 3, firstAt: 0, lastAt: 500, hz: 4 },
  rosControl: {
    manager: "/controller_manager",
    fresh: true, available: true,
    controllers: [{ name: "forward_position_controller", typeName: "t", state: "active" }],
    message: "",
  },
  lastKnownDomainId: 0,
  usbChecked: true,
  usbProbe: {
    mcuPresent: true,
    mcuVidPid: "0483:5740",
    serialPath: "/dev/ttyACM0",
    realsensePresent: false,
    realsenseLines: [],
    rawLsusb: "0483:5740",
  },
  armMode: {
    mode: "idle" as const,
    teleopRunning: false,
    trajectoryRunning: false,
    realsenseRunning: false,
    teleopPid: 0,
    trajectoryPid: 0,
    realsensePid: 0,
    teleopOwnsRos2Control: false,
    trajectoryOwnsRos2Control: false,
    message: "",
  },
};

describe("StatusPage", () => {
  it.each([["重力辨识 · MIT","gravity-id"],["重力辨识 · POS_VEL","gravity-pos-vel-id"],["摩擦辨识 · MIT","friction-id"]])("selecting %s cannot dispatch until support is confirmed", async (label, mode) => {
    const user = userEvent.setup();
    const action = vi.fn();
    const props = {...baseProps, controlView:true, onQuickAction:action,
      hello:{...baseProps.hello,gravityTableSupported:true,managedGravitySupported:true,gravityProfilesSupported:true}};
    const view = render(<StatusPage {...props}/>);
    await user.click(screen.getByRole("button", {name:label}));
    expect(screen.queryByRole("combobox", { name: "Trajectory 驱动模式" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:`启动${label}…`}));
    const confirm = screen.getByRole("button",{name:"确认切换驱动"});
    expect(confirm).toBeDisabled();
    expect(action).not.toHaveBeenCalled();
    await user.click(screen.getByRole("checkbox",{name:/已支撑机械臂和夹爪/}));
    await user.click(confirm);
    expect(action).toHaveBeenCalledExactlyOnceWith(mode,{mode:mode === "gravity-pos-vel-id" ? "POS_VEL" : "MIT",speedLimit:.2});
    if (mode === "gravity-pos-vel-id") {
      view.rerender(<StatusPage {...props} hello={{...props.hello,gravityProfilesSupported:false}}/>);
      expect(screen.getByRole("button",{name:`启动${label}…`})).toBeDisabled();
    }
    view.rerender(<StatusPage {...props} hello={baseProps.hello}/>);
    expect(screen.getByRole("button",{name:`启动${label}…`})).toBeDisabled();
    expect(screen.getByText(/需要配套的 Bridge/)).toBeVisible();
  });

  it("reports the dedicated mode from live controller ownership and opens the task without dispatch", async () => {
    const user = userEvent.setup();
    const action = vi.fn(), open = vi.fn();
    const props = {...baseProps, controlView:true, onQuickAction:action, onIdentify:open,
      hello:{...baseProps.hello,gravityTableSupported:true,managedGravitySupported:true},
      armMode:{...baseProps.armMode,trajectoryRunning:true,trajectoryOwnsRos2Control:true},
      trajectoryDrive:{...drive,identification:"gravity" as const,joint_mask:127},
      rosControl:{...baseProps.rosControl, controllers:[
        {name:"joint_state_broadcaster",typeName:"joint_state_broadcaster/JointStateBroadcaster"},
        {name:"gravity_id_arm_controller",typeName:"joint_trajectory_controller/JointTrajectoryController"},
        {name:"gravity_id_gripper_controller",typeName:"joint_trajectory_controller/JointTrajectoryController"},
        {name:"gravity_identification_controller",typeName:"microros_stm32h723_bridge/GravityIdentificationController"}
      ].map(c=>({...c,state:"active"}))}};
    const view = render(<StatusPage {...props}/>);
    expect(screen.getByTestId("current-control-mode")).toHaveTextContent("重力辨识 · MIT");
    view.rerender(<StatusPage {...props} controlView={false}/>);
    expect(screen.getByText("专用 JTC + MIT + 重力辨识")).toBeInTheDocument();
    expect(screen.getByText("gravity_identification_controller")).toBeInTheDocument();
    view.rerender(<StatusPage {...props}/>);
    await user.click(screen.getByRole("button",{name:"打开自动重力任务"}));
    expect(open).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    for (const name of ["Teleop", "VLA", "拖动示教"]) {
      await user.click(screen.getByRole("button", {name}));
      expect(screen.getByRole("button", {name:"请先支撑并退出辨识模式"})).toBeDisabled();
    }
    await user.click(screen.getByRole("button", {name:"重力辨识 · MIT"}));
    view.rerender(<StatusPage {...props} trajectoryDrive={{...props.trajectoryDrive,fresh:false}}/>);
    expect(screen.queryByRole("button",{name:"打开自动重力任务"})).not.toBeInTheDocument();
    expect(screen.getByTestId("current-control-mode")).toHaveTextContent("核验");
  });

  it("keeps Status as an overview and routes management to the dedicated page", async () => {
    const user=userEvent.setup(), manage=vi.fn(),cardAction=vi.fn();
    render(<StatusPage {...baseProps} onManageControllers={manage} onCardAction={cardAction}/>);
    expect(screen.getByRole("heading",{name:"Status"})).toBeVisible();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    await user.click(screen.getByRole("tab",{name:/硬件健康/}));
    expect(screen.getByLabelText("Hardware")).toBeVisible();
    await user.click(screen.getByRole("button",{name:"刷新检测"}));expect(cardAction.mock.calls[0][0].id).toBe("usb-refresh");
    await user.click(screen.getByRole("tab",{name:/控制模式/}));
    expect(screen.getByLabelText("ros2_control")).toBeVisible();
    expect(screen.queryByRole("button",{name:"启动所选模式"})).not.toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"打开控制模式"}));
    expect(manage).toHaveBeenCalledOnce();
  });
  it("keeps preset selection explicit and output release support-confirmed", async () => {
    const user=userEvent.setup(),onQuickAction=vi.fn();
    render(<StatusPage {...baseProps} controlView onQuickAction={onQuickAction}/>);
    expect(screen.getByRole("button", { name: "Teleop" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Trajectory" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "VLA" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "回零并退出控制" })).toBeEnabled();
    await user.click(screen.getByText("直接关闭输出…"));
    expect(screen.getByRole("button", { name: "直接解除电机输出" })).toBeEnabled();


    await user.click(screen.getByRole("button", { name: "Teleop" }));
    expect(onQuickAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "启动所选模式" }));
    expect(onQuickAction).toHaveBeenCalledWith("teleop");
    await user.click(screen.getByRole("button", { name: "VLA" }));
    await user.click(screen.getByRole("button", { name: "启动所选模式" }));
    expect(onQuickAction).toHaveBeenCalledWith("vla");
    await user.click(screen.getByRole("button", { name: "直接解除电机输出" }));
    expect(screen.getByRole("dialog", { name: "解除电机输出确认" })).toBeVisible();
    expect(screen.getByRole("button", { name: "确认 DISABLE 并停止" })).toBeDisabled();
    expect(onQuickAction).not.toHaveBeenCalledWith("disable-stop");
    await user.click(screen.getByRole("checkbox", { name: "机械臂已支撑，可以解除输出" }));
    await user.click(screen.getByRole("button", { name: "确认 DISABLE 并停止" }));
    expect(onQuickAction).toHaveBeenCalledWith("disable-stop");
    expect(screen.queryByRole("dialog", { name: "解除电机输出确认" })).not.toBeInTheDocument();
  });

  it("shows only the active mode detail and marks the strip segment pressed", async () => {
    render(
      <StatusPage controlView
        {...baseProps}
        hardwareStatus={{ mode: 1, mode_name: "TRACK", fault_code: 0, last_command_sequence: 9 }}
        armMode={{
          ...baseProps.armMode,
          mode: "teleop",
          teleopRunning: true,
          teleopPid: 99,
        }}
        rosControl={{
          manager: "/controller_manager",
          fresh: true, available: true,
          controllers: [
            { name: "arm_teleop_controller", typeName: "t", state: "active" },
            { name: "gravity_compensation_controller", typeName: "t", state: "active" },
          ],
          message: "",
        }}
      />,
    );
    expect(screen.queryByTestId("status-sticky-alert")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Teleop")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Trajectory / MoveIt")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("VLA")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Teleop" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("arm_teleop_controller")).not.toBeInTheDocument();
    expect(screen.queryByText(/Gravity/)).not.toBeInTheDocument();
    // Mode cards no longer expose primary restart; Agent/RealSense may still offer 重新拉起.
    expect(screen.queryByLabelText("Teleop 操作")).not.toBeInTheDocument();
  });


it("prefers list_controllers over teleopRunning for strip selection after switch_controllers", async () => {
    render(
      <StatusPage controlView
        {...baseProps}
        armMode={{
          ...baseProps.armMode,
          mode: "teleop",
          teleopRunning: true,
          teleopPid: 99,
        }}
        rosControl={{
          manager: "/controller_manager",
          fresh: true, available: true,
          controllers: [
            { name: "arm_teleop_controller", typeName: "t", state: "inactive" },
            { name: "arm_trajectory_controller", typeName: "t", state: "active" },
            { name: "gravity_compensation_controller", typeName: "t", state: "active" },
          ],
          message: "",
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Trajectory" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Teleop" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByLabelText("Trajectory / MoveIt")).not.toBeInTheDocument();
    expect(screen.queryByText("arm_trajectory_controller")).not.toBeInTheDocument();
  });


it("surfaces disabledReasons as on-page hints for gated quick actions", async () => {
    render(
      <StatusPage controlView
        stage="connected"
        sshOk={false}
        bridgeUp={false}
        localPort={null}
        profile={{ ...defaultProfile, name: "desk" }}
        hello={null}
        agentStatus={null}
        agentError=""
        agentChecked={false}
        hardwareStatus={null}
        jointState={null}
        jointStateSample={undefined}
        rosControl={null}
        lastKnownDomainId={null}
      />,
    );
    expect(screen.getByRole("button", { name: "Teleop" })).toBeDisabled();
    expect(screen.getByRole("button", {name:"Teleop"})).toHaveAttribute("title", "SSH 未就绪");
  });
});


describe("Status tab navigation", () => {

it("updates an unselected hardware tab to red and follows a fault highlight request", async () => {
    const { rerender } = render(<StatusPage {...baseProps} />);
    expect(screen.getByRole("tab", { name: /连接/ })).toHaveAttribute("aria-selected", "true");
    rerender(<StatusPage {...baseProps} hardwareStatus={{ fault_code: 11, mode: 0 }} />);
    expect(screen.getByRole("tab", { name: /硬件健康/ })).toHaveClass("tone-fail");
    expect(screen.getByRole("tab", { name: /连接/ })).toHaveAttribute("aria-selected", "true");
    rerender(<StatusPage {...baseProps} highlightCardId="hardware" />);
    expect(screen.getByRole("tab", { name: /硬件健康/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("article", { name: "Hardware" })).toHaveAttribute("data-highlighted", "true");
  });
  it("supports arrow keys, Home/End and shows one panel at a time", async () => {
    const user = userEvent.setup();
    render(<StatusPage {...baseProps} />);
    screen.getByRole("tab", { name: /连接/ }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /硬件健康/ })).toHaveFocus();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: /控制模式/ })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: /连接/ })).toHaveFocus();
  });
});


it("separates current mode from target selection and waits for explicit switch", async () => {
  const user = userEvent.setup(); const action = vi.fn();
  render(<StatusPage controlView trajectoryDrive={drive} {...baseProps} armMode={{...baseProps.armMode,trajectoryRunning:true,trajectoryOwnsRos2Control:true}} onQuickAction={action} rosControl={{ ...baseProps.rosControl,
    controllers: [{name: "arm_trajectory_controller", typeName: "t", state: "active"}, {name:"gravity_compensation_controller",typeName:"t",state:"active"}] }} />);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("Trajectory");
  expect(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"})).toBeEnabled();
  await user.click(screen.getByRole("button", {name: "Teleop"}));
  expect(action).not.toHaveBeenCalled();
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("Trajectory");
  await user.click(screen.getByRole("button", {name: "切换模式（先回零）"}));
  expect(action).toHaveBeenCalledTimes(1); expect(action).toHaveBeenCalledWith("teleop");
  expect(screen.getByText(/不是暂停或保持/)).not.toBeVisible();
  await user.click(screen.getByText("操作说明"));
  expect(screen.getByText(/不是暂停或保持/)).toBeVisible();
  expect(action).toHaveBeenCalledTimes(1);
});

it("shows one busy notice and disables conflicting mode and stop operations", async () => {
  const user = userEvent.setup();
  render(<StatusPage controlView {...baseProps} actionBusy="trajectory-restart" />);
  expect(screen.getByRole("button", {name: "Trajectory"})).toHaveTextContent("Trajectory");
  expect(screen.getByRole("button", {name: "切换中…"})).toBeDisabled();
  expect(screen.getByRole("button", {name: "回零并退出控制"})).toBeDisabled();
  expect(screen.queryByRole("status", {name:"控制提示"})).not.toBeInTheDocument();
});

it("offers explicit same-mode session rebuild after firmware DISABLE without automatic restart", async () => {
  const user = userEvent.setup(); const action = vi.fn();
  const controllers = { ...baseProps.rosControl,
    controllers: [{ name: "arm_trajectory_controller", typeName: "t", state: "active" }, {name:"gravity_compensation_controller",typeName:"t",state:"active"}] };
  const props = { ...baseProps, armMode:{...baseProps.armMode,trajectoryRunning:true,trajectoryOwnsRos2Control:true}, trajectoryDrive:drive, onQuickAction: action, rosControl: controllers };
  const { rerender } = render(<StatusPage controlView {...props} />);
  expect(screen.getByRole("button", { name: "启动 / 重建 Trajectory…" })).toBeEnabled();
  rerender(<StatusPage controlView {...props} trajectoryDrive={{...drive,ready:false,active:false}} hardwareStatus={{ mode: 3, mode_name: "DISABLE", fault_code: 0, last_command_sequence: 0 }} />);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("Trajectory（DISABLE · 关闭待核验）");
  expect(screen.getByTestId("current-control-mode")).not.toHaveTextContent("输出已关闭");
  expect(screen.queryByText("旧控制会话需要重建")).not.toBeInTheDocument();
  expect(action).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "启动 / 重建 Trajectory…" }));
  expect(action).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox", {name:/已支撑机械臂和夹爪/}));
  await user.click(screen.getByRole("button", {name:"确认切换驱动"}));
  expect(action).toHaveBeenCalledExactlyOnceWith("trajectory", {mode:"MIT",speedLimit:.2});
  rerender(<StatusPage controlView {...props} actionBusy="trajectory-restart" trajectoryDrive={{...drive,ready:false,active:false}} hardwareStatus={{ mode: 3, fault_code: 0 }} />);
  expect(screen.getByRole("button", { name: "启动 / 重建 Trajectory…" })).toBeDisabled();
  rerender(<StatusPage controlView {...props} trajectoryDrive={{...drive,ready:false,active:false}} hardwareStatus={{ mode: 3, fault_code: 11 }} />);
  expect(screen.getByRole("button", { name: "启动 / 重建 Trajectory…" })).toBeDisabled();
});

it("shows RETURN as an unfinished stop and blocks starting either selected mode", async () => {
  const user = userEvent.setup(); const action = vi.fn();
  render(<StatusPage controlView {...baseProps} armMode={{...baseProps.armMode,trajectoryRunning:true,trajectoryOwnsRos2Control:true}} hardwareStatus={{mode: 2, fault_code: 0}} onQuickAction={action}
    rosControl={{...baseProps.rosControl, controllers: [{name: "arm_trajectory_controller", typeName: "t", state: "active"}, {name:"gravity_compensation_controller",typeName:"t",state:"active"}]}} />);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("Trajectory（回零中）");
  expect(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"})).toBeDisabled();
  await user.click(screen.getByRole("button", {name: "Teleop"}));
  expect(screen.getByRole("button", {name: "等待回零完成"})).toBeDisabled();
  expect(action).not.toHaveBeenCalled();
});

it("moves workflow output to Terminal and shows only current progress at the top", async () => {
 const {rerender}=render(<StatusPage controlView {...baseProps} workflow={{mode:"trajectory",stage:"startup",message:"remote process details",failed:false,running:true}}/>);
 expect(screen.queryByRole("status",{name:"控制提示"})).not.toBeInTheDocument();
 expect(screen.queryByText("remote process details")).not.toBeInTheDocument();
 expect(screen.getByLabelText("控制器启动流程")).toBeVisible();
 expect(screen.getByRole("progressbar")).toHaveValue(3);
 expect(screen.queryByRole("button",{name:"查看日志"})).not.toBeInTheDocument();
 const {readTerminal}=await import("./terminalLogLogic");
 expect((await readTerminal(0)).entries.some(row=>row.message==="remote process details")).toBe(true);
 rerender(<StatusPage controlView {...baseProps} workflow={{mode:"trajectory",stage:"startup",message:"remote failure details",failed:true,running:false}}/>);
 expect(screen.queryByRole("status",{name:"控制提示"})).not.toBeInTheDocument();
 expect(screen.queryByText("remote failure details")).not.toBeInTheDocument();
 expect((await readTerminal(0)).entries.some(row=>row.message==="remote failure details")).toBe(true);
});

it.each(["disable-stop", "force-exit"])("requires verified %s completion and discards it after a firmware reset", mode => {
  const props = { ...baseProps, controlView: true,
    hardwareStatus: { mode: 3, fault_code: 0, last_command_sequence: 13 },
    armMode: { ...baseProps.armMode, trajectoryRunning: true, trajectoryOwnsRos2Control: true },
    rosControl: { ...baseProps.rosControl, controllers: [{ name: "arm_trajectory_controller", state: "active", typeName: "t" }] },
  };
  const workflow = { mode, stage: "ready" as const, message: "已核验七轴关闭", running: false, failed: false };
  const view = render(<StatusPage {...props} workflow={{ ...workflow, stage: "verify", running: true }} />);
  const current = screen.getByTestId("current-control-mode");
  expect(current).toHaveTextContent("关闭待核验");
  view.rerender(<StatusPage {...props} workflow={{ ...workflow, failed: true }} />);
  expect(current).toHaveTextContent("关闭待核验");
  view.rerender(<StatusPage {...props} workflow={workflow} />);
  expect(current).toHaveTextContent("未启用控制");
  view.rerender(<StatusPage {...props} workflow={workflow} hardwareStatus={{ ...props.hardwareStatus, last_command_sequence: 0 }} />);
  expect(current).toHaveTextContent("关闭待核验");
});

it("keeps the last target/log after verified stop and treats manager shutdown as expected", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<StatusPage controlView {...baseProps} rosControl={{...baseProps.rosControl,
    controllers: [{name: "arm_trajectory_controller", typeName: "t", state: "active"}]}} />);
  rerender(<StatusPage controlView {...baseProps} hardwareStatus={{mode: 3, fault_code: 0}} rosControl={{...baseProps.rosControl, available: false, controllers: []}}
    armMode={{...baseProps.armMode, teleopRunning: true}} workflow={{mode: "stop", stage: "ready", message: "stopped", failed: false, running: false}} />);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("未启用控制");
  expect(screen.getByRole("button", {name: "Trajectory"})).toHaveAttribute("aria-pressed", "true");
  const {readTerminal}=await import("./terminalLogLogic");
  expect((await readTerminal(0)).entries.some(row=>row.message==="stopped")).toBe(true);
  expect(screen.queryByText("控制环境已退出（预期）")).not.toBeInTheDocument();
});

it("renders clock diagnostics as a standard health card and updates the hidden tab summary", async () => {
  const user = userEvent.setup();
  const clockSync = { supported: true, state: "synchronized" as const, source_topic: "/stm32/joint_states", message: "时间恢复", generation: 2, source_offset_ms: -3, feedback_age_ms: 5 };
  const { rerender } = render(<StatusPage {...baseProps} clockSync={clockSync} />);
  rerender(<StatusPage {...baseProps} clockSync={{ ...clockSync, state: "unsynchronized", message: "等待重新同步" }} />);
  expect(screen.getByRole("tab", { name: /硬件健康/ })).toHaveClass("tone-fail");
  await user.click(screen.getByRole("tab", { name: /硬件健康/ }));
  const card = screen.getByRole("article", { name: "时钟同步" });
  expect(card).toHaveClass("status-card", "tone-fail");
  expect(card).toHaveTextContent("落后 3.0 ms");
  expect(card).toHaveTextContent("反馈接收帧龄5 ms");
  expect(card).toHaveTextContent("等待重新同步");
  expect(screen.getByLabelText("RealSense D435i · 眼在手外")).toBeVisible();
});

it.each(["ros-ready", "ros2-control"])("opens control health card %s on highlight without an active mode", (id) => {
  render(<StatusPage {...baseProps} highlightCardId={id} />);
  expect(screen.getByRole("tab", { name: /控制模式/ })).toHaveAttribute("aria-selected", "true");
  expect(document.getElementById(`status-card-${id}`)).toHaveAttribute("data-highlighted", "true");
});


describe("drag teaching UI", () => {
  it("requires support confirmation before enabling compliance", async () => {
    const user = userEvent.setup(); const action = vi.fn();
    render(<StatusPage controlView {...baseProps} onQuickAction={action} />);
    await user.click(screen.getByRole("button", { name: "拖动示教" }));
    await user.click(screen.getByRole("button", { name: "启动所选模式" }));
    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "确认进入拖动示教" })).toBeDisabled();
    await user.click(screen.getByLabelText("已支撑机械臂与物体，运动区域安全，允许切换为柔顺模式"));
    await user.click(screen.getByRole("button", { name: "确认进入拖动示教" }));
    expect(action).toHaveBeenCalledWith("teaching");
  });

it("provides manual pose capture without electric gripper controls and requires supported exit", async () => {
    const user = userEvent.setup(); const action = vi.fn();
    const savePose = vi.fn();
    render(<StatusPage controlView {...baseProps} hardwareStatus={{ mode: 1, fault_code: 0 }}
      armMode={{ ...baseProps.armMode, mode: "teaching", teachingRunning: true }}
      rosControl={{ ...baseProps.rosControl, controllers: ["gravity_compensation_controller"].map(name => ({ name, state: "active", typeName: "t" })) }}
      onSaveTeachingPose={savePose} onQuickAction={action} />);
    expect(screen.getByTestId("current-control-mode")).toHaveTextContent("拖动示教");
    for (const name of ["张开", "夹取到目标", "停止夹爪"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(screen.queryByLabelText("闭合目标（mm）")).not.toBeInTheDocument();
    expect(screen.getByText(/夹爪不主动保持位置/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "保存当前姿态" }));
    expect(savePose).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "支撑并退出示教" }));
    expect(action).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText("机械臂已支撑，可以解除输出"));
    await user.click(screen.getByRole("button", { name: "确认 DISABLE 并停止" }));
    expect(action).toHaveBeenCalledWith("disable-stop");
  });
});

it("does not infer a ready preset from a manually active Controller",()=>{
 render(<StatusPage controlView {...baseProps} rosControl={{...baseProps.rosControl,controllers:[{name:"arm_trajectory_controller",typeName:"t",state:"active"}]}}/>);
 expect(screen.getByTestId("current-control-mode")).toHaveTextContent("自定义组合");
 expect(screen.queryByRole("button",{name:"当前模式已启用"})).not.toBeInTheDocument();
});


it("keeps POS_VEL identity and interrupted-session notices stable across freshness changes", () => {
  const actual = { ...drive, drive_mode: "POS_VEL" as const, ready: false, motion_inhibited: true };
  const props = { ...baseProps, controlView: true,
    armMode: { ...baseProps.armMode, trajectoryRunning: true, trajectoryOwnsRos2Control: true },
    hardwareStatus: { mode: 3, fault_code: 0 },
    rosControl: { ...baseProps.rosControl, controllers: [{ name: "arm_trajectory_controller", typeName: "t", state: "active" }] } };
  const { rerender } = render(<StatusPage {...props} trajectoryDrive={actual} />);
  const controls = screen.getByLabelText("控制模式启停");
  const originalHeight = controls.childElementCount;
  for (let i = 0; i < 20; i++) {
    rerender(<StatusPage {...props} trajectoryDrive={{ ...actual, fresh: i % 2 === 0 }} />);
    expect(controls.childElementCount).toBe(originalHeight);
    expect(screen.queryByLabelText("Trajectory / MoveIt")).not.toBeInTheDocument();
    expect(screen.queryByText("JTC + MIT + gravity + MoveIt")).not.toBeInTheDocument();
  }
});

it("keeps a feedback warning through repeated short recoveries without moving its DOM slot", () => {
  vi.useFakeTimers();
  try {
    const props = { ...baseProps, controlView: true,
      armMode: { ...baseProps.armMode, trajectoryRunning: true, trajectoryOwnsRos2Control: true },
      rosControl: { ...baseProps.rosControl, controllers: [{ name: "arm_trajectory_controller", typeName: "t", state: "active" }] } };
    const actual = { ...drive, drive_mode: "POS_VEL" as const, fresh: false, ready: false };
    const { rerender, unmount } = render(<StatusPage {...props} trajectoryDrive={actual} />);
    expect(screen.queryByRole("status", { name: "控制提示" })).not.toBeInTheDocument();
    for (let i = 0; i < 10; i++) {
      rerender(<StatusPage {...props} trajectoryDrive={{ ...actual, fresh: true, ready: true }} />);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.queryByText("驱动反馈待核验")).not.toBeInTheDocument();
      rerender(<StatusPage {...props} trajectoryDrive={actual} />);
    }
    unmount();
  } finally { vi.useRealTimers(); }
});

it("manual check is single-flight and reports process observations only in Terminal", async()=>{
 const user=userEvent.setup(); let done!:(value:typeof baseProps.armMode)=>void;
 const check=vi.fn(()=>new Promise<typeof baseProps.armMode>(resolve=>done=resolve));
 render(<StatusPage controlView {...baseProps} onCheckProcesses={check}/>);
 expect(check).not.toHaveBeenCalled();
 expect(screen.queryByLabelText("ros2_control")).not.toBeInTheDocument();
 await user.click(screen.getByRole("button",{name:"手动检查状态"}));
 await user.click(screen.getByRole("button",{name:"检查中…"}));
 expect(check).toHaveBeenCalledOnce();
 await act(async()=>done(baseProps.armMode));
 const {readTerminal}=await import("./terminalLogLogic");
 expect((await readTerminal(0)).entries.some(e=>e.message.includes("手动进程检查")&&e.message.includes("Trajectory=false"))).toBe(true);
 expect(screen.getByRole("button",{name:"手动检查状态"})).toBeEnabled();
 expect(openTerminal).toHaveBeenCalledWith("Controller");
});


it("requires fresh support confirmation for force exit and keeps ordinary stop separate", async () => {
  const user=userEvent.setup(), onQuickAction=vi.fn();
  const view=render(<StatusPage {...baseProps} controlView onQuickAction={onQuickAction}/>);
  await user.click(screen.getByRole("button", {name:"强制退出并恢复初始状态"}));
  expect(screen.getByRole("dialog")).toHaveTextContent("缺少有效回执时会发送 DISABLE");
  expect(screen.getByRole("dialog")).toHaveTextContent("七轴");
  expect(screen.getByRole("button", {name:"确认强制退出"})).toBeDisabled();
  expect(onQuickAction).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText("机械臂已支撑，可以解除输出"));
  await user.click(screen.getByRole("button", {name:"确认强制退出"}));
  expect(onQuickAction).toHaveBeenCalledExactlyOnceWith("force-exit");
  await user.click(screen.getByText("直接关闭输出…"));
  await user.click(screen.getByRole("button", {name:"直接解除电机输出"}));
  expect(screen.getByRole("dialog")).toHaveTextContent("缺少有效回执时会发送 DISABLE");
  expect(screen.getByRole("button", {name:"确认 DISABLE 并停止"})).toBeDisabled();
  await user.click(screen.getByLabelText("机械臂已支撑，可以解除输出"));
  await user.click(screen.getByRole("button", {name:"确认 DISABLE 并停止"}));
  expect(onQuickAction).toHaveBeenLastCalledWith("disable-stop");
  view.rerender(<StatusPage {...baseProps} controlView actionBusy="arm-stop" onQuickAction={onQuickAction}/>);
  expect(screen.getByRole("button", {name:"强制退出并恢复初始状态"})).toBeDisabled();
  view.rerender(<StatusPage {...baseProps} stage="disconnected" controlView onQuickAction={onQuickAction}/>);
  expect(screen.getByRole("button", {name:"强制退出并恢复初始状态"})).toBeDisabled();
});

it("keeps an operator-selected Teleop target while teaching feedback expires and returns", async () => {
  const user = userEvent.setup();
  const check = vi.fn().mockResolvedValue({...baseProps.armMode, teachingRunning:true});
  const props = {...baseProps, controlView:true, onCheckProcesses:check,
    armMode:{...baseProps.armMode,teachingRunning:true},
    rosControl:{...baseProps.rosControl,controllers:[{name:"gravity_compensation_controller",state:"active",typeName:"test"}]}};
  const view = render(<StatusPage {...props}/>);
  expect(screen.getByRole("button",{name:"拖动示教"})).toHaveAttribute("aria-pressed","true");
  await user.click(screen.getByRole("button",{name:"Teleop"}));
  await user.click(screen.getByRole("button",{name:"手动检查状态"}));
  view.rerender(<StatusPage {...props} armMode={null}/>);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("待确认");
  view.rerender(<StatusPage {...props}/>);
  expect(screen.getByTestId("current-control-mode")).toHaveTextContent("拖动示教");
  expect(screen.getByRole("button",{name:"Teleop"})).toHaveAttribute("aria-pressed","true");
  view.rerender(<StatusPage {...props} profile={{...props.profile,host:"other-robot"}}/>);
  expect(screen.getByRole("button",{name:"拖动示教"})).toHaveAttribute("aria-pressed","true");
});

it.each(["MIT", "POS_VEL"] as const)("labels %s only for matching fresh drive and gravity state", mode => {
  const props = {...baseProps,controlView:true,armMode:{...baseProps.armMode,trajectoryRunning:true,trajectoryOwnsRos2Control:true}};
  const status = (gravity:boolean) => ({...baseProps.rosControl,controllers:[
    {name:"arm_trajectory_controller",state:"active",typeName:"t"},
    {name:"gravity_compensation_controller",state:gravity?"active":"inactive",typeName:"g"}]});
  const actual = {...drive,drive_mode:mode};
  const view = render(<StatusPage {...props} trajectoryDrive={actual} rosControl={status(mode==="MIT")}/>);
  const current = screen.getByTestId("current-control-mode");
  expect(current).toHaveTextContent(`Trajectory · ${mode}`);
  view.rerender(<StatusPage {...props} trajectoryDrive={actual} rosControl={status(mode!=="MIT")}/>);
  expect(current).toHaveTextContent("驱动与重力补偿配置不一致");
  view.rerender(<StatusPage {...props} trajectoryDrive={{...actual,fresh:false}} rosControl={status(true)}/>);
  expect(current).toHaveTextContent("驱动待核验");
});

it("reports the management restriction on explicit inspection across telemetry refreshes", async () => {
  const {ControllerManagerPanel} = await import("./ControllerManagerPanel");
  const {readTerminal} = await import("./terminalLogLogic");
  const user = userEvent.setup();
  const reason = "拖动示教运行中，请在模式预设中支撑并退出示教后再管理 Controller";
  const cursor = (await readTerminal(0)).latest;
  const props = {profile:baseProps.profile, connected:true,active:true,presets:<span>预设</span>};
  const view = render(<ControllerManagerPanel {...props} disabledReason={reason}/>);
  for (let i = 0; i < 3; i++) {
    view.rerender(<ControllerManagerPanel {...props} disabledReason=""/>);
    view.rerender(<ControllerManagerPanel {...props} disabledReason={reason}/>);
  }
  const warnings = async () => (await readTerminal(cursor)).entries.filter(e=>e.message===reason);
  expect(await warnings()).toHaveLength(0);
  await user.click(screen.getByRole("tab",{name:"Controller 管理"}));
  expect(await warnings()).toHaveLength(1);
  expect(screen.getByRole("button",{name:"启动并加载全部"})).toBeDisabled();
});

it("keeps teaching ownership blocking starts when Controller feedback expires", async () => {
  const user = userEvent.setup();
  const props = {...baseProps,controlView:true,onQuickAction:vi.fn(),armMode:{...baseProps.armMode,teachingRunning:true}};
  const view = render(<StatusPage {...props}/>);
  for (const target of ["Trajectory","Teleop","拖动示教","VLA"]) {
    await user.click(screen.getByRole("button",{name:target}));
    view.rerender(<StatusPage {...props} rosControl={{...props.rosControl,fresh:false}}/>);
    const name = target === "Trajectory" ? "启动 / 重建 Trajectory…" : "请先支撑并退出示教";
    expect(screen.getByRole("button",{name})).toBeDisabled();
    view.rerender(<StatusPage {...props}/>);
  }
  expect(props.onQuickAction).not.toHaveBeenCalled();
});

it.each([["Trajectory","启动 / 重建 Trajectory…","Trajectory 驱动切换确认"],["拖动示教","启动所选模式","拖动示教确认"]])(
  "revokes an open %s confirmation when teaching is observed even with a stale Controller list", async (target,start,dialog) => {
    const user = userEvent.setup(), action = vi.fn();
    const props = {...baseProps,controlView:true,onQuickAction:action};
    const view = render(<StatusPage {...props}/>);
    await user.click(screen.getByRole("button",{name:target}));
    await user.click(screen.getByRole("button",{name:start}));
    expect(screen.getByRole("dialog",{name:dialog})).toBeVisible();
    view.rerender(<StatusPage {...props} armMode={{...props.armMode,teachingRunning:true}} rosControl={{...props.rosControl,fresh:false}}/>);
    expect(screen.queryByRole("dialog",{name:dialog})).not.toBeInTheDocument();
    expect(action).not.toHaveBeenCalled();
});

it.each(["MIT", "POS_VEL"])("requires normal Teleop exit before applying the selected %s profile", async mode => {
  const user = userEvent.setup(), action = vi.fn();
  const props = {
    ...baseProps, controlView: true, onQuickAction: action,
    armMode: { ...baseProps.armMode, teleopRunning: true, teleopOwnsRos2Control: true, teleopPid: 99 },
    trajectoryDrive: { ...drive, managed: false, ready: false, boot_id: "0", control_epoch: 0 },
  };
  const view = render(<StatusPage {...props}/>);
  await user.click(screen.getByRole("button", { name: "Trajectory" }));
  await user.selectOptions(screen.getByLabelText("Trajectory 驱动模式"), mode);
  expect(screen.getByText(`请点击下方「回零并退出控制」。若回零失败，请先支撑机械臂和夹爪，再展开「直接关闭输出…」并确认。退出完成后，在此启动 Trajectory ${mode}。`)).toBeVisible();
  view.rerender(<StatusPage {...props} trajectoryDrive={{...props.trajectoryDrive, motion_inhibited: true}}/>);
  expect(screen.queryByText(/请点击下方「回零并退出控制」/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"})).toHaveAttribute("title", "控制已中断，请先核验保持并完成恢复");
  view.rerender(<StatusPage {...props} rosControl={{...props.rosControl, fresh: false}}
    trajectoryDrive={undefined}/>);
  expect(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"})).toBeDisabled();
  expect(action).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", {name: "回零并退出控制"}));
  const dialog = within(screen.getByRole("dialog", {name:"确认回零并退出"}));
  expect(dialog.getByRole("button", {name:"确认回零并退出"})).toBeDisabled();
  expect(action).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("checkbox"));
  await user.click(dialog.getByRole("button", {name:"确认回零并退出"}));
  expect(action).toHaveBeenCalledExactlyOnceWith("stop");

  view.rerender(<StatusPage {...props} armMode={baseProps.armMode}
    hardwareStatus={{...baseProps.hardwareStatus, mode: 3}}
    workflow={{mode: "stop", stage: "ready", message: "stopped", failed: false, running: false}}/>);
  expect(screen.getByLabelText("Trajectory 驱动模式")).toHaveValue(mode);
  expect(action).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"}));
  expect(screen.getByRole("button", {name: "确认切换驱动"})).toBeDisabled();
  await user.click(screen.getByRole("checkbox", {name: /已支撑机械臂和夹爪/}));
  await user.click(screen.getByRole("button", {name: "确认切换驱动"}));
  expect(action.mock.calls).toEqual([["stop"], ["trajectory", {mode, speedLimit: 0.2}]]);
});

it("offers support-confirmed output release after a failed Teleop return", async () => {
  const user = userEvent.setup(), action = vi.fn();
  render(<StatusPage {...baseProps} controlView onQuickAction={action}
    armMode={{...baseProps.armMode, teleopRunning: true}}
    workflow={{mode: "stop", stage: "safe-stop", message: "return timed out", failed: true, running: false}}/>);
  await user.click(screen.getByRole("button", {name: "Trajectory"}));
  expect(screen.getByText(/若回零失败，请先支撑机械臂和夹爪/)).toBeVisible();
  expect(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"})).toBeDisabled();
  await user.click(screen.getByText("直接关闭输出…"));
  await user.click(screen.getByRole("button", {name: "直接解除电机输出"}));
  const confirm = screen.getByRole("button", {name: "确认 DISABLE 并停止"});
  expect(confirm).toBeDisabled();
  expect(action).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox", {name: "机械臂已支撑，可以解除输出"}));
  await user.click(confirm);
  expect(action).toHaveBeenCalledExactlyOnceWith("disable-stop");
});

it("revokes an open Trajectory confirmation when the Teleop launch is discovered", async () => {
  const user = userEvent.setup(), action = vi.fn();
  const props = {...baseProps, controlView: true, onQuickAction: action};
  const view = render(<StatusPage {...props}/>);
  await user.click(screen.getByRole("button", {name: "Trajectory"}));
  await user.click(screen.getByRole("button", {name: "启动 / 重建 Trajectory…"}));
  await user.click(screen.getByRole("checkbox", {name: /已支撑机械臂和夹爪/}));
  view.rerender(<StatusPage {...props} armMode={{...props.armMode, teleopRunning: true}}/>);
  expect(screen.queryByRole("dialog", {name: "Trajectory 驱动切换确认"})).not.toBeInTheDocument();
  expect(action).not.toHaveBeenCalled();
});

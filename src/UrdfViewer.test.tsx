import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Group } from "three";
import userEvent from "@testing-library/user-event";
import rebotarmUrdf from "./testFixtures/rebotarm-kinematics.urdf?raw";
import type { PositionMotionControls } from "./positionMotionLogic";
import type { ColoredPointCloud } from "./rgbdPointCloudLogic";
import type { RobotViewMode } from "./MotionPage";
import { identity4 } from "./kinematicsLogic";
import type { URDFRobot } from "urdf-loader";
import type { BridgeClient } from "./bridge";
const doubles = vi.hoisted(() => ({ hydrate: vi.fn(), load: vi.fn(), dispose: vi.fn(), assetsDispose: vi.fn(), children: null as any }));
vi.mock("@react-three/fiber", () => ({ Canvas: ({ frameloop, children }: { frameloop: string; children: any }) => { doubles.children = children; return <div data-testid="canvas" data-frameloop={frameloop} />; }, useFrame: vi.fn(), useThree: vi.fn() }));
vi.mock("./urdfAssetLogic", () => ({ hydrateUrdfResources: doubles.hydrate, loadUrdfScene: doubles.load, disposeUrdfObject: doubles.dispose }));
import * as trajectoryLogic from "./trajectoryLogic";
import { UrdfViewer } from "./UrdfViewer";
import { MotionLayoutProvider } from "./MotionLayout";
const xml = '<robot name="test"><link name="base"/></robot>';
const props = { xml, bridge: {} as BridgeClient, jointState: { name: ["j1"], position: [1] }, tcpLink: "base", trajectoryController: null, onSendTrajectory: vi.fn() };
const robot = () => Object.assign(new Group(), { setJointValue: vi.fn() }) as unknown as URDFRobot;

describe("Robot View lifecycle", () => {
  beforeEach(() => { vi.clearAllMocks(); doubles.hydrate.mockResolvedValue({ dispose: doubles.assetsDispose }); doubles.load.mockResolvedValue(robot()); });
  it("opens quick jog with a separate unchecked safety gate and reveals settled displacement in motion control", async () => {
    const names = ["joint1","joint2","joint3","joint4","joint5","joint6"];
    const at = performance.now();
    const motion: PositionMotionControls = { logs: [], recordLog: vi.fn(), state: { phase: "idle", commandId: "", label: "", message: "" },
      homePositions: [], reason: "", jointRotationReason: "", jointTargetsReason: "", executeJog: vi.fn(), armed: true, busy: false,
      setArmed: vi.fn(), execute: vi.fn(), executeJoint: vi.fn(), executeJoints: vi.fn(), cancel: vi.fn() };
    const viewer = () => <MotionLayoutProvider active><UrdfViewer {...props} xml={rebotarmUrdf} tcpLink=""
      jointState={{name:names,position:[0,0,0,0,0,0]}} jointAt={at} controllerAt={at} jointMotion={motion}
      motionInfo={{state:"position",...motion.state}} trajectoryController={{name:"arm",topic:"/arm/joint_trajectory",jointNames:names}} /></MotionLayoutProvider>;
    const view = render(viewer());
    fireEvent.click(screen.getByText("快速点动"));
    const safety = screen.getByLabelText("已确认工具区安全，开启运动");
    await waitFor(()=>expect(safety).toBeEnabled());
    expect(safety).not.toBeChecked();
    expect(screen.getByRole("button",{name:/前 X/})).toBeDisabled();
    fireEvent.click(safety);
    fireEvent.click(screen.getByText("旋转"));
    expect(screen.getByRole("button",{name:/Yaw −/})).toBeEnabled();
    const jog = {axis:"x",delta:.001,frame:"base",planning_time_s:5} as const;
    motion.state={phase:"succeeded",label:"X+",commandId:"jog1",message:"完成",jog,jogArrival:{...jog,actual:.0009,error:.0001,tolerance:.00025}};
    view.rerender(viewer());
    expect(screen.getByText("目标 1 mm · 实测 0.9 mm")).toBeVisible();
    expect(screen.getByLabelText("运动状态面板")).toHaveTextContent("核验通过");
  });

  it("retains the scene in all modes and keeps wrist sampling independent of the optional D435i feed", async ({onTestFinished}) => {
    const putImageData = vi.fn();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ putImageData } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("ImageData", class { constructor(public data: Uint8ClampedArray) {} });
    onTestFinished(() => { context.mockRestore(); vi.unstubAllGlobals(); });
    const cloud: ColoredPointCloud = {
      subscriptionId:"wrist", count:0, sourceFrame:"camera", targetFrame:"base", stampDiffNs:0,
      positions:new Float32Array(), colors:new Float32Array(), depths:new Float32Array(),
      rgbPreview:{width:1,height:1,encoding:"rgb8",step:3,data_bytes:new Uint8Array([1,2,3])},
      depthPreview:{
        image:{width:1,height:1,encoding:"16UC1",step:2,data_offset:3,data_length:2},
        bytes:new Uint8Array([244,1]), intrinsics:[100,0,.5,0,100,.5,0,0,1], opticalToTarget:identity4(),
      },
    };
    const request = vi.fn().mockResolvedValue({ op: "subscribed" });
    const cameraBridge = { request, onMessage: vi.fn(() => vi.fn()) } as unknown as BridgeClient;
    const fallback = { image: cloud.rgbPreview!, subscriptionId: "wrist", expiresAt: performance.now() + 5000, reason: "TF missing" };
    const viewer = (mode: RobotViewMode, token = "wrist", stale = false, rgbOnly?: typeof fallback) => (
      <MotionLayoutProvider active compact focusMode={mode !== "normal"}>
        <UrdfViewer {...props} bridge={cameraBridge} auxState="live" mode={mode} rgbdCloud={cloud} jointAt={performance.now()}
          rgbdSubscriptionId={token} rgbdStatus={{enabled:true,tfOk:!rgbOnly,tfError:"",fps:24,stale,rgbOnly}} />
      </MotionLayoutProvider>
    );
    const view = render(viewer("normal"));
    const scene = screen.getByTestId("canvas");
    await waitFor(() => expect(doubles.load).toHaveBeenCalledTimes(1));
    view.rerender(viewer("focus"));
    expect(scene).toBeVisible();
    expect(screen.queryByRole("toolbar", {name:"Robot View 浮窗"})).toBeNull();
    view.rerender(viewer("ai"));
    expect(scene).not.toBeVisible();
    expect(scene).toHaveAttribute("data-frameloop", "never");
    expect(screen.getByLabelText("腕部相机实时 RGB")).toBeVisible();
    expect(screen.queryByLabelText("辅助相机")).toBeNull();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"多画面"}));
    expect(screen.getByLabelText("俯视相机").querySelector("canvas")).toBeNull();
    expect(screen.getByLabelText("俯视相机")).toHaveTextContent("未接入");
    expect(screen.getByLabelText("辅助相机")).toHaveTextContent("D435i");
    expect(request).toHaveBeenCalledWith({op:"subscribe",topic:"/cameras/external/d435i/color/preview",
      type:"sensor_msgs/msg/Image"}, 10000, undefined, "ai-aux-d435i");
    expect(screen.getByRole("button",{name:"多画面"})).toHaveAttribute("aria-pressed","true");
    view.rerender(viewer("ai", "wrist", true, fallback));
    expect(screen.getByLabelText("腕部相机实时 RGB")).toBeVisible();
    expect(screen.getByText("仅 RGB · 观察")).toHaveAttribute("title", "TF missing");
    expect(screen.getByRole("button",{name:"深度"})).toBeDisabled();
    expect(screen.getByRole("button",{name:"居中"})).toBeDisabled();
    expect(screen.getByText("仅 RGB，暂停取样与点动")).toBeVisible();
    expect(view.container.querySelector(".ai-crosshair")).toBeNull();
    expect(view.container.querySelector(".ai-axes")).toBeNull();
    expect(screen.queryByText("500.0")).toBeNull();
    view.rerender(viewer("ai"));
    fireEvent.click(screen.getByRole("button",{name:"深度"}));
    expect(screen.getByLabelText("腕部相机对齐深度")).toBeVisible();
    expect(screen.getAllByText("500.0").length).toBeGreaterThan(0);
    view.rerender(viewer("ai", "wrist", true, fallback));
    expect(view.container.querySelector(".ai-wrist [role=status]")).toHaveTextContent("暂无对齐深度，可切换到 RGB 观察");
    expect(screen.getByLabelText("腕部相机对齐深度")).not.toBeVisible();
    expect(screen.queryByText("500.0")).toBeNull();
    view.rerender(viewer("ai"));
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button",{name:"多画面"}));
    expect(request).toHaveBeenLastCalledWith({op:"unsubscribe",topic:"/cameras/external/d435i/color/preview"},
      10000, undefined, "ai-aux-d435i");
    expect(screen.getByLabelText("腕部相机对齐深度")).toBeVisible();
    for (const unavailable of [viewer("ai","new"),viewer("ai","wrist",true),
      viewer("ai","old",true,fallback), viewer("ai","wrist",true,{...fallback,expiresAt:0})]) {
      view.rerender(unavailable);
      expect(screen.queryByRole("img", {name:"腕部相机对齐深度"})).toBeNull();
      expect(view.container.querySelector(".ai-wrist canvas")).not.toBeVisible();
      expect(screen.queryByText("500.0")).toBeNull();
    }
    view.rerender(viewer("normal"));
    expect(screen.getByTestId("canvas")).toBe(scene);
    expect(scene).toHaveAttribute("data-frameloop", "always");
    expect(screen.getByRole("toolbar",{name:"Robot View 浮窗"})).toBeVisible();
  });

  it("updates the wrist RGB canvas without requiring a selection, points or a second subscription", async ({ onTestFinished }) => {
    const putImageData = vi.fn();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ putImageData, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("ImageData", class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    });
    onTestFinished(() => { context.mockRestore(); vi.unstubAllGlobals(); });
    const bridge = { send: vi.fn(), request: vi.fn(), onMessage: vi.fn(() => vi.fn()) };
    const frame = (red: number): ColoredPointCloud => ({
      subscriptionId: "current", positions: new Float32Array(), colors: new Float32Array(), depths: new Float32Array(), count: 0,
      sourceFrame: "camera", targetFrame: "base_link", stampDiffNs: 0,
      rgbPreview: { width: 1, height: 2, step: 4, encoding: "bgr8",
        data_bytes: new Uint8Array([1, 2, red, 0, 4, 5, 6, 0]) },
    });
    const status = { enabled: true, stale: false, tfOk: true, tfError: "", fps: 30, pointCount: 0 };
    const viewer = (cloud: ColoredPointCloud | null, rgbdStatus?: typeof status, active = true) => (
      <MotionLayoutProvider active>
        <UrdfViewer {...props} bridge={bridge as unknown as BridgeClient} active={active}
          rgbdSubscriptionId="current" rgbdVisible={false} objectsEnabled={false} rgbdCloud={cloud} rgbdStatus={rgbdStatus} />
      </MotionLayoutProvider>
    );
    const label = "腕部相机实时 RGB";
    const first = frame(3);
    const view = render(viewer(first));
    await waitFor(() => expect(screen.getByLabelText(label)).toBeVisible());
    expect(screen.getByLabelText("RGBD 面板")).toContainElement(screen.getByLabelText(label));
    const pixels = () => Array.from((putImageData.mock.lastCall?.[0] as ImageData).data);
    expect(pixels()).toEqual([3, 2, 1, 255, 6, 5, 4, 255]);
    const second = frame(9);
    view.rerender(viewer(second, status));
    await waitFor(() => expect(pixels()).toEqual([9, 2, 1, 255, 6, 5, 4, 255]));
    const truncated = { ...second, rgbPreview: { ...second.rgbPreview!, data_bytes: new Uint8Array(3) } };
    for (const unavailable of [
      viewer(truncated, status),
      viewer(second, { ...status, stale: true }),
      viewer(second, { ...status, tfOk: false, tfError: "TF unavailable" }),
      viewer({ ...second, subscriptionId: "previous" }, status),
      viewer(second, status, false),
      viewer(null, status),
      viewer(second, { ...status, enabled: false }),
    ]) {
      view.rerender(unavailable);
      const canvas = screen.queryByLabelText(label);
      expect(canvas === null || canvas.hidden).toBe(true);
      view.rerender(viewer(first, status));
      await waitFor(() => expect(screen.getByLabelText(label)).toBeVisible());
      expect(pixels()).toEqual([3, 2, 1, 255, 6, 5, 4, 255]);
    }
    view.unmount();
    expect(bridge.send).not.toHaveBeenCalled();
    expect(bridge.request).not.toHaveBeenCalled();
    expect(bridge.onMessage).not.toHaveBeenCalled();
    expect(props.onSendTrajectory).not.toHaveBeenCalled();
  });
  it("places capture last in TCP operations and keeps it separate from motion confirmation", async () => {
    const user = userEvent.setup(), save = vi.fn();
    const view = render(<MotionLayoutProvider active><UrdfViewer {...props} onSavePose={save} /></MotionLayoutProvider>);
    const button = screen.getByRole("button", {name:"保存当前姿态"});
    expect(button.closest(".viewer-save-pose")?.nextElementSibling).toBeNull();
    await user.click(button);
    expect(save).toHaveBeenCalledOnce();
    expect(props.onSendTrajectory).not.toHaveBeenCalled();
    view.rerender(<MotionLayoutProvider active><UrdfViewer {...props} onSavePose={save} savePoseDisabledReason="没有新鲜反馈" /></MotionLayoutProvider>);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "没有新鲜反馈");
    view.rerender(<MotionLayoutProvider active><UrdfViewer {...props} onSavePose={save} active={false} /></MotionLayoutProvider>);
    expect(button).toBeDisabled();
  });
  it("waits for the controller joint contract and displays subscription errors", async () => {
    const controller = { name: "arm", topic: "/arm/joint_trajectory" };
    const view = render(<UrdfViewer {...props} trajectoryController={controller} />);
    await waitFor(() => expect(screen.getByText("等待轨迹控制器关节反馈后可拖拽 TCP")).toBeVisible());
    view.rerender(<UrdfViewer {...props} trajectoryController={{ ...controller, readinessError: "无法读取轨迹控制器反馈：类型未安装" }} />);
    expect(screen.getByText("无法读取轨迹控制器反馈：类型未安装")).toBeVisible();
    view.rerender(<UrdfViewer {...props} trajectoryController={{ ...controller, jointNames: ["j1"] }} />);
    await waitFor(() => expect(screen.getByText("拖动青色球快速定位，XYZ/RPY 微调；松手预览，确认执行")).toBeVisible());
    expect(props.onSendTrajectory).not.toHaveBeenCalled();
  });
  it("preserves the scene and canvas across navigation, pauses frames and applies fresh feedback on return", async () => {
    const parsed = robot(); doubles.load.mockResolvedValue(parsed);
    const view = render(<UrdfViewer {...props} />);
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    const canvas = screen.getByTestId("canvas");
    view.rerender(<UrdfViewer {...props} active={false} jointState={{ name: ["j1"], position: [2] }} />);
    expect(canvas).toHaveAttribute("data-frameloop", "never");
    expect(doubles.dispose).not.toHaveBeenCalled();
    view.rerender(<UrdfViewer {...props} jointState={{ name: ["j1"], position: [3] }} />);
    expect(screen.getByTestId("canvas")).toBe(canvas);
    expect(canvas).toHaveAttribute("data-frameloop", "always");
    expect(parsed.setJointValue).toHaveBeenLastCalledWith("j1", 3);
    expect(doubles.hydrate).toHaveBeenCalledOnce(); expect(doubles.load).toHaveBeenCalledOnce();
    view.unmount();
    expect(doubles.dispose).toHaveBeenCalledWith(parsed); expect(doubles.assetsDispose).toHaveBeenCalledOnce();
  });
  it("aborts incomplete loads on hide and prevents stale results replacing the current scene", async () => {
    let resolve!: (value: URDFRobot) => void;
    doubles.load.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const view = render(<UrdfViewer {...props} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledOnce());
    const signal = doubles.load.mock.calls[0][1] as AbortSignal;
    view.rerender(<UrdfViewer {...props} active={false} />);
    expect(signal.aborted).toBe(true);
    const stale = robot();
    await act(async () => resolve(stale));
    expect(doubles.dispose).toHaveBeenCalledWith(stale); expect(doubles.assetsDispose).toHaveBeenCalledOnce();
    view.rerender(<UrdfViewer {...props} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledTimes(2));
    view.rerender(<UrdfViewer {...props} xml={xml.replace("test", "new")} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledTimes(3));
    expect(doubles.dispose).toHaveBeenCalledTimes(2);
  });
  it("previews only the selected joint, preserves editing across feedback and executes only on confirmation", async () => {
    const user = userEvent.setup(), parsed = robot(); doubles.load.mockResolvedValue(parsed);
    const motion: PositionMotionControls = { logs: [], recordLog: vi.fn(), state: { phase: "idle", commandId: "", label: "", message: "" },
      homePositions: [], reason: "", jointRotationReason: "", jointTargetsReason: "", tcpPoseReason: "", executeTcpPose: vi.fn(), armed: true, busy: false,
      setArmed: vi.fn(), execute: vi.fn(), executeJoint: vi.fn(), executeJoints: vi.fn(), cancel: vi.fn() };
    const names = ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6"];
    const view = render(<UrdfViewer {...props} xml={rebotarmUrdf} tcpLink="" jointState={{ name: names, position: [0, 0, 0, 0, 0, 0] }} jointMotion={motion} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "关节调整" }));
    await user.selectOptions(screen.getByLabelText("选择旋转关节"), "joint1");
    const input = screen.getByLabelText("joint1 目标角度");
    await user.clear(input); await user.type(input, "30");
    expect(screen.getByText(/轴姿态预览中/)).toBeVisible();
    expect(parsed.setJointValue).toHaveBeenLastCalledWith("joint1", Math.PI / 6);
    expect(motion.executeJoint).not.toHaveBeenCalled(); expect(props.onSendTrajectory).not.toHaveBeenCalled();
    view.rerender(<UrdfViewer {...props} xml={rebotarmUrdf} tcpLink="" jointState={{ name: names, position: [.1, .2, 0, 0, 0, 0] }} jointMotion={motion} />);
    expect(input).toHaveValue("30");
    expect(parsed.setJointValue).toHaveBeenCalledWith("joint2", .2);
    expect(parsed.setJointValue).toHaveBeenLastCalledWith("joint1", Math.PI / 6);
    await user.keyboard("{Escape}");
    expect(screen.queryByText(/轴姿态预览中/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认执行" })).toBeDisabled();
    await user.clear(input); await user.type(input, "30");
    await user.click(screen.getByRole("button", { name: "确认执行" }));
    expect(motion.executeJoints).toHaveBeenCalledExactlyOnceWith({ joint1: Math.PI / 6 }, 5);
    expect(parsed.setJointValue).toHaveBeenLastCalledWith("joint6", 0);
    expect(screen.getByRole("button", { name: "确认执行" })).toBeDisabled();
    await user.clear(input); await user.type(input, "9999");
    expect(screen.getByRole("alert")).toHaveTextContent("限位");
    expect(screen.getByRole("button", { name: "确认执行" })).toBeDisabled();
    await user.clear(input); await user.type(input, "-15");
    view.rerender(<UrdfViewer {...props} active={false} xml={rebotarmUrdf} tcpLink="" jointState={{ name: names, position: [.1, .2, 0, 0, 0, 0] }} jointMotion={motion} />);
    expect(screen.queryByText(/轴姿态预览中/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认执行" })).toBeDisabled();
    expect(motion.executeJoints).toHaveBeenCalledTimes(1);
  });
  it("previews calibrated joint7 in mm, ignores raw actuator units, and executes only after confirmation", async () => {
    const parsed = robot(); doubles.load.mockResolvedValue(parsed);
    const motion: PositionMotionControls = { logs: [], recordLog: vi.fn(), state: { phase: "idle", commandId: "", label: "", message: "" },
      homePositions: [], reason: "", jointRotationReason: "", jointTargetsReason: "", tcpPoseReason: "", executeTcpPose: vi.fn(), armed: true, busy: false,
      setArmed: vi.fn(), execute: vi.fn(), executeJoint: vi.fn(), executeJoints: vi.fn(), cancel: vi.fn(),
      gripper: { supported: true, available: true, fresh: true, position: .025, lower: 0, upper: .05, message: "" } };
    const names = ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6", "gripper_finger_left_joint"];
    render(<UrdfViewer {...props} xml={rebotarmUrdf} tcpLink="" jointState={{ name: names, position: [0,0,0,0,0,0,-2] }} jointMotion={motion} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledOnce());
    expect(parsed.setJointValue).toHaveBeenCalledWith("gripper_finger_left_joint", .025);
    expect(parsed.setJointValue).not.toHaveBeenCalledWith("gripper_finger_left_joint", -2);
    fireEvent.change(screen.getByLabelText("TCP 夹爪行程 mm"), { target: { value: "30" } });
    expect(parsed.setJointValue).toHaveBeenLastCalledWith("gripper_finger_left_joint", .03);
    expect(motion.executeJoints).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    expect(motion.executeJoints).toHaveBeenCalledExactlyOnceWith({ gripper_finger_left_joint: .03 }, 5);
    expect(props.onSendTrajectory).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("TCP 夹爪行程 mm"), { target: { value: "70" } });
    expect(screen.getByRole("button", { name: "确认执行" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByLabelText("TCP 夹爪行程 mm")).toHaveValue(null);
  });

  it("holds TCP preview after release and replans on explicit confirmation, refusing a newly failed IK", async () => {
    const parsed = robot(); doubles.load.mockResolvedValue(parsed);
    const motion: PositionMotionControls = { logs: [], recordLog: vi.fn(), state: { phase: "idle", commandId: "", label: "", message: "" },
      homePositions: [], reason: "", jointRotationReason: "", jointTargetsReason: "", tcpPoseReason: "", executeTcpPose: vi.fn(), armed: true, busy: false,
      setArmed: vi.fn(), execute: vi.fn(), executeJoint: vi.fn(), executeJoints: vi.fn(), cancel: vi.fn() };
    const names = ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6"];
    const plan = { jointNames: names, start: [0,0,0,0,0,0], goal: [.1,0,0,0,0,0], chainJointNames: names, chainIndices: [0,1,2,3,4,5], chainGoal: [.1,0,0,0,0,0], target: [0,0,0] as [number,number,number], solved: [0,0,0] as [number,number,number], positionError: 0, orientationError: 0, duration: 1, points: [] };
    const spy = vi.spyOn(trajectoryLogic, "planTrajectory").mockReturnValue({ plan });
    const props2 = { ...props, xml: rebotarmUrdf, tcpLink: "", jointState: { name: names, position: [0,0,0,0,0,0] }, jointMotion: motion,
      trajectoryController: { name: "arm", topic: "/arm/joint_trajectory", jointNames: names } };
    const view = render(<UrdfViewer {...props2} />);
    await waitFor(() => expect(doubles.load).toHaveBeenCalledOnce());
    const find = (node: any): any => Array.isArray(node) ? node.map(find).find(Boolean) : node?.props?.onDragStart ? node.props : find(node?.props?.children ?? []);
    act(() => { find(doubles.children).onDragStart(); find(doubles.children).onDragMove({position:[.1,.2,.3],orientation:[0,0,0,1]}); find(doubles.children).onDragEnd(); });
    expect(motion.executeJoints).not.toHaveBeenCalled();
    expect(find(doubles.children).pose).toEqual({position:[.1,.2,.3],orientation:[0,0,0,1]});
    expect(screen.getByLabelText("TCP X")).toHaveValue("100.00");
    const count = (parsed.setJointValue as any).mock.calls.length;
    view.rerender(<UrdfViewer {...props2} jointState={{ name: names, position: [.2,0,0,0,0,0] }} />);
    expect((parsed.setJointValue as any).mock.calls.length).toBe(count);
    spy.mockReturnValueOnce({ error: "IK 未收敛：目标已不可达" });
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    expect(motion.executeJoints).not.toHaveBeenCalled();
    expect(screen.getByText("IK 未收敛：目标已不可达")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    expect(motion.executeTcpPose).toHaveBeenCalledExactlyOnceWith({frame_id:"base_link",tcp_link:"gripper_link",position:[.1,.2,.3],orientation:[0,0,0,1]},5,undefined);
    expect(motion.executeJoints).not.toHaveBeenCalled();
    expect(props.onSendTrajectory).not.toHaveBeenCalled(); spy.mockRestore();
  });

  it("keeps unreachable numeric pose targets independent of IK and blocks invalid input", async () => {
    const parsed = robot(); doubles.load.mockResolvedValue(parsed);
    const motion: PositionMotionControls = { logs: [], recordLog: vi.fn(), state: { phase: "idle", commandId: "", label: "", message: "" },
      homePositions: [], reason: "", jointRotationReason: "", jointTargetsReason: "", tcpPoseReason: "", executeTcpPose: vi.fn(), armed: true, busy: false,
      setArmed: vi.fn(), execute: vi.fn(), executeJoint: vi.fn(), executeJoints: vi.fn(), cancel: vi.fn() };
    const names = ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6"];
    const spy = vi.spyOn(trajectoryLogic, "planTrajectory").mockReturnValue({error:"位姿 IK 未收敛"});
    const props2 = {...props,xml:rebotarmUrdf,tcpLink:"",jointState:{name:names,position:[0,0,0,0,0,0]},jointMotion:motion};
    const view=render(<UrdfViewer {...props2}/>);
    await waitFor(()=>expect(doubles.load).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("TCP X"),{target:{value:"9999"}});
    const find=(node:any):any=>Array.isArray(node)?node.map(find).find(Boolean):node?.props?.onDragStart?node.props:find(node?.props?.children??[]);
    expect(find(doubles.children).pose.position[0]).toBe(9.999);
    expect(screen.getByRole("button",{name:"确认执行"})).toBeDisabled();
    view.rerender(<UrdfViewer {...props2} jointState={{name:names,position:[.5,0,0,0,0,0]}}/>);
    expect(screen.getByLabelText("TCP X")).toHaveValue("9999");
    fireEvent.change(screen.getByLabelText("TCP Pitch"),{target:{value:"-"}});
    expect(screen.getByRole("alert")).toHaveTextContent("有限数值");
    expect(find(doubles.children).pose.position[0]).toBe(9.999);
    fireEvent.keyDown(window,{key:"Escape"});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("TCP X")).not.toHaveValue("9999");
    expect(motion.executeTcpPose).not.toHaveBeenCalled();spy.mockRestore();
  });

});

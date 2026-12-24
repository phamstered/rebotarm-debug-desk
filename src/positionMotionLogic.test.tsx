import { terminalOutput } from "./test/terminal";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeEnvelope } from "./types";
import { usePositionMotion } from "./positionMotionLogic";
import type { CustomPosition } from "./positionLogic";
const native = vi.hoisted(() => ({ enabled: false }));
const shared = vi.hoisted(() => ({ task: null as null | {kind:string;phase:string}, error:"", loaded:true }));
vi.mock("./nativeTaskSnapshotLogic", () => ({ useNativeTaskSnapshot: () => shared }));
vi.mock("./nativeWorkspaceLogic", () => ({ nativeDesktop: () => native.enabled }));
afterEach(() => { native.enabled = false; shared.task=null; shared.error=""; shared.loaded=true; vi.useRealTimers(); vi.restoreAllMocks(); });
const point: CustomPosition = { id: "p1", name: "取料", group: "arm", jointNames: ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6"], positions: [0, -.2, -.3, 0, 0, 0], source: "manual", note: "", capturedAt: null, createdAt: 0, updatedAt: 0 };
function setup(info: Partial<BridgeEnvelope> = {}) {
  let listener: (m: BridgeEnvelope) => void = () => {};
  const request = vi.fn(async (m: BridgeEnvelope): Promise<BridgeEnvelope> => {
    if (m.op === "position_motion_info") return { op: m.op, available: true, home_positions: [0, -.01, -.01, 0, 0, 0], busy: false, joint_rotation_supported: true, joint_targets_supported: true, motion_duration_supported: true, ...info };
    return { op: `${m.op}_ack`, accepted: true, command_id: m.command_id };
  });
  const bridge = { request, onMessage: vi.fn((fn: typeof listener) => { listener = fn; return () => {}; }) };
  const hook = renderHook(({ connected, profile, block }) => usePositionMotion(bridge, connected, profile, block), { initialProps: { connected: true, profile: "jetson", block: "" } });
  return { ...hook, request, emit: (m: BridgeEnvelope) => act(() => listener(m)) };
}
describe("saved MoveIt motion", () => {
  it("identifies only an explicit Bridge arm wait and still blocks dispatch", async () => {
    const info = { available: false, message: "机械臂尚未停稳", tcp_pose_supported: true, jog_supported: true };
    const { result, request, rerender } = setup(info);
    await waitFor(() => expect(result.current.reason).toBe(info.message));
    expect(result.current.armSettling).toBe(true);
    act(() => result.current.setArmed(true));
    await act(() => result.current.executeJog!({axis:"x",frame:"base",delta:.001,planning_time_s:2}, 2,
      {frame_id:"base_link",tcp_link:"gripper_link",position:[.1,0,.2],orientation:[0,0,0,1]}));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
    rerender({ connected: true, profile: "jetson", block: "控制模式操作进行中" });
    expect(result.current.armSettling).toBe(false);
    rerender({ connected: true, profile: "jetson", block: "" });
    info.message = "硬件未处于 TRACK";
    await waitFor(() => expect(result.current.reason).toBe(info.message));
    expect(result.current.armSettling).toBe(false);
  });
  it("requires jog capability and carries matched terminal measurements with the motion lock", async () => {
    const pose = { frame_id:"base_link",tcp_link:"gripper_link",position:[.1,0,.2] as [number,number,number],orientation:[0,0,0,1] as [number,number,number,number] };
    const jog = {axis:"x",frame:"base",delta:.001,planning_time_s:2} as const;
    const old = setup({tcp_pose_supported:true});
    await waitFor(()=>expect(old.result.current.tcpPoseReason).toBe(""));
    act(()=>old.result.current.setArmed(true));
    await act(()=>old.result.current.executeJog!(jog,5,pose));
    expect(old.request.mock.calls.some(([m])=>m.op==="position_move")).toBe(false);
    old.unmount();
    const {result,request,emit}=setup({tcp_pose_supported:true,jog_supported:true});
    await waitFor(()=>expect(result.current.jogReason).toBe(""));
    act(()=>result.current.setArmed(true));
    await act(async()=>{await Promise.all([result.current.executeJog!(jog,5,pose),result.current.executeJog!(jog,5,pose)])});
    const moves=request.mock.calls.filter(([m])=>m.op==="position_move");
    expect(moves).toHaveLength(1);
    expect(moves[0][0]).toMatchObject({tcp_pose:pose,tcp_context:"robot_view",motion_duration_s:5,jog,confirmation:"ARMED"});
    const arrival={axis:jog.axis,frame:jog.frame,delta:jog.delta,actual:.001,error:0,tolerance:.00025};
    const event={op:"position_motion",command_id:result.current.state.commandId,motion_phase:"succeeded",jog_arrival:arrival};
    emit({...event,command_id:"unrelated"});emit({...event,motion_phase:"verifying"});
    expect(result.current.state.jogArrival).toBeUndefined();
    emit(event);
    expect(result.current.state.jogArrival).toEqual(arrival);
    await act(()=>result.current.executeJog!(jog,5,pose));emit(event);
    expect(result.current.state.jogArrival).toBeUndefined();
  });
  it("allows a new request only after the matching settled MIT result and never retries a missed jog", async () => {
    const { result, request, emit } = setup({ tcp_pose_supported: true, jog_supported: true });
    await waitFor(() => expect(result.current.jogReason).toBe(""));
    act(() => result.current.setArmed(true));
    const jog = { axis: "x", frame: "base", delta: .01, planning_time_s: 2 } as const;
    const run = () => act(() => result.current.executeJog!(jog, 5, {
      frame_id: "base_link", tcp_link: "gripper_link", position: [.26, 0, .1], orientation: [0, 0, 0, 1],
    }));
    const moves = () => request.mock.calls.filter(([m]) => m.op === "position_move");
    await run();
    const event = {
      op: "position_motion", command_id: result.current.state.commandId, motion_phase: "succeeded",
      tcp_arrival: { diagnostic_only: true, position_error_m: .007, position_tolerance_m: .005,
        orientation_error_rad: .001, orientation_tolerance_rad: .02 },
      jog_arrival: { ...jog, actual: .003, error: .007, tolerance: .0025 },
    };
    emit({ ...event, motion_phase: "verifying" });
    emit({ ...event, command_id: "other" });
    expect(result.current.busy).toBe(true);
    expect(result.current.state.tcpArrival).toBeUndefined();
    emit(event);
    expect(result.current.busy).toBe(false);
    expect(result.current.state.tcpArrival).toEqual(event.tcp_arrival);
    expect(result.current.state.jogArrival).toEqual(event.jog_arrival);
    expect(moves()).toHaveLength(1);
    await run();
    expect(moves()).toHaveLength(2);
    expect(result.current.state.commandId).not.toBe(event.command_id);
    expect(result.current.state.tcpArrival).toBeUndefined();
  });
  it("omits the Robot View TCP context for combined targets, finger jogs and saved poses", async () => {
    const { result, request, emit } = setup({ tcp_pose_supported: true, jog_supported: true,
      gripper_supported: true, gripper_available: true, gripper_joint_name: "gripper_finger_left_joint",
      gripper_feedback_fresh: true, gripper_lower: 0, gripper_upper: .04, gripper_position: .02 });
    await waitFor(() => expect(result.current.gripper?.available).toBe(true));
    act(() => result.current.setArmed(true));
    const finish = () => emit({ op: "position_motion", command_id: result.current.state.commandId, motion_phase: "succeeded" });
    await act(() => result.current.executeTcpPose!({
      frame_id: "base_link", tcp_link: "gripper_link", position: [.26, 0, .1], orientation: [0, 0, 0, 1],
    }, 5, 0));
    finish();
    await act(() => result.current.executeJog!({ axis: "gripper", frame: "base", delta: .001, planning_time_s: 2 }, 5, .021));
    finish();
    await act(() => result.current.execute(point));
    const moves = request.mock.calls.filter(([m]) => m.op === "position_move");
    expect(moves).toHaveLength(3);
    expect(moves[0][0].gripper_position).toBe(0);
    for (const [move] of moves) expect(move).not.toHaveProperty("tcp_context");
  });
  it("keeps the matched TCP terminal snapshot through late events and never carries it to another task", async () => {
    const { result, emit, rerender } = setup({ tcp_pose_supported: true });
    await waitFor(() => expect(result.current.tcpPoseReason).toBe(""));
    act(() => result.current.setArmed(true));
    const run = () => act(async () => result.current.executeTcpPose!({
      frame_id: "base_link", tcp_link: "gripper_link", position: [.2, .1, .3], orientation: [0, 0, 0, 1],
    }));
    await run();
    const tcp_arrival = { position_error_m: .01401, position_tolerance_m: .005, orientation_error_rad: .01917, orientation_tolerance_rad: .02 };
    const arrival_errors = [{ joint_name: "joint3", unit: "rad" as const, position_error: .0407, target: -.6135, actual: -.5728,
      position_tolerance: .02, velocity: 0, velocity_tolerance: .03 }];
    const event = { op: "position_motion", command_id: result.current.state.commandId, motion_phase: "failed", tcp_arrival, arrival_errors };
    emit({ ...event, motion_phase: "verifying" });
    expect(result.current.state.tcpArrival).toBeUndefined();
    emit(event);
    emit({ ...event, motion_phase: "executing", tcp_arrival: undefined });
    expect(result.current.state).toMatchObject({ phase: "failed", tcpGoal: true, tcpArrival: tcp_arrival, arrivalErrors: arrival_errors });
    await run();
    emit(event);
    expect(result.current.state.tcpArrival).toBeUndefined();
    expect(result.current.state.arrivalErrors).toBeUndefined();
    emit({ ...event, command_id: result.current.state.commandId, tcp_arrival: undefined });
    expect(result.current.state.tcpArrival).toBeUndefined();
    expect(result.current.state.arrivalErrors).toEqual(arrival_errors);
    await act(async () => result.current.execute(point));
    emit({ ...event, command_id: result.current.state.commandId });
    expect(result.current.state.tcpArrival).toBeUndefined();
    rerender({ connected: false, profile: "jetson", block: "" });
    expect(result.current.state.arrivalErrors).toBeUndefined();
  });
  it("blocks a pose before submission while another window is changing the control environment", async () => {
    shared.task = {kind:"arm_mode",phase:"running"};
    const {result, request, rerender} = setup();
    await waitFor(() => expect(result.current.reason).toContain("共享控制任务"));
    act(() => result.current.setArmed(true));
    await act(async () => { await result.current.execute(point); });
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
    expect(result.current.busy).toBe(false);
    shared.task = null;
    rerender({connected:true,profile:"jetson",block:""});
    await act(async () => { await result.current.execute(point); });
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(true);
  });
  it("keeps healthy cached drive feedback fresh across successive refreshes, but expires a stalled source", async () => {
    vi.useFakeTimers();
    const info: Partial<BridgeEnvelope> = {trajectory_drive:{discovered:true,fresh:true,managed:true,ready:true,active:true,
      drive_mode:"POS_VEL",age_ms:200,motion_inhibited:false,hold_for_switch:false,message:""}};
    const {result,unmount} = setup(info);
    await act(async () => {});
    for(let i=0;i<20;i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(result.current.trajectoryDrive?.ready).toBe(true);
    }
    info.trajectory_drive = {...info.trajectory_drive!,age_ms:500};
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.trajectoryDrive?.ready).toBe(false);
    unmount();
  });
  it("expires managed drive readback including transport age and clears it on reconnect", async () => {
    native.enabled = true; vi.useFakeTimers();
    vi.spyOn(performance, "now").mockReturnValue(1000);
    const { result, rerender, unmount } = setup({ desktop_received_at_ms:800, trajectory_drive:{
      discovered:true,fresh:true,managed:true,ready:true,active:true,drive_mode:"POS_VEL",age_ms:200,
      motion_inhibited:false,hold_for_switch:false,message:"",motor_speed_limit:.2,
    } });
    await act(async () => {});
    expect(result.current.trajectoryDrive?.ready).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(101); });
    expect(result.current.trajectoryDrive?.fresh).toBe(false);
    expect(result.current.trajectoryDrive?.ready).toBe(false);
    rerender({connected:false,profile:"other",block:""});
    expect(result.current.trajectoryDrive).toBeUndefined();
    unmount();
  });
  it("reads native observations on notifications without a per-window remote timer", async () => {
    native.enabled = true; vi.useFakeTimers();
    const { request, emit, unmount } = setup();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(request.mock.calls.filter(([m]) => m.op === "position_motion_info")).toHaveLength(1);
    await act(async () => { for (let i = 0; i < 9; i++) emit({ op: "native_position_info_changed" }); });
    expect(request.mock.calls.filter(([m]) => m.op === "position_motion_info")).toHaveLength(2);
    unmount();
  });
  it("holds the start gate through native cleanup after a successful jog, even for a stale handler", async () => {
    native.enabled = true;
    const { result, request, emit, rerender } = setup({ tcp_pose_supported: true, jog_supported: true });
    await waitFor(() => expect(result.current.tcpPoseReason).toBe(""));
    act(() => result.current.setArmed(true));
    const jog = result.current.executeJog!;
    const step = { axis: "y", frame: "base", delta: -.04, planning_time_s: 5 } as const;
    const pose = { frame_id: "base_link", tcp_link: "gripper_link", position: [.4, 0, .2] as [number, number, number],
      orientation: [0, 0, 0, 1] as [number, number, number, number] };
    const moves = () => request.mock.calls.filter(([m]) => m.op === "position_move");
    await act(() => jog(step, 2, pose));
    const id = result.current.state.commandId;
    shared.task = { kind: "position", phase: "stopping" };
    await act(async () => emit({ op: "position_motion", command_id: id, motion_phase: "succeeded" }));
    expect(result.current.busy).toBe(true);
    await act(() => jog(step, 2, pose));
    await act(() => result.current.cancel());
    expect(result.current.state).toMatchObject({ commandId: id, phase: "succeeded" });
    expect(result.current.armed).toBe(true);
    expect(request.mock.calls.some(([m]) => m.op === "position_cancel")).toBe(false);
    shared.task = null;
    rerender({ connected: true, profile: "jetson", block: "" });
    expect(result.current.busy).toBe(false);
    expect(moves()).toHaveLength(1);
    await act(() => result.current.executeJog!(step, 2, pose));
    expect(moves()).toHaveLength(2);
    expect(result.current.state.commandId).not.toBe(id);
  });

  it("ends only the unsent attempt on a matching rejection, with no cancel or automatic retry", async () => {
    native.enabled = true;
    const { result, request } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    request.mockImplementationOnce(async m => ({
      op: "position_move_ack", command_id: m.command_id, accepted: false, message: "未下发，上一任务仍在收尾",
    }));
    await act(() => result.current.execute(point));
    const id = result.current.state.commandId;
    expect(result.current.state).toMatchObject({ phase: "failed", message: "未下发，上一任务仍在收尾" });
    expect(result.current.busy).toBe(false);
    await act(() => result.current.cancel());
    expect(request.mock.calls.filter(([m]) => m.op !== "position_motion_info")).toHaveLength(1);
    await act(() => result.current.execute(point));
    expect(result.current.state.commandId).not.toBe(id);
    expect(result.current.busy).toBe(true);
  });

  it.each(["other-command", undefined])("does not release a native command on rejection for %s", async command_id => {
    native.enabled = true;
    const { result, request } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    request.mockResolvedValueOnce({ op: "position_move_ack", command_id, accepted: false });
    await act(() => result.current.execute(point));
    expect(result.current.state.phase).toBe("stop_failed");
    expect(result.current.busy).toBe(true);
    await act(() => result.current.execute(point));
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(1);
  });

  it("native cached idle cannot unlock an uncertain accepted command", async () => {
    native.enabled = true;
    const { result, request, emit, unmount } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    request.mockImplementation(async m => { if (m.op === "position_move") throw new Error("unknown acceptance"); return { op: m.op, busy: false, available: true }; });
    await act(async () => result.current.execute(point));
    await act(async () => emit({ op: "native_position_info_changed" }));
    expect(result.current.state.phase).toBe("stop_failed");
    expect(result.current.busy).toBe(true);
    const id = request.mock.calls.find(([m]) => m.op === "position_move")![0].command_id;
    emit({ op: "position_motion", command_id: id, motion_phase: "canceled" });
    expect(result.current.busy).toBe(false);
    unmount();
  });
  it("releases only the Motion gripper consumer on model loss and ignores obsolete subscribe failures", async () => {
    native.enabled = true;
    let listener: (m: BridgeEnvelope) => void = () => {};
    let supported = true;
    let fail!: (reason: Error) => void;
    const request = vi.fn(async (m: BridgeEnvelope, _timeout?: number, _signal?: AbortSignal, _consumer?: string): Promise<BridgeEnvelope> => {
      if (m.op === "subscribe" && !fail) return new Promise((_, reject) => { fail = reject; });
      return {op:m.op, gripper_supported:supported, gripper_joint_name:"gripper_finger_left_joint"};
    });
    const bridge = {request, onMessage:(fn: typeof listener) => { listener=fn; return () => {}; }};
    const hook = renderHook(() => usePositionMotion(bridge, true, "p", "", true));
    await act(async () => {});
    const change = async (next: boolean) => act(async () => {
      supported = next;
      listener({op:"native_position_info_changed"});
    });
    await change(false);
    await change(true);
    await act(async () => { fail(new Error("obsolete")); });
    const events = () => request.mock.calls.filter(([m]) => m.topic === "/robot_feedback/joint_states")
      .map(([m,,,owner]) => [m.op, owner]);
    expect(events()).toEqual([["subscribe","motion-gripper"],["unsubscribe","motion-gripper"],["subscribe","motion-gripper"]]);
    hook.unmount();
    expect(events().at(-1)).toEqual(["unsubscribe","motion-gripper"]);
  });

  it("expires cached native gripper feedback using its source age", async () => {
    native.enabled = true; vi.useFakeTimers();
    vi.spyOn(performance, "now").mockReturnValue(1000);
    const { result, unmount } = setup({ gripper_supported: true, gripper_joint_name: "gripper_finger_left_joint", gripper_available: true,
      gripper_lower: 0, gripper_upper: .05, gripper_position: .02, gripper_feedback_fresh: true, gripper_feedback_age_ms: 650, desktop_received_at_ms: 700 });
    await act(async () => {});
    expect(result.current.gripper?.fresh).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(51); });
    expect(result.current.gripper?.fresh).toBe(false);
    expect(result.current.gripper?.available).toBe(false);
    unmount();
  });
  it("submits six staged joints and duration once, with safety and shared locking", async () => {
    const { result, request, emit } = setup();
    await waitFor(() => expect(result.current.jointTargetsReason).toBe(""));
    const targets = { joint1: .1, joint2: -.2, joint3: -.3, joint4: .2, joint5: .1, joint6: -.1 };
    await act(async () => result.current.executeJoints(targets, 5));
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(0);
    act(() => result.current.setArmed(true));
    await act(async () => Promise.all([result.current.executeJoints(targets, 5), result.current.execute(point)]));
    targets.joint1 = 99;
    const moves = request.mock.calls.filter(([m]) => m.op === "position_move");
    expect(moves).toHaveLength(1);
    expect(moves[0][0]).toMatchObject({ joint_targets: { joint1: .1, joint2: -.2, joint3: -.3, joint4: .2, joint5: .1, joint6: -.1 }, motion_duration_s: 5, confirmation: "ARMED" });
    expect(moves[0][0].positions).toBeUndefined();
    expect(moves[0][0].joint_name).toBeUndefined();
    expect(result.current.busy).toBe(true);
    await act(async () => result.current.cancel());
    expect(result.current.busy).toBe(true);
    emit({ op: "position_motion", command_id: moves[0][0].command_id, motion_phase: "canceled" });
    expect(result.current.busy).toBe(false);
  });
  it("rejects invalid joint/time inputs and never drops duration on an old Bridge", async () => {
    const { result, request, rerender } = setup();
    await waitFor(() => expect(result.current.jointTargetsReason).toBe(""));
    act(() => result.current.setArmed(true));
    for (const duration of [NaN, Infinity, 0, -1, 2147483648])
      await act(async () => result.current.executeJoints({ joint1: .1 }, duration));
    for (const targets of [{}, { bad: .1 }, { joint1: NaN }] as Record<string, number>[])
      await act(async () => result.current.executeJoints(targets, 5));
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(0);
    request.mockImplementation(async (m) => ({ op: m.op, available: true, joint_rotation_supported: true }));
    rerender({ connected: true, profile: "legacy", block: "" });
    await waitFor(() => expect(result.current.jointTargetsReason).toContain("更新 Bridge"));
    act(() => result.current.setArmed(true));
    await act(async () => result.current.executeJoints({ joint1: .1 }, 5));
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(0);
  });

  it("sends an explicit single-joint goal through the same safety, lock and cancellation lifecycle", async () => {
    const { result, request, emit } = setup();
    await waitFor(() => expect(result.current.jointRotationReason).toBe(""));
    await act(async () => result.current.executeJoint("joint2", .3));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
    act(() => result.current.setArmed(true));
    await act(async () => result.current.executeJoint("bad", .3));
    await act(async () => result.current.executeJoint("joint2", NaN));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
    await act(async () => Promise.all([result.current.executeJoint("joint2", .3), result.current.execute(point)]));
    const moves = request.mock.calls.filter(([m]) => m.op === "position_move");
    expect(moves).toHaveLength(1);
    expect(moves[0][0]).toMatchObject({ joint_name: "joint2", joint_position: .3, confirmation: "ARMED", home: false });
    expect(moves[0][0].positions).toBeUndefined();
    expect(result.current.busy).toBe(true);
    await act(async () => result.current.cancel());
    expect(result.current.busy).toBe(true);
    emit({ op: "position_motion", command_id: moves[0][0].command_id, motion_phase: "canceled" });
    expect(result.current.busy).toBe(false);
  });
  it("fails closed when an older Bridge does not advertise joint rotation", async () => {
    const { result, request, rerender } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    request.mockImplementation(async (m) => ({ op: m.op, available: true }));
    rerender({ connected: true, profile: "old-bridge", block: "" });
    await waitFor(() => expect(result.current.jointRotationReason).toContain("更新 Bridge"));
    act(() => result.current.setArmed(true));
    await act(async () => result.current.executeJoint("joint2", .3));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
  });
  it("does not submit either kind of move while another session owns motion", async () => {
    const { result, request, rerender } = setup();
    request.mockImplementation(async (m) => ({ op: m.op, available: true, busy: true, joint_rotation_supported: true }));
    rerender({ connected: true, profile: "external-motion", block: "" });
    await waitFor(() => expect(result.current.busy).toBe(true));
    act(() => result.current.setArmed(true));
    await act(async () => { await result.current.executeJoint("joint2", .3); await result.current.execute(point); });
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
  });
  it("requires safety unlock and blocks unavailable trajectory control", async () => {
    const { result, request, rerender } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    await act(async () => result.current.execute(point));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
    expect(result.current.state.message).toContain("安全");
    act(() => result.current.setArmed(true));
    rerender({ connected: true, profile: "jetson", block: "请先激活轨迹控制" });
    await act(async () => result.current.execute(point));
    expect(request.mock.calls.some(([m]) => m.op === "position_move")).toBe(false);
  });
  it("sends a snapshot once and never treats ACK as arrival", async () => {
    const { result, request, emit } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    await act(async () => { await Promise.all([result.current.execute(point), result.current.execute(point)]); });
    const moves = request.mock.calls.filter(([m]) => m.op === "position_move");
    expect(moves).toHaveLength(1);
    expect(moves[0][0]).toMatchObject({ positions: point.positions, confirmation: "ARMED", home: false });
    expect(result.current.busy).toBe(true);
    expect(result.current.state.phase).not.toBe("succeeded");
    const command_id = moves[0][0].command_id;
    emit({ op: "position_motion", command_id: "other", motion_phase: "succeeded" });
    expect(result.current.busy).toBe(true);
    emit({ op: "position_motion", command_id, motion_phase: "executing", label: "取料", message: "执行中", recommended_duration_s: 2.5 });
    expect(result.current.state.phase).toBe("executing");
    expect(result.current.state.recommendedDuration).toBe(2.5);
    emit({ op: "position_motion", command_id, motion_phase: "succeeded", message: "实际到位" });
    expect(result.current.busy).toBe(false);
    expect(result.current.state.message).toBe("实际到位");
  });
  it("resolves HOME on the server and cancellation ACK does not mean stopped", async () => {
    const { result, request, emit } = setup();
    await waitFor(() => expect(result.current.homePositions).toHaveLength(6));
    act(() => result.current.setArmed(true));
    await act(async () => result.current.execute("home"));
    const move = request.mock.calls.find(([m]) => m.op === "position_move")![0];
    expect(move.home).toBe(true); expect(move.positions).toBeUndefined();
    await act(async () => result.current.cancel("user"));
    expect(request).toHaveBeenCalledWith({ op: "position_cancel", command_id: move.command_id, user_cancel: true }, 5000);
    expect(result.current.busy).toBe(true);
    expect(result.current.state.phase).toBe("canceling");
    emit({ op: "position_motion", command_id: move.command_id, motion_phase: "canceled", message: "已停稳" });
    expect(result.current.busy).toBe(false);
    await act(async () => result.current.execute("home"));
    expect(result.current.state.commandId).not.toBe(move.command_id);
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(2);
  });
  it("keeps safety and uncertain stops on the protective cancel path", async () => {
    const { result, request, emit } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    await act(async () => result.current.execute(point));
    const id = result.current.state.commandId;
    await act(async () => result.current.cancel());
    emit({ op: "position_motion", command_id: id, motion_phase: "stop_failed" });
    await act(async () => result.current.cancel("user"));
    const cancels = request.mock.calls.filter(([m]) => m.op === "position_cancel");
    expect(cancels).toHaveLength(2);
    for (const [message] of cancels) expect(message).toEqual({ op: "position_cancel", command_id: id });
    expect(result.current.busy).toBe(true);
  });
  it("unlocks an explicit rejection but keeps uncertain acceptance locked", async () => {
    const { result, request } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    request.mockImplementation(async (m) => m.op === "position_move" ? { op: "position_move_ack", accepted: false, command_id: m.command_id, message: "硬件故障" } : { op: m.op, available: true });
    await act(async () => result.current.execute(point));
    expect(result.current.state).toMatchObject({ phase: "failed", message: "硬件故障" });
    expect(result.current.busy).toBe(false);
    request.mockImplementation(async (m) => {
      if (m.op === "position_move") throw new Error("请求超时");
      return { op: m.op, available: false, busy: true };
    });
    await act(async () => result.current.execute(point));
    expect(result.current.state.phase).toBe("stop_failed");
    expect(result.current.busy).toBe(true);
    expect(request.mock.calls.filter(([m]) => m.op === "position_move")).toHaveLength(2);
  });
  it("clears the unlock and rejects late acknowledgements on a new connection", async () => {
    const { result, request, rerender, emit } = setup();
    await waitFor(() => expect(result.current.reason).toBe(""));
    act(() => result.current.setArmed(true));
    let resolve: (m: BridgeEnvelope) => void = () => {};
    request.mockImplementation(async (m) => m.op === "position_move" ? new Promise((r) => { resolve = r; }) : { op: m.op, available: true });
    let running: Promise<void>;
    act(() => { running = result.current.execute(point); });
    const id = request.mock.calls.find(([m]) => m.op === "position_move")![0].command_id;
    rerender({ connected: true, profile: "other-host", block: "" });
    await act(async () => { resolve({ op: "position_move_ack" }); await running!; });
    emit({ op: "position_motion", command_id: id, motion_phase: "succeeded" });
    expect(result.current.state.phase).toBe("idle");
    expect(result.current.armed).toBe(false);
  });
});

it("keeps paginated server audit independently of current command and resets on reconnect", async () => {
  const { result, request, rerender, emit } = setup();
  await waitFor(() => expect(result.current.reason).toBe(""));
  request.mockImplementation(async (m) => ({ op: m.op, available: true, motion_log_session: "epoch1", motion_log_cursor: 8,
    motion_logs: m.motion_log_after === 8 ? [] : [{ seq: 8, timestamp_ms: 1234, command_id: "external", phase: "health", level: "warn", message: "service slow" }] }));
  rerender({ connected: true, profile: "logs", block: "" });
  await waitFor(() => expect(result.current.logs.some((e) => e.message === "service slow")).toBe(true));
  act(() => result.current.recordLog("tcp", "local preview"));
  emit({ op: "position_motion", command_id: "not-current", motion_phase: "failed", message: "unrelated goal" });
  expect(result.current.state.phase).toBe("idle");
  await waitFor(() => expect(request.mock.calls.some(([m]) => m.motion_log_after === 8 && m.motion_log_session === "epoch1")).toBe(true));
  expect(result.current.logs.filter((e) => e.seq === 8)).toHaveLength(1);
  expect((await terminalOutput("Motion")).match(/service slow/g)).toHaveLength(1);
  expect(result.current.logs.some((e) => e.message === "local preview")).toBe(true);
  const obsoleteRecord = result.current.recordLog;
  rerender({ connected: false, profile: "logs", block: "" });
  await waitFor(() => expect(result.current.logs).toEqual([]));
  rerender({ connected: true, profile: "new-profile", block: "" });
  await waitFor(() => expect(result.current.reason).toBe(""));
  act(() => obsoleteRecord("tcp", "obsolete completion"));
  expect(result.current.logs.some((e) => e.message === "obsolete completion")).toBe(false);
  expect(await terminalOutput("Motion")).not.toContain("obsolete completion");
});

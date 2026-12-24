import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { JogPanel } from "./JogPanel";
import { MotionControlPanel } from "./MotionControlPanel";
import type { PositionMotionControls } from "./positionMotionLogic";
import { jogArmSpeed, jogTarget, jogFresh, jogFinger, parseJogArrival, jogStepValue } from "./jogLogic";
import { parseKinematics } from "./kinematicsLogic";
import type { JogStep } from "./types";
import * as trajectory from "./trajectoryLogic";
import xml from "./testFixtures/rebotarm-kinematics.urdf?raw";

const step: JogStep = { axis: "x", frame: "tool", delta: 0.001, planning_time_s: 2 };
const pose = {
  position: [0.25, 0, 0.1] as [number, number, number],
  orientation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] as [number, number, number, number],
};
const model = parseKinematics(xml),
  names = Array.from({ length: 6 }, (_, i) => "joint" + (i + 1));
const bounds = Array(6).fill("");
const click = (el: HTMLElement) => fireEvent.click(el);
const safety = () => screen.getByRole("checkbox");
const btn = (name: RegExp) => screen.getByRole("button", { name });
function fixture(aiCameraIssue?: string) {
  const executeJog = vi.fn(),
    cancel = vi.fn();
  const motion: PositionMotionControls = {
    logs: [],
    recordLog: vi.fn(),
    reason: "",
    homePositions: [],
    jointRotationReason: "",
    jointTargetsReason: "",
    state: { label: "", phase: "idle", commandId: "", message: "" },
    armed: false,
    busy: false,
    setArmed: vi.fn(),
    execute: vi.fn(),
    executeJoints: vi.fn(),
    executeJoint: vi.fn(),
    executeJog,
    cancel,
    gripper: {
      supported: true,
      available: true,
      lower: 0,
      upper: 0.02,
      position: 0.008,
      fresh: true,
      message: "",
    },
  };
  let at = performance.now(), speed: number | undefined = 0;
  function Panel({ measured = pose, camera = aiCameraIssue }: { measured?: typeof pose; camera?: string }) {
    const [armed, setArmed] = useState(false);
    return (
      <JogPanel
        aiCameraIssue={camera}
        active
        motion={{ ...motion, armed, setArmed }}
        pose={measured}
        model={model}
        jointAt={at}
        armSpeed={speed}
        controllerAt={at}
        tcpLink="gripper_link"
        controller={{ name: "arm", topic: "/arm/joint_trajectory", jointNames: names }}
        jointState={{ name: names, position: [0, 0, 0, 0, 0, 0] }}
      />
    );
  }
  const view = render(<Panel />);
  const refresh = (measured = pose, camera = aiCameraIssue) => view.rerender(<Panel measured={measured} camera={camera} />);
  const feedback = (value: number | undefined, ms = 100, measured = pose) => {
    act(() => vi.advanceTimersByTime(ms));
    at = performance.now();
    speed = value;
    refresh(measured);
  };
  return { motion, executeJog, cancel, refresh, feedback };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});
describe("快速点动", () => {
  it("reads signed six-axis speeds by name, independently of the gripper", () => {
    const sample = { name: ["gripper_finger_left_joint", ...names.slice().reverse()],
      position: Array(7).fill(0), velocity: [1, 0, 0, -.052, 0, .03, 0] };
    expect(jogArmSpeed(sample)).toBe(.052);
    expect(jogArmSpeed({ ...sample, name: ["other", ...names.slice(1), "other2"] })).toBeUndefined();
    expect(jogArmSpeed({ ...sample, name: ["joint1", ...names] })).toBeUndefined();
    expect(jogArmSpeed({ ...sample, velocity: [0] })).toBeUndefined();
    expect(jogArmSpeed({ ...sample, velocity: [0, NaN, 0, 0, 0, 0, 0] })).toBeUndefined();
    expect(jogArmSpeed({ ...sample, position: [0, 0, 0, 0, 0, 0, Infinity] })).toBeUndefined();
  });
  it("keeps an existing AI confirmation during settling and requires a new click on fresh feedback", () => {
    vi.useFakeTimers();
    const { motion, executeJog, feedback, refresh } = fixture("");
    vi.spyOn(trajectory, "planTrajectory").mockReturnValue({
      plan: { positionError: 0, orientationError: 0 } as trajectory.TrajectoryPlan,
    });
    feedback(0);
    feedback(0);
    click(safety());
    motion.busy = true;
    motion.state = { commandId: "one", label: "X+", phase: "executing", message: "", jog: step };
    motion.reason = "机械臂尚未停稳";
    motion.armSettling = true;
    feedback(.2);
    expect(btn(/停止点动/)).toBeEnabled();
    motion.busy = false;
    motion.state = { ...motion.state, phase: "succeeded" };
    feedback(0);
    expect(safety()).toBeChecked();
    expect(btn(/↑ 前/)).toBeDisabled();
    motion.reason = "";
    motion.armSettling = false;
    feedback(.051);
    click(btn(/↑ 前/));
    click(btn(/闭合/));
    expect(executeJog).not.toHaveBeenCalled();
    feedback(.05);
    act(() => vi.advanceTimersByTime(200));
    refresh(); // Redrawing the same feedback cannot establish a stop.
    expect(btn(/↑ 前/)).toBeDisabled();
    feedback(0, 10);
    expect(btn(/↑ 前/)).toBeDisabled();
    feedback(0);
    const latest = { ...pose, position: [.26, 0, .1] as typeof pose.position };
    feedback(0, 100, latest);
    expect(safety()).toBeChecked();
    expect(executeJog).not.toHaveBeenCalled();
    click(btn(/↑ 前/));
    expect(executeJog).toHaveBeenCalledTimes(1);
    expect(executeJog.mock.calls[0][2].position[0]).toBeCloseTo(.261);
  });
  it("blocks an inter-poll speed spike and sample gap without replaying clicks or counting stale samples", () => {
    vi.useFakeTimers();
    const { motion, feedback, refresh, executeJog } = fixture("");
    feedback(0);
    feedback(0);
    click(safety());
    expect(btn(/闭合/)).toBeEnabled();
    feedback(.051);
    expect(btn(/闭合/)).toBeDisabled();
    expect(safety()).toBeChecked();
    feedback(0);
    feedback(0);
    feedback(0);
    expect(btn(/闭合/)).toBeEnabled();
    act(() => vi.advanceTimersByTime(250));
    expect(btn(/闭合/)).toBeDisabled();
    expect(safety()).toBeChecked();
    motion.reason = "机械臂尚未停稳";
    motion.armSettling = true;
    feedback(0);
    motion.reason = "";
    motion.armSettling = false;
    refresh();
    feedback(0);
    feedback(0);
    expect(btn(/闭合/)).toBeDisabled();
    feedback(0);
    expect(btn(/闭合/)).toBeEnabled();
    expect(executeJog).not.toHaveBeenCalled();
  });
  it.each(["camera", "stale", "fault", "invalid", "unsupported", "prolonged"])(
    "revokes AI confirmation when settling also encounters %s", (kind) => {
      vi.useFakeTimers();
      const { motion, feedback, refresh } = fixture("");
      feedback(0);
      feedback(0);
      click(safety());
      motion.reason = "机械臂尚未停稳";
      motion.armSettling = true;
      feedback(0);
      expect(safety()).toBeChecked();
      if (kind === "camera") refresh(pose, "腕部相机画面已过期");
      if (kind === "stale") act(() => vi.advanceTimersByTime(1001));
      if (kind === "fault") {
        motion.reason = "硬件存在故障";
        motion.armSettling = false;
        refresh();
      }
      if (kind === "invalid") feedback(undefined);
      if (kind === "unsupported") { motion.jogReason = "点动不可用"; refresh(); }
      if (kind === "prolonged") for (let i = 0; i < 11; i++) feedback(.07);
      expect(safety()).not.toBeChecked();
      motion.reason = "";
      motion.armSettling = false;
      motion.jogReason = "";
      feedback(0);
      feedback(0);
      feedback(0);
      expect(safety()).not.toBeChecked();
      expect(btn(/↑ 前/)).toBeDisabled();
    },
  );
  it("keeps all AI axes visible and uses the step belonging to the clicked axis", () => {
    vi.useFakeTimers();
    const { executeJog, refresh, feedback } = fixture("");
    feedback(0);
    feedback(0);
    vi.spyOn(trajectory, "planTrajectory").mockReturnValue({
      plan: { positionError: 0, orientationError: 0 } as trajectory.TrajectoryPlan,
    });
    click(within(screen.getByRole("group", {name: "TCP 平移"})).getByText("5"));
    click(within(screen.getByRole("group", {name: "TCP 旋转"})).getByText("10"));
    expect(btn(/Yaw −/)).toBeDisabled();
    expect(btn(/↑ 前/)).toBeDisabled();
    click(safety());
    click(btn(/↑ 前/));
    click(btn(/Yaw −/));
    click(btn(/闭合/));
    expect(executeJog.mock.calls.map(([jog]) => [jog.axis, jog.delta])).toEqual([
      ["x", .005], ["yaw", expect.closeTo(-Math.PI / 18)], ["gripper", -.001],
    ]);
    fireEvent.change(screen.getByLabelText("点动坐标系"), { target: { value: "tool" } });
    expect(safety()).not.toBeChecked();
    click(safety());
    refresh(pose, "腕部相机画面已过期");
    expect(safety()).not.toBeChecked();
    expect(safety()).toBeDisabled();
    refresh();
    expect(btn(/闭合/)).toBeDisabled();
    expect(btn(/Yaw −/)).toBeDisabled();
  });
  it("translates along the selected axes, rotates about TCP, rejects bad steps and checks base bounds", () => {
    expect(jogTarget(pose, step, bounds).position[1]).toBeCloseTo(0.001);
    expect(jogTarget(pose, { ...step, frame: "base" }, bounds).position[0]).toBeCloseTo(0.251);
    const spin = { ...step, axis: "roll" as const, delta: Math.PI / 2 };
    const target = jogTarget(pose, spin, bounds);
    expect(target.position).toEqual(pose.position);
    expect(target.orientation[1]).toBeCloseTo(0.5);
    expect(jogTarget(pose, { ...spin, frame: "base" }, bounds).orientation[1]).toBeCloseTo(-0.5);
    expect(() => jogTarget(pose, step, ["", "", "", "0", "", ""])).toThrow("超出");
    expect(() => jogTarget(pose, step, ["3", "2", "", "", "", ""])).toThrow("无效");
    expect(() => jogFinger(0.02, 0.001, 0, 0.02)).toThrow("标定");
    expect(jogStepValue("180", true)).toBeNull();
    for (const v of ["", "-1", "0", "0.001", "Infinity"]) expect(jogStepValue(v)).toBeNull();
    expect(jogFresh(100, 99)).toBe(false);
    expect(jogFresh(100, 1100)).toBe(false);
  });
  it("requires opt-in, applies independent times and steps without a second confirmation, never repeats", () => {
    vi.useFakeTimers();
    const { executeJog } = fixture();
    const plan = vi
      .spyOn(trajectory, "planTrajectory")
      .mockReturnValue({ plan: { positionError: 0, orientationError: 0 } as trajectory.TrajectoryPlan });
    expect(btn(/↑ 前/)).toBeDisabled();
    click(safety());
    click(within(screen.getByRole("group", { name: "TCP 步长" })).getByText("5"));
    click(screen.getByText(/时间与目标/));
    fireEvent.change(screen.getByLabelText(/规划上限/), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText(/TCP 时长/), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText(/夹爪时长/), { target: { value: "3" } });
    fireEvent.click(btn(/↑ 前/), { detail: 2 });
    expect(executeJog).not.toHaveBeenCalled();
    click(btn(/↑ 前/));
    expect(executeJog).toHaveBeenCalledWith(
      { ...step, frame: "base", delta: 0.005 },
      1.5,
      expect.objectContaining({ position: [0.255, 0, 0.1] }),
    );
    click(btn(/^旋转$/));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "tool" } });
    click(btn(/Yaw \+/));
    expect(executeJog).toHaveBeenLastCalledWith(
      { ...step, axis: "yaw", delta: Math.PI / 180 },
      1.5,
      expect.objectContaining({ position: pose.position }),
    );
    click(within(screen.getByRole("group", { name: "夹爪步长" })).getByText("自定义"));
    expect(btn(/闭合/)).toBeDisabled();
    fireEvent.change(screen.getByLabelText("自定义夹爪步长"), { target: { value: "0.25" } });
    click(btn(/闭合/));
    expect(executeJog).toHaveBeenLastCalledWith(
      { ...step, frame: "base", axis: "gripper", delta: -0.00025 },
      3,
      0.00775,
    );
    plan.mockReturnValue({ error: "IK 未收敛" });
    click(btn(/Pitch −/));
    expect(screen.getByText("IK 未收敛")).toBeVisible();
    expect(executeJog).toHaveBeenCalledTimes(3);
    fireEvent.change(screen.getByLabelText(/规划上限/), { target: { value: "0" } });
    expect(btn(/张开/)).toBeDisabled();
    act(() => vi.advanceTimersByTime(1001));
    expect(safety()).not.toBeChecked();
    expect(btn(/Yaw −/)).toBeDisabled();
  });
  it("uses the latest measured pose for the next click after an MIT jog misses by 7 mm", () => {
    vi.spyOn(trajectory, "planTrajectory")
      .mockReturnValue({ plan: { positionError: 0, orientationError: 0 } as trajectory.TrajectoryPlan });
    const { motion, executeJog, refresh } = fixture();
    click(safety());
    click(within(screen.getByRole("group", { name: "TCP 步长" })).getByText("10"));
    click(btn(/↑ 前/));
    expect(executeJog.mock.calls[0][2].position[0]).toBeCloseTo(.26);
    motion.busy = true;
    motion.state = { commandId: "step", label: "基座 X+10 mm", phase: "verifying", message: "",
      tcpGoal: true, jog: { ...step, delta: .01, frame: "base" } };
    refresh();
    expect(btn(/↑ 前/)).toBeDisabled();
    motion.busy = false;
    motion.state = { ...motion.state, phase: "succeeded",
      tcpArrival: { diagnostic_only: true, position_error_m: .007, position_tolerance_m: .005,
        orientation_error_rad: 0, orientation_tolerance_rad: .02 } };
    refresh({ ...pose, position: [.253, 0, .1] });
    expect(executeJog).toHaveBeenCalledTimes(1);
    click(btn(/↑ 前/));
    expect(executeJog).toHaveBeenCalledTimes(2);
    expect(executeJog.mock.calls[1][2].position[0]).toBeCloseTo(.263, 6);
  });
  it("locks out stale gripper, invalid direction and busy actions, cancels on disarm", () => {
    const { motion, executeJog, cancel, refresh } = fixture();
    click(safety());
    click(within(screen.getByRole("group", { name: "夹爪步长" })).getByText("10"));
    click(btn(/闭合/));
    expect(screen.getByText("夹爪超出标定行程")).toBeVisible();
    expect(executeJog).not.toHaveBeenCalled();
    motion.gripper!.fresh = false;
    refresh();
    expect(btn(/张开/)).toBeDisabled();
    motion.busy = true;
    motion.state = { commandId: "a", label: "X+", phase: "executing", message: "", jog: step };
    refresh();
    expect(btn(/↑ 前/)).toBeDisabled();
    expect(btn(/停止点动/)).toBeEnabled();
    click(safety());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith();
  });
  it("marks the jog stop button and Escape as explicit user cancellations", () => {
    const { motion, cancel, refresh } = fixture();
    motion.busy = true;
    motion.state = { commandId: "a", label: "X+", phase: "executing", message: "", jog: step };
    refresh();
    click(btn(/停止点动/));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(cancel.mock.calls).toEqual([["user"], ["user"]]);
  });
  it("shows signed settled measurements, reports missed steps and rejects unrelated snapshots", () => {
    const sample = { ...step, actual: 0, error: 0.001, tolerance: 0.00025 };
    expect(parseJogArrival(step, { ...sample, delta: -0.001 })).toBeUndefined();
    expect(parseJogArrival(step, { ...sample, error: NaN })).toBeUndefined();
    const info = {
      state: "position" as const,
      commandId: "id123",
      phase: "failed" as const,
      message: "失败",
      label: "X",
      jog: step,
    };
    const view = render(<MotionControlPanel info={{ ...info, jogArrival: sample }} />);
    expect(screen.getByLabelText("运动控制")).toHaveTextContent("目标 1 mm · 实测 0 mm");
    expect(screen.getByText(/未通过核验/)).toBeVisible();
    view.rerender(<MotionControlPanel info={{ ...info, commandId: "id124" }} />);
    expect(screen.getByText(/未取得停稳核验/)).toBeVisible();
    expect(screen.queryByText(/实测 0/)).toBeNull();
  });
});

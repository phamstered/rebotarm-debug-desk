import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TrajectoryDriveControl } from "./TrajectoryDriveControl";
import type { TrajectoryDriveStatus } from "./types";
const actual: TrajectoryDriveStatus = { discovered:true, fresh:true, managed:true, active:true, ready:true,
  drive_mode:"MIT", motor_speed_limit:.2, motion_inhibited:false, hold_for_switch:false, message:"" };
describe("Trajectory drive control", () => {
  it("selects a candidate without a command and switches only after support confirmation", async () => {
    const user = userEvent.setup(), apply = vi.fn();
    render(<TrajectoryDriveControl actual={actual} onApply={apply}/>);
    expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeEnabled();
    await user.selectOptions(screen.getByLabelText("Trajectory 驱动模式"), "POS_VEL");
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByText(/最近读回：MIT/)).not.toBeInTheDocument();
    const speed = screen.getByLabelText("Trajectory 电机速度上限");
    await user.clear(speed); await user.type(speed, "0.3");
    await user.click(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"}));
    expect(screen.getByRole("button", {name:"确认切换驱动"})).toBeDisabled();
    await user.click(screen.getByRole("checkbox", {name:/已支撑机械臂和夹爪/}));
    await user.click(screen.getByRole("button", {name:"确认切换驱动"}));
    expect(apply).toHaveBeenCalledExactlyOnceWith({mode:"POS_VEL",speedLimit:.3});
  });
  it("invalid speed and task changes cannot reuse a confirmed dialog", async () => {
    const user = userEvent.setup(), apply = vi.fn();
    const view = render(<TrajectoryDriveControl onApply={apply}/>);
    await user.selectOptions(screen.getByLabelText("Trajectory 驱动模式"), "POS_VEL");
    await user.clear(screen.getByLabelText("Trajectory 电机速度上限"));
    expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeDisabled();
    await user.type(screen.getByLabelText("Trajectory 电机速度上限"), "0.2");
    await user.click(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"}));
    await user.click(screen.getByRole("checkbox", {name:/已支撑机械臂和夹爪/}));
    view.rerender(<TrajectoryDriveControl onApply={apply} disabledReason="共享任务执行中"/>);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(apply).not.toHaveBeenCalled();
  });
  it("fresh actual readback cannot overwrite an edited candidate and inhibited sessions require recovery", async () => {
    const user = userEvent.setup();
    const view = render(<TrajectoryDriveControl actual={actual} onApply={vi.fn()}/>);
    await user.selectOptions(screen.getByLabelText("Trajectory 驱动模式"), "POS_VEL");
    view.rerender(<TrajectoryDriveControl actual={{...actual, control_epoch:9}} onApply={vi.fn()}/>);
    expect(screen.getByLabelText("Trajectory 驱动模式")).toHaveValue("POS_VEL");
    await user.selectOptions(screen.getByLabelText("Trajectory 驱动模式"), "MIT");
    view.rerender(<TrajectoryDriveControl actual={{...actual, ready:false,motion_inhibited:true}} onApply={vi.fn()}/>);
    expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeDisabled();
    expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toHaveAttribute("title", "控制已中断，请先核验保持并完成恢复");
  });
});


it("allows rebuilding a matching drive when the required controller profile is incomplete", () => {
  render(<TrajectoryDriveControl actual={actual} onApply={vi.fn()}/>);
  expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeEnabled();
});

it("hides POS_VEL speed in MIT, ignores its invalid draft, and preserves the draft on return", async () => {
  const user = userEvent.setup(), apply = vi.fn();
  render(<TrajectoryDriveControl onApply={apply}/>);
  expect(screen.queryByLabelText("Trajectory 电机速度上限")).not.toBeInTheDocument();
  const mode = screen.getByLabelText("Trajectory 驱动模式");
  await user.selectOptions(mode, "POS_VEL");
  await user.clear(screen.getByLabelText("Trajectory 电机速度上限"));
  expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeDisabled();
  await user.selectOptions(mode, "MIT");
  expect(screen.queryByLabelText("Trajectory 电机速度上限")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"}));
  await user.click(screen.getByRole("checkbox", {name:/已支撑机械臂和夹爪/}));
  await user.click(screen.getByRole("button", {name:"确认切换驱动"}));
  expect(apply).toHaveBeenCalledExactlyOnceWith({mode:"MIT",speedLimit:.2});
  await user.selectOptions(mode, "POS_VEL");
  expect(screen.getByLabelText("Trajectory 电机速度上限")).toHaveValue(null);
  expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeDisabled();
});
it("MIT readiness does not depend on the POS_VEL speed readback", () => {
  render(<TrajectoryDriveControl actual={{...actual, motor_speed_limit:undefined}} onApply={vi.fn()}/>);
  expect(screen.getByRole("button", {name:"启动 / 重建 Trajectory…"})).toBeEnabled();
});


it("keeps the action stable across repeated freshness, activity and readiness changes", () => {
  const apply=vi.fn();const view=render(<TrajectoryDriveControl actual={actual} onApply={apply}/>);
  const button=screen.getByRole("button",{name:"启动 / 重建 Trajectory…"});
  for(let i=0;i<30;i++) {
    view.rerender(<TrajectoryDriveControl actual={{...actual,fresh:i%2===0,ready:i%2===0,active:i%2===0}} onApply={apply}/>);
    expect(screen.getByRole("button",{name:"启动 / 重建 Trajectory…"})).toBe(button);
    expect(button).toBeEnabled();
  }
  expect(apply).not.toHaveBeenCalled();
  for(const fresh of [true,false,true,false]) {
    view.rerender(<TrajectoryDriveControl actual={{...actual,fresh,motion_inhibited:true}} onApply={apply}/>);
    expect(button).toBeDisabled();
  }
});

it("rebuilding an already ready profile still needs explicit support confirmation", async () => {
  const user=userEvent.setup(),apply=vi.fn();
  render(<TrajectoryDriveControl actual={actual} onApply={apply}/>);
  await user.click(screen.getByRole("button",{name:"启动 / 重建 Trajectory…"}));
  expect(screen.getByRole("button",{name:"确认切换驱动"})).toBeDisabled();
  expect(apply).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox",{name:/已支撑机械臂和夹爪/}));
  await user.click(screen.getByRole("button",{name:"确认切换驱动"}));
  expect(apply).toHaveBeenCalledExactlyOnceWith({mode:"MIT",speedLimit:.2});
});

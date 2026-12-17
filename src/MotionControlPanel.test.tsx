import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MotionControlPanel } from "./MotionControlPanel";
import type { MotionArrivalError } from "./types";

const tcpArrival = { position_error_m: .0140107769, orientation_error_rad: .0191689022,
  position_tolerance_m: .005, orientation_tolerance_rad: .02 };
function row(i: number, target: number, actual: number): MotionArrivalError {
  return { joint_name: "joint" + i, unit: "rad", position_error: actual - target, target, actual,
    position_tolerance: .02, velocity: 0, velocity_tolerance: .03 };
}
const result = { state: "position", tcpGoal: true, phase: "failed", label: "TCP 位姿目标",
  message: "未满足 TCP 位姿精度，已确认停稳", tcpArrival,
  arrivalErrors: [row(1, -.068, -.0521), row(2, -.3841, -.3717), row(3, -.61348, -.57279),
    row(4, .199, .1837), row(5, -.0137, -.0086), row(6, .0054, .0055)],
} as const;

describe("MotionControlPanel", () => {
  it("reports a settled MIT TCP miss as a diagnostic without claiming arrival or masking failure", () => {
    const settled = { ...result, phase: "succeeded" as const, message: "已执行",
      tcpArrival: { ...tcpArrival, diagnostic_only: true }, arrivalErrors: [...result.arrivalErrors] };
    const view = render(<MotionControlPanel info={settled} />);
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent("MIT 已停稳 · 偏差仅诊断");
    expect(panel).toHaveTextContent("位置误差14.01 mm参考 5 mm超限");
    expect(panel).toHaveTextContent("joint3 +0.0407 rad");
    expect(panel).not.toHaveTextContent(/失败|完成|通过|达标/);
    view.rerender(<MotionControlPanel info={{ ...settled, phase: "failed" }} />);
    expect(panel).toHaveTextContent("失败 · 已停稳");
    expect(panel).not.toHaveTextContent("仅诊断");
  });
  it("keeps a missed MIT jog visible without reporting it as a failed or verified step", () => {
    const jog = { axis: "x", frame: "base", delta: .01, planning_time_s: 2 } as const;
    const info = { ...result, label: "基座 X+10 mm", phase: "succeeded" as const, jog,
      message: "已执行", arrivalErrors: [], tcpArrival: { ...tcpArrival, diagnostic_only: true },
      jogArrival: { ...jog, actual: .003, error: .007, tolerance: .0025 } };
    const view = render(<MotionControlPanel info={info} />);
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent("MIT 已停稳 · 偏差仅诊断");
    expect(panel).toHaveTextContent("目标 10 mm · 实测 3 mm");
    expect(panel).toHaveTextContent("增量误差 7 / 参考 2.5 mm · 超限");
    expect(panel).not.toHaveTextContent(/失败|完成|核验通过|未通过核验/);
    view.rerender(<MotionControlPanel info={{ ...info, tcpArrival }} />);
    expect(panel).toHaveTextContent("未通过核验");
    expect(panel).not.toHaveTextContent("仅诊断");
  });
  it("shows TCP checks, highlights the largest signed arm error, and expands all six measurements", () => {
    const gripper = { ...row(7, 0, .2), joint_name: "gripper_finger_left_joint", unit: "m" as const };
    const { rerender } = render(<MotionControlPanel info={{ ...result, arrivalErrors: [...result.arrivalErrors, gripper] }} />);
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent("失败 · 已停稳");
    expect(panel).toHaveTextContent(/位置误差14.01 mm限 5 mm超限/);
    expect(panel).toHaveTextContent(/姿态误差0.01917 rad限 0.02 rad达标/);
    const summary = screen.getByText(/最大偏差/);
    expect(summary).toHaveTextContent("joint3 +0.0407 rad");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(summary);
    const table = screen.getByRole("table", { name: "关节位置误差" });
    expect(within(table).getAllByRole("rowheader")).toHaveLength(6);
    const worst = within(table).getByRole("rowheader", { name: "joint3" }).closest("tr")!;
    expect(within(worst).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["-0.6135", "-0.5728", "+0.0407"]);
    expect(table).toHaveTextContent("-0.0153");
    expect(screen.getByText(result.message)).toBeVisible();
    rerender(<MotionControlPanel info={{ ...result, commandId: "next", arrivalErrors: [row(2, 0, -.047), row(4, .2, .238)] }} />);
    expect(panel).toHaveTextContent("joint2 -0.0470 rad");
    expect(screen.getByText(/最大偏差/).closest("details")).not.toHaveAttribute("open");
  });
  it("compares full precision to the reported limits and keeps the Bridge result independent", () => {
    render(<MotionControlPanel info={{ ...result, arrivalErrors: [], tcpArrival: {
      ...tcpArrival, position_error_m: .006, position_tolerance_m: .006, orientation_error_rad: .0200001,
    } }} />);
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent("位置误差6.00 mm限 6 mm达标");
    expect(panel).toHaveTextContent(/姿态误差>\s*0.02 rad限 0.02 rad超限/);
    expect(panel).toHaveTextContent("未提供关节偏差");
    expect(panel).toHaveTextContent("失败 · 已停稳");
  });
  it("keeps the original message without ranking unconfirmed legacy targets or implying arrival during a stop", () => {
    const { rerender } = render(<MotionControlPanel info={{ ...result, tcpArrival: undefined, arrivalErrors: [...result.arrivalErrors] }} />);
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent(result.message);
    expect(panel).not.toHaveTextContent(/最大偏差|joint3|mm/);
    rerender(<MotionControlPanel info={{ ...result, arrivalErrors: [...result.arrivalErrors], phase: "stop_failed", message: "停止尚未确认" }} />);
    expect(panel).toHaveTextContent("停止尚未确认");
    expect(panel).not.toHaveTextContent(/最大偏差|已停稳|位置误差/);
  });
  it("shows an empty motion state", () => {
    render(<MotionControlPanel info={{ state: "idle" }} />);
    expect(screen.getByRole("region", { name: "运动控制" })).toHaveTextContent("无运动");
  });

  it("shows settled command error in the panel", () => {
    render(
      <MotionControlPanel
        info={{
          state: "settled",
          label: "取料位",
          outcome: "done",
          maxAbsJointRad: 0.004,
          tcpPositionMm: 1.2,
          tcpOrientationDeg: 0.4,
          perJoint: [{ name: "joint1", deltaRad: 0.004 }],
        }}
      />,
    );
    const panel = screen.getByRole("region", { name: "运动控制" });
    expect(panel).toHaveTextContent("取料位");
    expect(panel).toHaveTextContent("0.004 rad");
    expect(panel).toHaveTextContent("1.2 mm");
    expect(panel).toHaveTextContent("0.4°");
  });
  it("keeps MoveIt motion visible when returning from the positions tab", () => {
    render(<MotionControlPanel info={{ state: "position", label: "取料位", phase: "executing", message: "MoveIt 正在执行" }} />);
    expect(screen.getByRole("region", { name: "运动控制" })).toHaveTextContent("MoveIt 正在执行");
    expect(screen.queryByText("无运动")).not.toBeInTheDocument();
  });

});

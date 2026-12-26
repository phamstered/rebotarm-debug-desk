import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IdentificationLivePlot } from "./IdentificationLivePlot";
import type { IdentificationSample } from "./identificationFitLogic";

function sample(timeS: number, torque: number): IdentificationSample {
  return { timeS, position: Array(6).fill(0), velocity: [0, -.125, 0, 0, 0, 0],
    effort: [0, torque, 0, 0, 0, 0], gravity: [0, .9, 0, 0, 0, 0] };
}

describe("IdentificationLivePlot", () => {
  it("plots measured and modeled gravity against source time and clears the last reading on interruption", () => {
    const rows = [sample(100, .5), sample(101, .6), sample(104, 1.25)];
    const { rerender } = render(<IdentificationLivePlot samples={rows} axis={1} kind="gravity" />);
    const plot = screen.getByRole("img", { name: "J2 本轮力矩随时间变化" });
    expect(plot).toHaveTextContent("重力模型");
    const curves = plot.querySelectorAll("polyline");
    expect(curves).toHaveLength(2);
    const [first, middle, last] = curves[0].getAttribute("points")!.split(" ").map(p => Number(p.split(",")[0]));
    expect((middle - first) / (last - first)).toBeCloseTo(.25);
    expect(screen.getByText("1.250").parentElement).toHaveTextContent("实测力矩 1.250 N·m");
    expect(screen.getByText("-0.125").parentElement).toHaveTextContent("速度 -0.125 rad/s");

    rerender(<IdentificationLivePlot samples={[]} axis={1} kind="gravity" />);
    expect(screen.getByText("暂无本轮数据")).toBeVisible();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByText("1.250")).not.toBeInTheDocument();
  });

  it("omits an incomplete gravity model without dropping measured feedback", () => {
    const rows = [sample(100, .5), { ...sample(101, .8), gravity: undefined }];
    render(<IdentificationLivePlot samples={rows} axis={1} kind="gravity" />);
    const plot = screen.getByRole("img");
    expect(plot.querySelectorAll("polyline")).toHaveLength(1);
    expect(plot).not.toHaveTextContent("重力模型");
    expect(screen.getByText("0.800")).toBeVisible();
  });

  it("shows only measured torque for friction, including a single frame and a constant trace", () => {
    const rows = [sample(100, 0), sample(101, 0)];
    const { rerender } = render(<IdentificationLivePlot samples={rows.slice(0, 1)} axis={1} kind="friction" />);
    const plot = screen.getByRole("img");
    expect(plot.querySelectorAll("circle")).toHaveLength(1);
    expect(plot.outerHTML).not.toMatch(/NaN|Infinity/);
    rerender(<IdentificationLivePlot samples={rows} axis={1} kind="friction" />);
    expect(plot.querySelectorAll("polyline")).toHaveLength(1);
    expect(plot.outerHTML).not.toMatch(/NaN|Infinity|重力模型/);
  });
});

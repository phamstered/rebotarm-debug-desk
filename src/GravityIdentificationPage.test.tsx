import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GravityIdentificationPage } from "./GravityIdentificationPage";
import type { BridgeEnvelope } from "./types";
import { ARM_JOINT_NAMES } from "./positionLogic";
import { encodeSamples, exampleSamples } from "./identificationDataLogic";

const mock = vi.hoisted(() => ({ invoke: vi.fn(), native: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));
vi.mock("./nativeWorkspaceLogic", async (original) => ({
  ...(await original<object>()),
  nativeDesktop: () => mock.native,
}));
vi.mock("./terminalLogLogic", async (original) => ({ ...(await original<object>()), useTerminalMessage: vi.fn() }));
function fixture() {
  const listeners = new Set<(message: BridgeEnvelope) => void>();
  const request = vi.fn();
  const bridge = {
    request,
    onMessage(listener: (message: BridgeEnvelope) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as never;
  function emit(event: BridgeEnvelope) {
    act(() => listeners.forEach((listener) => listener(event)));
  }
  function sample(index: number) {
    const row = example[index];
    const millis = Math.round(row.timeS * 1000);
    emit({
      op: "topic_message",
      topic: "/stm32/joint_states",
      data: {
        ...row,
        velocity: index === 0 ? Array(6).fill(0) : row.velocity,
        name: ARM_JOINT_NAMES,
        header: { stamp: { sec: 100 + Math.floor(millis / 1000), nanosec: (millis % 1000) * 1e6 } },
      },
    });
  }
  return { bridge, emit, request, sample };
}
const example = exampleSamples("friction");
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
beforeEach(() => {
  mock.native = false;
  mock.invoke.mockReset();
});

it("separates measured pairing, a weak viscous term and the frame cap on an offline replay", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const rows = [0.08, -0.08, 0.16, -0.16].flatMap((speed, pass) =>
    Array.from({ length: 91 }, (_, i) => ({
      timeS: (91 * pass + i) / 50,
      position: [(speed * (i - 45)) / 50, 0, 0, 0, 0, 0],
      velocity: [speed, 0, 0, i % 7 === 0 ? -0.022 : 0, 0, 0],
      effort: [Math.sign(speed) * (0.8 + (i % 2 ? 0.06 : -0.06)) + 0.1 * speed, 0, 0, 0, 0, 0],
    })),
  );
  const f = { name: "sweep.json", size: 100, text: async () => encodeSamples(rows) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [f] } });
  fireEvent.click(await screen.findByRole("button", { name: "查看已拟合的 J1" }));
  const stats = screen.getByRole("group", { name: "实测配对统计" });
  expect(stats).toHaveTextContent(/时间窗复核.*正向 \d+ 帧.*反向 \d+ 帧.*初配 \d+ 对.*保留 \d+ 对/);
  expect(stats).toHaveTextContent("请勿直接用于补偿");
  expect(screen.getByRole("group", { name: "分速率实测力矩" })).toBeVisible();
  expect(screen.getByRole("img", { name: "实测点和拟合直线" }).querySelector("line")).not.toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(/J1 · \d+ 对 · 黏性待复核/);
  expect(screen.getByText(/上限 8,?000/)).toBeVisible();
  expect(button("导出样本")).toBeEnabled();
  expect(button("自动任务")).toBeDisabled();
  click("J2");
  expect(screen.getByText("未形成有效配对")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("J2 · 0 对");
  expect(screen.queryByRole("group", { name: "分速率实测力矩" })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("opens imported three-speed samples on the measured axis without changing the motion profile", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const metadata = { axis: 5, profile: "triple_both", startUrad: -43100 } as const;
  const file = { name: "J6.json", size: 100, text: async () => encodeSamples(example.slice(0, 15), metadata) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [file] } });
  await waitFor(() => expect(button("J6")).toHaveAttribute("aria-pressed", "true"));
  expect(button("只读采样与复算")).toHaveAttribute("aria-pressed", "true");
  expect(button("自动任务")).toBeDisabled();
  expect(screen.queryByLabelText("本次连接的三档记录")).toBeNull();
  expect(screen.getAllByText(/记录时长与三档行程不符/)[0]).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

it("exposes measured torque on the sampled axis without authorizing a rejected model or motion", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  click("摩擦力辨识");
  const rows = [0.078, -0.078, 0.153, -0.153].flatMap((speed, pass) =>
    Array.from({ length: 51 }, (_, i) => ({
      timeS: (51 * pass + i) / 50,
      position: [(speed * (i - 25)) / 50, 0, 0, 0, 0, 0],
      velocity: [speed, 0, 0, 0, 0, 0],
      effort: [2 + Math.sign(speed) * (pass < 2 ? 1.3785 : 1.3398), 0, 0, 0, 0, 0],
    })),
  );
  const f = { name: "J1.json", size: 100, text: async () => encodeSamples(rows) };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [f] } });
  const other = await screen.findByRole("button", { name: "查看 J1 的实测配对" });
  expect(button("J2")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(other);
  const bands = screen.getByRole("group", { name: "分速率实测力矩" });
  expect(bands).toHaveTextContent(/0.0780 rad\/s.*1.3785 N·m.*0.1530 rad\/s.*1.3398 N·m/);
  expect(screen.getByRole("status")).toHaveTextContent(/J1 · \d+ 对 · 模型不适用/);
  expect(screen.getByRole("group", { name: "实测配对统计" })).toHaveTextContent(/未生成参数.*阻力随速率升高而下降/);
  const plot = screen.getByRole("img", { name: "实测配对点" });
  expect(plot.querySelectorAll("circle").length).toBeGreaterThan(6);
  expect(plot.querySelector("line")).toBeNull();
  expect(screen.queryByText("━ 拟合")).toBeNull();
  expect(button("导出诊断报告")).toBeDisabled();
  expect(button("导出样本")).toBeEnabled();
  expect(button("自动任务")).toBeDisabled();
  click("清空");
  expect(screen.queryByRole("group", { name: "分速率实测力矩" })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("keeps both offline demonstrations local, uses a joint matrix and has no path to motion", () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  expect(screen.queryByRole("button", { name: "自动重力任务" })).toBeNull();
  click("载入示例");
  expect(screen.getByText(/12 个静稳姿态/)).toBeVisible();
  expect(screen.getByText(/10 个重力基础参数/)).toBeVisible();
  expect(screen.queryByText("比例")).toBeNull();
  expect(screen.queryByText("偏置")).toBeNull();
  expect(button("自动任务")).toBeDisabled();
  expect(button("导出诊断报告")).toBeEnabled();
  click("摩擦力辨识");
  click("载入示例");
  click("J5");
  expect(screen.getByRole("status")).toHaveTextContent("J5");
  expect(screen.getByRole("img", { name: "实测点和拟合直线" })).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

it("records actual source frames without motion, labels an empty pass and fences a disconnected session", async () => {
  const { bridge, request, sample } = fixture();
  const view = render(<GravityIdentificationPage bridge={bridge} connected />);
  click("摩擦力辨识");
  click("只读采样与复算");
  sample(0);
  await waitFor(() => expect(button("开始只读采样")).toBeEnabled());
  click("开始只读采样");
  for (let i = 1; i < 40; i++) sample(i);
  click("停止并拟合");
  expect(screen.getByText("39")).toBeVisible();
  expect(button("导出样本")).toBeEnabled();
  click("开始只读采样");
  click("停止并拟合");
  expect(screen.getByText(/上次 · 在线记录/)).toBeVisible();
  expect(button("导出诊断报告")).toBeDisabled();
  view.rerender(<GravityIdentificationPage bridge={bridge} connected={false} />);
  expect(button("导出样本")).toBeDisabled();
  expect(request).not.toHaveBeenCalled();
});

it("discards a passive capture when playback blocks live feedback", async () => {
  const { bridge, request, sample } = fixture();
  const view = render(<GravityIdentificationPage bridge={bridge} connected />);
  click("摩擦力辨识");
  click("只读采样与复算");
  sample(0);
  await waitFor(() => expect(button("开始只读采样")).toBeEnabled());
  click("开始只读采样");
  sample(1);
  view.rerender(<GravityIdentificationPage bridge={bridge} connected liveBlocked="正在回放" />);
  expect(await screen.findByText(/已丢弃中断的样本/)).toBeVisible();
  expect(button("导出样本")).toBeDisabled();
  expect(request).not.toHaveBeenCalled();
});

it("presents old gravity reports as history and never enables export as a new model", async () => {
  const { bridge, request } = fixture();
  render(<GravityIdentificationPage bridge={bridge} connected={false} />);
  const file = {
    name: "v1.json",
    size: 500,
    text: async () =>
      JSON.stringify({
        schema: "rebotarm.identification.v1",
        kind: "gravity",
        joints: ARM_JOINT_NAMES.map((name) => ({ name, scale: 1, bias_nm: 0.1 })),
      }),
  };
  fireEvent.change(screen.getByLabelText("样本文件"), { target: { files: [file] } });
  expect(await screen.findByText("历史报告 · 只读")).toBeVisible();
  expect(button("导出诊断报告")).toBeDisabled();
  expect(request).not.toHaveBeenCalled();
});

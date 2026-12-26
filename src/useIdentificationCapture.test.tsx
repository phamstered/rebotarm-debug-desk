import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useIdentificationCapture } from "./useIdentificationCapture";
import { ARM_JOINT_NAMES } from "./positionLogic";
import type { BridgeEnvelope } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./nativeWorkspaceLogic", async original => ({ ...await original<object>(), nativeDesktop: () => true }));

function fixture() {
  vi.useFakeTimers();
  const urdf = "<robot>" + ARM_JOINT_NAMES.map(name =>
    `<joint name="${name}" type="revolute"><limit lower="-2" upper="2"/></joint>`).join("") + "</robot>";
  let send: (value: BridgeEnvelope) => void;
  let tick = 0;
  const request = vi.fn(async (msg: BridgeEnvelope) =>
    ({ op: "trajectory_command_ack", command_id: msg.command_id, accepted: true }));
  const bridge = { request, onMessage(cb: typeof send) { send = cb; return () => {}; } } as never;
  const { result, rerender } = renderHook((xml: string) =>
    useIdentificationCapture({ bridge, connected: true, topic: "/test", blocked: "", urdf: xml }), { initialProps: urdf });
  const sample = (q = 0, v = 0) => act(() => send({ op: "topic_message", topic: "/test", data: {
    header: { stamp: { sec: 60, nanosec: ++tick * 20000000 } }, name: ARM_JOINT_NAMES,
    position: Array(6).fill(q), velocity: Array(6).fill(v), effort: Array(6).fill(.1),
  } }));
  sample();
  act(() => vi.advanceTimersByTime(150));
  return { result, request, sample, rerender, urdf };
}

describe("identification capture admission", () => {
  afterEach(() => { vi.useRealTimers(); invoke.mockReset(); });
  it("rechecks the latest position, motion, preview and freshness before the next render tick", () => {
    const { result, request, sample } = fixture();
    expect(result.current.positions?.[0]).toBe(0);
    const start = (preview = "-1800000:1800000") =>
      act(() => result.current.start(undefined, "joint1", preview));
    start("-1800000:1799999");
    expect(result.current.notice).toContain("预览已变化");
    sample(1.9);
    expect(result.current.positions?.[0]).toBe(0);
    expect(result.current.latestStationaryPositions()?.[0]).toBe(1.9);
    start();
    expect(result.current.notice).toContain("起点超出");
    sample(0, .03);
    expect(result.current.latestStationaryPositions()).toBeUndefined();
    start();
    sample();
    act(() => vi.advanceTimersByTime(501));
    expect(result.current.latestStationaryPositions()).toBeUndefined();
    start();
    expect(request).not.toHaveBeenCalled();
  });
  it("cancels an active wide sweep when the model changes and waits for stop evidence", async () => {
    const { result, request, sample, rerender, urdf } = fixture();
    await act(async () => result.current.start(undefined, "joint1", "-1800000:1800000"));
    const id = request.mock.calls[0][0].command_id;
    expect(result.current.progress?.phase).toBe("running");
    expect(result.current.maxSamples).toBe(20000);
    sample(.05, .08);
    invoke.mockResolvedValueOnce({ kind: "trajectory", id: 8, command_id: id });
    await act(async () => rerender(urdf.replace('upper="2"', 'upper="1"')));
    expect(invoke).toHaveBeenCalledWith("native_trajectory_cancel", { id: 8, commandId: id });
    expect(result.current.progress?.phase).toBe("awaiting_stop");
    expect(result.current.dataset).toBeNull();
    expect(result.current.notice).toContain("URDF 已变化");
  });
});

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BridgeEnvelope } from "./types";
import { D435iPreview, type AuxCameraState } from "./D435iPreview";
import { D435I_OPTICAL_FRAME, D435I_PREVIEW_TOPIC } from "./imageTopicLogic";

vi.mock("./terminalLogLogic", () => ({ useTerminalMessage: vi.fn() }));

function setup(state: AuxCameraState = "live", request = vi.fn().mockResolvedValue({ op: "subscribed" })) {
  const put = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ putImageData: put } as unknown as CanvasRenderingContext2D);
  let listener!: (msg: BridgeEnvelope) => void;
  const remove = vi.fn();
  const bridge = { request, onMessage: vi.fn(cb => { listener = cb; return remove; }) };
  const view = (value: AuxCameraState) => <D435iPreview bridge={bridge} state={value} />;
  const ui = render(view(state));
  const emit = (message: BridgeEnvelope) => act(() => listener(message));
  return { put, remove, request, emit, ui, view, bridge, current: () => listener,
    canvas: screen.getByLabelText("D435i 实时 RGB") };
}

function frame(n: number, frameId = D435I_OPTICAL_FRAME): BridgeEnvelope {
  return { op: "topic_message", topic: D435I_PREVIEW_TOPIC,
    data: { header: { frame_id: frameId, stamp: { sec: 42, nanosec: n * 1000 } },
      width: 1, height: 1, step: 3, encoding: "rgb8", data_bytes: new Uint8Array([n, 22, 33]) } };
}
const tick = (ms = 20) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ImageData", class { constructor(public data: Uint8ClampedArray) {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("waits for a live external sequence and draws just the latest binary frame per paint", () => {
  const { emit, put, canvas } = setup();
  emit({ ...frame(1), topic: "/cameras/left_arm/wrist/color/image_raw" });
  emit(frame(2));
  emit(frame(2));
  tick();
  expect(put).not.toHaveBeenCalled();
  emit(frame(3));
  emit(frame(4));
  tick();
  expect(put).toHaveBeenCalledTimes(1);
  expect([...put.mock.calls[0][0].data]).toEqual([4, 22, 33, 255]);
  expect(canvas).toBeVisible();
  tick(460);
  emit(frame(4));
  tick(30);
  expect(canvas).not.toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("已过期");
  emit(frame(5));
  tick();
  expect(canvas).toBeVisible();
});

it.each([15, 30])("renders a %i Hz auxiliary stream without a second rate limit", fps => {
  const { emit, put } = setup();
  emit(frame(0)); // First timestamp establishes a live sequence.
  for (let i = 1; i <= fps; i++) {
    tick(Math.round(i * 1000 / fps) - Math.round((i - 1) * 1000 / fps));
    emit(frame(i));
  }
  tick();
  expect(put).toHaveBeenCalledTimes(fps);
  expect(put.mock.calls.at(-1)?.[0].data[0]).toBe(fps);
});

it("rejects a foreign optical frame, old queue, or corrupt RGB then resumes on valid input", () => {
  const { emit, put, canvas } = setup();
  emit(frame(1));
  tick(600);
  emit({ ...frame(2), desktop_received_at_ms: performance.now() - 550 });
  tick();
  expect(put).not.toHaveBeenCalled();
  emit(frame(3, "gemini305_left_wrist_color_optical_frame"));
  tick();
  expect(screen.getByRole("status")).toHaveTextContent("帧不匹配");
  const bad = frame(4);
  emit({ ...bad, data: { ...bad.data as object, data_bytes: new Uint8Array(0) } });
  tick();
  expect(screen.getByRole("status")).toHaveTextContent("解码失败");
  emit(frame(5));
  tick();
  expect(canvas).toBeVisible();
  expect(put).toHaveBeenCalledTimes(1);
});

it("releases just this consumer on pause and discards queued and late frames across sessions", () => {
  const { ui, view, current, emit, canvas, put, remove, request } = setup("paused");
  expect(request).not.toHaveBeenCalled();
  ui.rerender(view("unsupported"));
  expect(request).not.toHaveBeenCalled();
  ui.rerender(view("live"));
  const old = current();
  emit(frame(1));
  emit(frame(2));
  ui.rerender(view("paused"));
  expect(remove).toHaveBeenCalledOnce();
  expect(request).toHaveBeenLastCalledWith({ op:"unsubscribe", topic:D435I_PREVIEW_TOPIC }, 10000, undefined, "ai-aux-d435i");
  ui.rerender(view("live"));
  act(() => old(frame(3)));
  tick();
  expect(put).not.toHaveBeenCalled();
  emit(frame(4));
  emit(frame(5));
  tick();
  expect(canvas).toBeVisible();
  emit({op:"disconnected"});
  expect(canvas).not.toBeVisible();
  emit(frame(6));
  tick();
  ui.unmount();
  expect(put).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
});

it("shows a local diagnostic for no frames or a refused subscription", async () => {
  let reject!: (e: Error) => void;
  const request = vi.fn(() => new Promise((_, fail) => { reject = fail; }));
  const { canvas } = setup("live", request);
  tick(2600);
  expect(screen.getByRole("status")).toHaveTextContent("暂无画面");
  await act(async () => reject(new Error("unavailable")));
  expect(screen.getByRole("status")).toHaveTextContent("订阅失败");
  expect(canvas).not.toBeVisible();
});

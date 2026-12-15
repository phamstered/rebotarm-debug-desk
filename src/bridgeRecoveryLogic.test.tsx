import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeClient } from "./bridge";
import { useBridgeRecovery } from "./bridgeRecoveryLogic";
import { defaultProfile, type BridgeEnvelope } from "./types";
import { terminalPublish } from "./terminalLogLogic";

vi.mock("./terminalLogLogic", () => ({ terminalPublish: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function setup() {
  let emit!: (event: BridgeEnvelope) => void;
  const bridge = {
    onMessage: vi.fn(listener => { emit = listener; return vi.fn(); }),
    connect: vi.fn().mockResolvedValue({ op: "hello" }),
    close: vi.fn(), listTopics: vi.fn().mockResolvedValue([]), send: vi.fn(), request: vi.fn(),
  };
  const options = {
    bridge: bridge as unknown as BridgeClient, port: 52964, profile: defaultProfile,
    main: true, connected: true, reset: vi.fn(), restored: vi.fn(), failed: vi.fn(),
  };
  const hook = renderHook(() => useBridgeRecovery(options));
  const lose = () => emit({ op: "disconnected", message: "Bridge 读取失败：reset" });
  return { bridge, options, emit, lose, hook };
}

it("keeps control up during a preview outage and recovers only once through the actual tunnel", async () => {
  const { bridge, options, emit, lose } = setup();
  act(() => emit({ op: "preview_link", ready: false, message: "图像通道握手中断" }));
  expect(bridge.connect).not.toHaveBeenCalled();
  act(() => { lose(); lose(); });
  await waitFor(() => expect(options.restored).toHaveBeenCalledOnce());
  expect(bridge.connect).toHaveBeenCalledExactlyOnceWith({ ...defaultProfile, localPort: 52964 });
  expect(options.reset).toHaveBeenCalledOnce();
  expect(terminalPublish).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("读取失败：reset") }));
  expect(bridge.request).not.toHaveBeenCalled();
  expect(bridge.send).not.toHaveBeenCalled();
});

it("shows the negotiated preview transport and fallback without resetting control", () => {
  const { bridge, emit, options } = setup();
  for (const transport of ["quic", "lan", "websocket"] as const) {
    const message = { quic: "QUIC RGBD 预览已连接", lan: "内网预览已直连", websocket: "回退到 WebSocket" }[transport];
    act(() => emit({ op: "preview_link", ready: true, transport, message }));
    expect(terminalPublish).toHaveBeenLastCalledWith(expect.objectContaining({ source: "Camera", message }));
  }
  expect(bridge.connect).not.toHaveBeenCalled();
  expect(options.reset).not.toHaveBeenCalled();
});

it("keeps the actual error after a failed reconnect", async () => {
  const { bridge, options, lose } = setup();
  bridge.connect.mockRejectedValue(new Error("forward unavailable"));
  act(lose);
  await waitFor(() => expect(options.failed).toHaveBeenCalledWith(expect.stringMatching(/reset.*forward unavailable/)));
  expect(options.restored).not.toHaveBeenCalled();
});

it("cancelling while discovery is in flight prevents an old success from reconnecting", async () => {
  const { bridge, options, lose, hook } = setup();
  let resolve!: (topics: []) => void;
  bridge.listTopics.mockReturnValue(new Promise<[]>(done => { resolve = done; }));
  act(lose);
  await waitFor(() => expect(bridge.listTopics).toHaveBeenCalledOnce());
  await act(async () => { hook.result.current.cancel(); resolve([]); });
  expect(bridge.close).toHaveBeenCalledOnce();
  expect(options.restored).not.toHaveBeenCalled();
  expect(hook.result.current.recovering).toBe(false);
});

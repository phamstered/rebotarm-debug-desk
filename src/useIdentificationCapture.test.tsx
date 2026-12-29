import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useIdentificationCapture } from "./useIdentificationCapture";
import { poseEvent, start, xml } from "./test/identificationPeer";
import type { BridgeEnvelope } from "./types";

function fixture() {
  vi.useFakeTimers();
  let send: (row: BridgeEnvelope) => void;
  const request = vi.fn();
  const bridge = {
    request,
    onMessage(cb: typeof send) {
      send = cb;
      return () => {};
    },
  } as never;
  const props = { bridge, connected: true, topic: "/stm32/joint_states", blocked: "", urdf: xml, connectionKey: "a" };
  const { result, rerender } = renderHook(useIdentificationCapture, { initialProps: props });
  function sample(n: number, position = start, speed = 0) {
    act(() => send(poseEvent(n, position, speed)));
  }
  sample(1);
  act(() => vi.advanceTimersByTime(100));
  return { result, request, props, rerender, sample };
}
describe("passive identification capture", () => {
  afterEach(() => vi.useRealTimers());
  it("uses the latest stationary source between renders, rejects reordered and frozen source stamps", () => {
    const { result, sample, request } = fixture();
    const q = start.map((v) => v + 0.03);
    sample(2, q);
    expect(result.current.positions).toEqual(start);
    expect(result.current.latestStationaryPositions()).toEqual(q);
    sample(3, q, 0.03);
    expect(result.current.latestStationaryPositions()).toBeUndefined();
    sample(4);
    act(() => vi.advanceTimersByTime(501));
    sample(4);
    expect(result.current.latestStationaryPositions()).toBeUndefined();
    sample(3);
    expect(result.current.feedback).toContain("倒退");
    act(() => result.current.start());
    expect(result.current.progress).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
  it("never publishes and deduplicates live samples", () => {
    const { result, sample, request } = fixture();
    act(() => result.current.start((q) => q));
    for (let n = 2; n <= 24; n++) {
      sample(n);
      sample(n);
    }
    act(() => result.current.stop());
    expect(result.current.dataset?.samples).toHaveLength(23);
    expect(result.current.dataset?.samples[0].gravity).toEqual(start);
    expect(request).not.toHaveBeenCalled();
  });
  it.each(["blocked", "urdf", "connectionKey", "connected", "topic"] as const)(
    "discards a partial run after changes to %s",
    (key) => {
      const { result, rerender, sample, props, request } = fixture();
      act(() => result.current.start());
      sample(2);
      rerender({ ...props, [key]: key === "connected" ? false : "changed" });
      act(() => vi.advanceTimersByTime(100));
      expect(result.current.progress).toBeUndefined();
      expect(result.current.dataset).toBeNull();
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("does not accept a stale import or unlock a second dialog after switching robots", async () => {
    const { result, props, rerender } = fixture();
    type Done = (v: { message: string }) => void;
    let old!: Done, latest!: Done;
    act(() => {
      void result.current.fileOperation(
        "import",
        () =>
          new Promise((resolve) => {
            old = resolve;
          }),
      );
    });
    rerender({ ...props, connectionKey: "b" });
    act(() => {
      void result.current.fileOperation(
        "import",
        () =>
          new Promise((resolve) => {
            latest = resolve;
          }),
      );
    });
    await act(async () => old({ message: "first" }));
    expect(result.current.fileTask).toBe("import");
    expect(result.current.notice).not.toContain("first");
    await act(async () => latest({ message: "second" }));
    expect(result.current.fileTask).toBeNull();
    expect(result.current.notice).toBe("second");
  });
});

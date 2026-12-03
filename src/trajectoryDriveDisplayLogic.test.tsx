import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trajectoryDriveFeedback, trajectoryDriveMode, useStableTrajectoryFeedback } from "./trajectoryDriveDisplayLogic";
import type { TrajectoryDriveStatus } from "./types";

const drive: TrajectoryDriveStatus = { discovered: true, managed: true, fresh: true, ready: true,
  active: true, drive_mode: "POS_VEL", motion_inhibited: false, hold_for_switch: false, message: "",
  boot_id: "1", control_epoch: 2, source_id: "3", lease_id: 4 };
afterEach(() => vi.useRealTimers());
describe("trajectory display stability", () => {
  it("expires immediately but clears the warning only after one uninterrupted fresh second", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ actual }) => useStableTrajectoryFeedback(actual), { initialProps: { actual: drive } });
    expect(result.current).toBe(true);
    rerender({ actual: { ...drive, fresh: false, ready: false } });
    expect(result.current).toBe(false);
    for (let i = 0; i < 20; i++) {
      rerender({ actual: drive });
      act(() => vi.advanceTimersByTime(300));
      expect(result.current).toBe(false);
      rerender({ actual: { ...drive, fresh: false, ready: false } });
    }
    rerender({ actual: drive });
    for (let i = 0; i < 9; i++) {
      act(() => vi.advanceTimersByTime(100));
      rerender({ actual: { ...drive, age_ms: i } });
      expect(result.current).toBe(false);
    }
    act(() => vi.advanceTimersByTime(100));
    expect(result.current).toBe(true);
    expect(drive.fresh).toBe(true); // No mutation of admission input.
  });
  it("does not carry recovered feedback across a session or connection change", () => {
    vi.useFakeTimers();
    const { result, rerender, unmount } = renderHook(({ actual, scope }) => useStableTrajectoryFeedback(actual, scope), {
      initialProps: { actual: drive, scope: "connection-1" },
    });
    rerender({ actual: { ...drive, boot_id: "new" }, scope: "connection-1" });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(900));
    rerender({ actual: drive, scope: "connection-2" });
    act(() => vi.advanceTimersByTime(100));
    expect(result.current).toBe(false);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("retains identity without claiming fresh feedback or confirmed physical HOLD", () => {
    expect(trajectoryDriveMode({ ...drive, fresh: false })).toBe("POS_VEL");
    expect(trajectoryDriveMode({ ...drive, drive_mode: "unknown" })).toBe("unknown");
    expect(trajectoryDriveMode(undefined)).toBe("unknown");
    expect(trajectoryDriveFeedback({ ...drive, fresh: false })).toBe("驱动反馈待核验");
    for (const fresh of [true, false]) {
      expect(trajectoryDriveFeedback({ ...drive, fresh, ready: false, motion_inhibited: true }))
        .toBe("控制已中断，需恢复会话");
    }
  });
});

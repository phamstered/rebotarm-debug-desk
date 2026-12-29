import { useEffect, useState } from "react";
import type { TrajectoryDriveStatus } from "./types";

/** Presentation only: expire immediately, require sustained feedback before clearing a warning.
 * Never use this value to admit a motion or extend the underlying 500 ms deadline. */
export function useStableTrajectoryFeedback(actual: TrajectoryDriveStatus | undefined, scope = "") {
  const fresh = actual?.fresh === true;
  const identity = JSON.stringify([scope, actual?.managed, actual?.drive_mode, actual?.identification_busy, actual?.identification_locked, actual?.boot_id,
    actual?.control_epoch, actual?.source_id, actual?.lease_id]);
  const [verified, setVerified] = useState<string | null>(() => fresh ? identity : null);
  useEffect(() => {
    if (!fresh) { setVerified(null); return; }
    if (verified === identity) return;
    const timer = window.setTimeout(() => setVerified(identity), 1000);
    return () => window.clearTimeout(timer);
  }, [fresh, identity, verified]);
  return fresh && verified === identity;
}

/** An expired POS_VEL observation is not evidence of an MIT mode switch. */
export function trajectoryDriveMode(actual?: TrajectoryDriveStatus) {
  if (actual?.managed && ["MIT", "POS_VEL"].includes(actual.drive_mode)) return actual.drive_mode;
  return "unknown";
}

export function trajectoryDriveFeedback(actual?: TrajectoryDriveStatus) {
  if (actual?.motion_inhibited) return "控制已中断，需恢复会话";
  if (!actual?.fresh || trajectoryDriveMode(actual) === "unknown") return "驱动反馈待核验";
  if (actual.hold_for_switch) return "切换保持中";
  return actual.ready ? "驱动已就绪" : "驱动未就绪";
}

/** Controller mode display only. Command admission separately verifies the native receipt. */
export function trajectoryPresetStatus(actual: TrajectoryDriveStatus | undefined, gravityActive: boolean) {
  if (!actual?.discovered || !actual.managed || !actual.fresh) return "unverified";
  if (actual.drive_mode !== "MIT" && actual.drive_mode !== "POS_VEL") return "unverified";
  if (gravityActive !== (actual.drive_mode === "MIT")) return "mismatch";
  return actual.active && actual.ready && !actual.motion_inhibited && !actual.hold_for_switch ? "ready" : "unverified";
}

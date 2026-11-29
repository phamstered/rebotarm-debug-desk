import type { BridgeEnvelope } from "./types";

export const MOTOR_ARRIVAL_POSITION_RAD = 0.01;
export const MOTOR_ARRIVAL_VELOCITY_RAD_S = 0.01;
export const MOTOR_ARRIVAL_DWELL_MS = 300;
const FRESH_MS = 500;
const MAX_SAMPLE_GAP_MS = 200;
// Only absorb double subtraction round-off at the inclusive boundary.
const ROUND_OFF_RAD = 1e-12;
export type ArrivalState = "waiting" | "moving" | "settling" | "arrived";
export type ArrivalFeedback = {
  header?: { stamp?: { sec?: number; nanosec?: number } };
  name?: string[]; position?: number[]; velocity?: number[];
};

function stamp(feedback: ArrivalFeedback | null): bigint | null {
  const s = feedback?.header?.stamp;
  if (!Number.isSafeInteger(s?.sec) || !Number.isSafeInteger(s?.nanosec) || s!.sec! < 0 || s!.nanosec! < 0 || s!.nanosec! >= 1e9) return null;
  const value = BigInt(s!.sec!) * 1_000_000_000n + BigInt(s!.nanosec!);
  return value > 0n ? value : null;
}

export function hasArrivalTarget(command: BridgeEnvelope | null): boolean {
  return !!command && command.mode === 1 && Array.isArray(command.position)
    && Number.isInteger(command.active_joint_mask) && command.active_joint_mask! > 0 && command.active_joint_mask! <= 0xffffffff
    && (command.op === "motor_command_v2" || (command.op === "joint_command" && command.velocity === 0));
}

/** Observes arrival only. It never changes a command, permission or output. */
export class MotorArrivalTracker {
  private watermark: bigint | null = null;
  private lastAt: number | null = null;
  private stable: { at: number; stamp: bigint; count: number } | null = null;
  private state: ArrivalState = "waiting";

  reset(feedback: ArrivalFeedback | null = null) {
    this.watermark = stamp(feedback); this.lastAt = null; this.stable = null; this.state = "waiting";
  }

  read(at: number): ArrivalState {
    if (this.lastAt === null || at - this.lastAt >= FRESH_MS || at < this.lastAt) {
      this.stable = null; this.state = "waiting";
    }
    return this.state;
  }

  observe(command: BridgeEnvelope, feedback: ArrivalFeedback | null, at: number): ArrivalState {
    this.read(at);
    const nextStamp = stamp(feedback);
    if (!hasArrivalTarget(command) || nextStamp === null || (this.watermark !== null && nextStamp < this.watermark)) {
      this.stable = null; this.state = "waiting"; return this.state;
    }
    // Re-renders and duplicate source frames cannot renew freshness or dwell.
    if (nextStamp === this.watermark) return this.state;
    if (this.watermark !== null && nextStamp - this.watermark > BigInt(MAX_SAMPLE_GAP_MS) * 1_000_000n) this.stable = null;
    this.watermark = nextStamp;
    if (this.lastAt === null || at - this.lastAt > MAX_SAMPLE_GAP_MS) this.stable = null;
    this.lastAt = at;
    const positions = command.position as number[];
    let inBand = true;
    for (let axis = 0; axis < 32; axis++) {
      if (!(command.active_joint_mask! & (1 << axis))) continue;
      const name = `joint${axis + 1}`, index = feedback?.name?.indexOf(name) ?? -1;
      const q = feedback?.position?.[index], v = feedback?.velocity?.[index], target = positions[axis];
      if (index < 0 || feedback?.name?.lastIndexOf(name) !== index || !Number.isFinite(q) || !Number.isFinite(v) || !Number.isFinite(target)) {
        this.stable = null; this.state = "waiting"; return this.state;
      }
      if (Math.abs(q! - target) > MOTOR_ARRIVAL_POSITION_RAD + ROUND_OFF_RAD || Math.abs(v!) > MOTOR_ARRIVAL_VELOCITY_RAD_S) inBand = false;
    }
    if (!inBand) { this.stable = null; this.state = "moving"; return this.state; }
    this.stable ??= { at, stamp: nextStamp, count: 0 };
    this.stable.count++;
    this.state = at - this.stable.at >= MOTOR_ARRIVAL_DWELL_MS && nextStamp - this.stable.stamp >= BigInt(MOTOR_ARRIVAL_DWELL_MS) * 1_000_000n && this.stable.count >= 3 ? "arrived" : "settling";
    return this.state;
  }
}

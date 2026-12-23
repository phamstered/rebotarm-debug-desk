import { describe, expect, it } from "vitest";
import { appendMotorModeLog, hardwareFaultEvent, motorAxisNames, motorModeError, MOTOR_MODE_LOG_LIMIT, type MotorModeLogEntry } from "./motorModeLogLogic";

describe("bounded motor diagnostics", () => {
  it("logs a fault on first contact without a new-fault notification, and distinguishes a later different fault", () => {
    expect(hardwareFaultEvent(undefined, { fault_code: 8 })).toMatchObject({
      notify: false, message: expect.stringContaining("fault_code=8 · CAN_TX"),
    });
    expect(hardwareFaultEvent(8, { fault_code: 11, mode: 0, last_command_sequence: 0 })).toMatchObject({
      notify: true, message: expect.stringMatching(/11 · COMMAND_LOSS_LATCHED.*mode=HOLD.*last_command_sequence=0/),
    });
    expect(hardwareFaultEvent(7, { fault_code: 7, last_command_sequence: 45 })).toBeUndefined();
    expect(hardwareFaultEvent(undefined, { fault_code: 0 })).toBeUndefined();
  });
  it("keeps unrecognized codes and omits missing or invalid evidence", () => {
    for (const fault_code of [undefined, NaN, -1, 0.5, 65536]) {
      expect(hardwareFaultEvent(8, { fault_code })).toBeUndefined();
    }
    const event = hardwareFaultEvent(0, { fault_code: 65535, last_command_sequence: -1, active_joint_mask: NaN,
      header: { stamp: { sec: 123, nanosec: 1e9 } } });
    expect(event?.message).toContain("fault_code=65535 · UNKNOWN · 未知 STM32 故障");
    expect(event?.message).not.toMatch(/stamp=|sequence=|mask=|mode=/);
  });
  it("keeps the newest 100 records and bounds untrusted error text", () => {
    let log: MotorModeLogEntry[] = [];
    for (let i = 0; i < 120; i++) log = appendMotorModeLog(log, `event ${i}`, "2026-11-20T01:02:03.004Z");
    expect(log).toHaveLength(MOTOR_MODE_LOG_LIMIT);
    expect(log[0].message).toBe("event 20"); expect(log.at(-1)?.message).toBe("event 119");
    expect(appendMotorModeLog(log, "x".repeat(5000)).at(-1)?.message).toHaveLength(4000);
  });
  it("preserves unknown error codes and distinguishes physical slots from URDF labels", () => {
    expect(motorModeError(999)).toBe("999（未知错误，请保留原始码）");
    expect(motorModeError(3)).toContain("尚未确认关闭输出");
    expect(motorAxisNames(64, ["joint1", "joint2", "joint3", "joint4", "joint5", "joint6", "gripper_finger_left_joint"])).toBe("joint7（gripper_finger_left_joint）");
    expect(motorAxisNames(127).split("、")).toHaveLength(7);
  });
});

import { controllerStatusFresh } from "./controllersInfoLogic";
import type { RosControlStatus, TrajectoryDriveStatus } from "./types";

export const identificationNames = { "gravity-id": "重力辨识 · MIT", "friction-id": "摩擦辨识 · MIT" } as const;
export type IdentificationMode = keyof typeof identificationNames;
export function isIdentification(mode: string | null): mode is IdentificationMode {
  return mode === "gravity-id" || mode === "friction-id";
}

export function identificationPreset(drive?: TrajectoryDriveStatus): IdentificationMode | undefined {
  return drive?.identification === "gravity" ? "gravity-id" :
    drive?.identification === "friction" ? "friction-id" : undefined;
}

// Display and local admission only. Native completion also checks command claims,
// the matching launch receipt and the independent drive identity.
export function identificationControllers(mode: IdentificationMode, status?: RosControlStatus | null, mask = 127) {
  if (!controllerStatusFresh(status)) return false;
  const gravity = mode === "gravity-id";
  const jtc = "joint_trajectory_controller/JointTrajectoryController";
  const group = new Map([
    ["joint_state_broadcaster", "joint_state_broadcaster/JointStateBroadcaster"],
    [gravity ? "gravity_id_arm_controller" : "arm_trajectory_controller", jtc],
    gravity ? ["gravity_identification_controller", "microros_stm32h723_bridge/GravityIdentificationController"] :
      ["gravity_compensation_controller", "microros_stm32h723_bridge/GravityCompensationController"],
  ]);
  if (gravity || mask === 127) group.set(gravity ? "gravity_id_gripper_controller" : "gripper_trajectory_controller", jtc);
  const active = status.controllers.filter(c => c.state === "active");
  const names = new Set(active.map(c => c.name.replace(/^\//, "")));
  if ((gravity && status.controllers.length !== group.size) || active.length !== group.size || names.size !== group.size) return false;
  return active.every(c => group.get(c.name.replace(/^\//, "")) === c.typeName);
}

export function identificationIssue(mode: IdentificationMode, drive?: TrajectoryDriveStatus, status?: RosControlStatus | null) {
  if (identificationPreset(drive) !== mode) return `请先在「控制模式 → 模式预设」启动「${identificationNames[mode]}」`;
  if (drive?.motion_inhibited || drive?.hold_for_switch) return "驱动已中断或锁存保持，请核验并重建控制会话";
  if (!drive?.discovered || !drive.fresh || !drive.ready || !drive.active || !drive.managed ||
      drive.drive_mode !== "MIT" || !(drive.joint_mask === 127 || (mode === "friction-id" && drive.joint_mask === 63))) {
    return "等待受管 MIT 驱动与关节使能核验";
  }
  return identificationControllers(mode, status, drive.joint_mask) ? "" : "等待辨识控制器组合核验";
}

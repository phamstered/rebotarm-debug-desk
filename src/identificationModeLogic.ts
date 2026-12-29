import { controllerStatusFresh } from "./controllersInfoLogic";
import type { RosControlStatus, TrajectoryDriveStatus } from "./types";

export const identificationNames = {
  "gravity-id": "重力辨识 · MIT",
  "gravity-pos-vel-id": "重力辨识 · POS_VEL",
  "friction-id": "摩擦辨识 · MIT",
} as const;
export type IdentificationMode = keyof typeof identificationNames;
export function isIdentification(mode: string | null): mode is IdentificationMode {
  return mode === "gravity-id" || mode === "gravity-pos-vel-id" || mode === "friction-id";
}

export function identificationPreset(drive?: TrajectoryDriveStatus): IdentificationMode | undefined {
  return drive?.identification === "gravity" ? "gravity-id" :
    drive?.identification === "gravity_pos_vel" ? "gravity-pos-vel-id" :
    drive?.identification === "friction" ? "friction-id" : undefined;
}

// Keep unsigned boot/source IDs as decimal strings, even above Number.MAX_SAFE_INTEGER.
export function gravityDriveIdentity(drive?: TrajectoryDriveStatus) {
  const preset = identificationPreset(drive);
  const posVel = preset === "gravity-pos-vel-id";
  if (!drive || (!posVel && preset !== "gravity-id") || drive.drive_mode !== (posVel ? "POS_VEL" : "MIT") ||
      !drive.managed || drive.joint_mask !== 127) return;
  const { boot_id: boot, control_epoch: epoch, source_id: source, lease_id: lease } = drive;
  const id64 = (id?: string) => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
  const id32 = (id?: number) => id !== undefined && Number.isInteger(id) && id > 0 && id <= 0xffffffff;
  if (!id64(boot) || !id32(epoch) || !id64(source) || (posVel ? !id32(lease) : lease !== 0)) return;
  const identity = [boot, epoch, source, lease].join(":");
  return drive.gravity_drive_identity === identity ? identity : undefined;
}

function gravityClaims(name: string, posVel: boolean) {
  if (name === "gravity_id_gripper_controller") return ["gripper_finger_left_joint/position", "gripper_finger_left_joint/velocity"];
  const joints = Array.from({ length: 6 }, (_, i) => "joint" + (i + 1));
  if (name === "gravity_id_arm_controller") return joints.flatMap(j => [j + "/position", j + "/velocity"]);
  if (!posVel && name === "gravity_identification_controller") return joints.map(j => j + "/effort");
  return [];
}

// Display and local admission only. Native completion also checks command claims,
// the matching launch receipt and the independent drive identity.
export function identificationControllers(mode: IdentificationMode, status?: RosControlStatus | null, mask = 127) {
  if (!controllerStatusFresh(status)) return false;
  const gravity = mode !== "friction-id";
  const posVel = mode === "gravity-pos-vel-id";
  const jtc = "joint_trajectory_controller/JointTrajectoryController";
  const group = new Map([
    ["joint_state_broadcaster", "joint_state_broadcaster/JointStateBroadcaster"],
    [gravity ? "gravity_id_arm_controller" : "arm_trajectory_controller", jtc],
    gravity ? ["gravity_identification_controller", posVel ? "microros_stm32h723_bridge/PosVelGravityIdentificationController" :
      "microros_stm32h723_bridge/GravityIdentificationController"] :
      ["gravity_compensation_controller", "microros_stm32h723_bridge/GravityCompensationController"],
  ]);
  if (gravity || mask === 127) group.set(gravity ? "gravity_id_gripper_controller" : "gripper_trajectory_controller", jtc);
  const active = status.controllers.filter(c => c.state === "active");
  const names = new Set(active.map(c => c.name.replace(/^\//, "")));
  if ((gravity && status.controllers.length !== group.size) || active.length !== group.size || names.size !== group.size) return false;
  return active.every(c => {
    const name = c.name.replace(/^\//, "");
    if (group.get(name) !== c.typeName) return false;
    if (!gravity || (!posVel && c.claimedInterfaces === undefined)) return true;
    const claims = gravityClaims(name, posVel);
    return c.claimedInterfaces?.length === claims.length && claims.every(claim => c.claimedInterfaces!.includes(claim));
  });
}

export function identificationIssue(mode: IdentificationMode, drive?: TrajectoryDriveStatus, status?: RosControlStatus | null) {
  if (identificationPreset(drive) !== mode) return `请先在「控制模式 → 模式预设」启动「${identificationNames[mode]}」`;
  if (drive?.motion_inhibited || drive?.hold_for_switch) return "驱动已中断或锁存保持，请核验并重建控制会话";
  const expected = mode === "gravity-pos-vel-id" ? "POS_VEL" : "MIT";
  if (!drive?.discovered || !drive.fresh || !drive.ready || !drive.active || !drive.managed ||
      drive.drive_mode !== expected || !(drive.joint_mask === 127 || (mode === "friction-id" && drive.joint_mask === 63))) {
    return `等待受管 ${expected} 驱动与关节使能核验`;
  }
  if (expected === "POS_VEL" && (!gravityDriveIdentity(drive) ||
      !Number.isFinite(drive.motor_speed_limit) || !(drive.motor_speed_limit! > 0))) {
    return "等待 POS_VEL 七轴会话、租约与电机速度上限核验";
  }
  return identificationControllers(mode, status, drive.joint_mask) ? "" : "等待辨识控制器组合核验";
}

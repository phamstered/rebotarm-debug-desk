//! Typed managed-JTC request and completion proof. Selection is never readback.
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mode { MIT, #[serde(rename = "POS_VEL")] PosVel }
impl Mode {
    pub fn name(self) -> &'static str { match self { Self::MIT => "MIT", Self::PosVel => "POS_VEL" } }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request { pub mode: Mode, pub speed_limit: f64 }
pub fn identification(operation: &str) -> &'static str {
    match operation {
        "gravity-id" => "gravity",
        "gravity-pos-vel-id" => "gravity_pos_vel",
        "friction-id" => "friction",
        _ => "none",
    }
}

/// Correlate a mode transition with the claimed command interfaces, not just
/// the launch profile or a matching drive mode. Ordinary MIT uses the same bus.
pub fn identification_ready(mode: &str, drive: &Value, receipt: &Value, rows: &[Value]) -> bool {
    let target = identification(mode);
    let marker = |value: &Value| value.get("identification").map_or(target == "none", |id| id == target);
    if !marker(drive) || !marker(receipt) { return false; }
    if target == "none" { return true; }
    let pos_vel = target == "gravity_pos_vel";
    let gravity = target == "gravity" || pos_vel;
    let gripper = drive["joint_mask"] == 127;
    let expected_mode = if pos_vel { "POS_VEL" } else { "MIT" };
    if drive["drive_mode"] != expected_mode || (gravity && !gripper) { return false; }
    if pos_vel {
        let identity = format!("{}:{}:{}:{}", drive["boot_id"].as_str().unwrap_or_default(),
            drive["control_epoch"], drive["source_id"].as_str().unwrap_or_default(), drive["lease_id"]);
        if drive["gravity_drive_identity"] != identity { return false; }
    }
    let jtc = "joint_trajectory_controller/JointTrajectoryController";
    let arm = if gravity { "gravity_id_arm_controller" } else { "arm_trajectory_controller" };
    let claw = if gravity { "gravity_id_gripper_controller" } else { "gripper_trajectory_controller" };
    let (sampler, plugin) = if pos_vel {
        ("gravity_identification_controller", "microros_stm32h723_bridge/PosVelGravityIdentificationController")
    } else if gravity {
        ("gravity_identification_controller", "microros_stm32h723_bridge/GravityIdentificationController")
    } else {
        ("gravity_compensation_controller", "microros_stm32h723_bridge/GravityCompensationController")
    };
    let mut expected = vec![
        ("joint_state_broadcaster", "joint_state_broadcaster/JointStateBroadcaster", vec![]),
        (arm, jtc, (1..=6).flat_map(|j| [format!("joint{j}/position"), format!("joint{j}/velocity")]).collect()),
        (sampler, plugin, if pos_vel { vec![] } else {
            (1..=6).map(|j| format!("joint{j}/effort")).collect()
        }),
    ];
    if gripper {
        expected.push((claw, jtc, vec!["gripper_finger_left_joint/position".into(),
                                      "gripper_finger_left_joint/velocity".into()]));
    }
    let active = rows.iter().filter(|r| r["state"] == "active").count();
    if active != expected.len() || (gravity && rows.len() != active) { return false; }
    expected.iter().all(|(name, kind, claims)| rows.iter().any(|r| {
        r["state"] == "active" && r["name"] == *name && r["type_name"] == *kind
            && r["claimed_interfaces"].as_array().is_some_and(|interfaces|
                interfaces.len() == claims.len() && claims.iter().all(|c| interfaces.iter().any(|v| v == c.as_str())))
    }))
}

impl Request {
    pub fn validate(&self, operation: &str, supported: bool) -> Result<(), String> {
        if operation != "trajectory" && identification(operation) == "none" {
            return Err("驱动选项仅适用于受管轨迹或辨识模式".into());
        }
        let target = identification(operation);
        if target != "none" && (target == "gravity_pos_vel") != (self.mode == Mode::PosVel) {
            return Err("驱动模式与辨识预设不匹配".into());
        }
        if !self.speed_limit.is_finite() || self.speed_limit <= 0.0 {
            return Err("电机速度上限必须为有限正数".into());
        }
        if !supported { return Err("切换驱动模式会短暂关闭输出，请先确认现场支撑机械臂与夹爪".into()); }
        Ok(())
    }
    pub fn verified(&self, drive: &Value, receipt: &Value, controllers: &[Value]) -> bool {
        let identity = ["drive_mode", "joint_mask", "motor_speed_limit", "boot_id", "control_epoch", "source_id", "lease_id"];
        self.live_verified(drive, controllers)
            && receipt["kind"] == "trajectory_drive" && receipt["schema_version"] == 1
            && identity.iter().all(|key| !receipt[*key].is_null() && receipt[*key] == drive[*key])
    }
    pub fn live_verified(&self, drive: &Value, controllers: &[Value]) -> bool {
        let positive_id = |key: &str| drive[key].as_str().and_then(|s| s.parse::<u64>().ok()).is_some_and(|n| n > 0);
        drive["discovered"] == true && drive["fresh"] == true && drive["managed"] == true
            && drive["active"] == true && drive["ready"] == true
            && drive["motion_inhibited"] == false && drive["hold_for_switch"] == false
            && drive["drive_mode"] == self.mode.name()
            && drive["joint_mask"].as_u64().is_some_and(|mask| matches!(mask, 63 | 127))
            && positive_id("boot_id") && positive_id("source_id")
            && drive["control_epoch"].as_u64().is_some_and(|n| n > 0 && n <= u32::MAX as u64)
            && drive["lease_id"].as_u64().is_some_and(|n| n <= u32::MAX as u64 && ((n > 0) == (self.mode == Mode::PosVel)))
            && drive["motor_speed_limit"].as_f64().is_some_and(|cap| cap.is_finite() && (cap - self.speed_limit).abs() < 1e-7)
            && (self.mode != Mode::PosVel || controllers.iter().filter(|row| row["state"] == "active").all(|row|
                row["claimed_interfaces"].as_array().is_some_and(|interfaces| interfaces.iter().all(|item|
                    item.as_str().is_some_and(|name| !name.ends_with("/effort"))))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn transition_steps_preserve_hold_on_failed_proof() {
        let result = std::process::Command::new("python3")
            .arg("tests/test_trajectory_drive_remote.py").current_dir(env!("CARGO_MANIFEST_DIR"))
            .output().unwrap();
        assert!(result.status.success(), "{}{}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    }
    #[test]
    fn options_are_typed_and_require_support() {
        let request = Request { mode: Mode::PosVel, speed_limit: 0.2 };
        assert!(request.validate("trajectory", true).is_ok());
        assert!(request.validate("vla", true).is_err());
        assert!(request.validate("trajectory", false).is_err());
        for speed in [0.0, -0.2, f64::NAN, f64::INFINITY] {
            assert!(Request { speed_limit: speed, ..request }.validate("trajectory", true).is_err());
        }
        assert!(serde_json::from_value::<Request>(json!({"mode":"POS_VEL","speedLimit":0.2,"mask":1})).is_err());
        assert!(serde_json::from_value::<Request>(json!({"mode":"legacy","speedLimit":0.2})).is_err());
    }
    #[test]
    fn completion_binds_live_drive_to_remote_receipt_and_effort_claims() {
        for mode in [Mode::MIT, Mode::PosVel] {
            let request = Request { mode, speed_limit: 0.2 };
            let drive = json!({"discovered":true,"fresh":true,"managed":true,"active":true,"ready":true,
                "motion_inhibited":false,"hold_for_switch":false,"drive_mode":mode.name(),"joint_mask":127,
                "motor_speed_limit":0.2,"boot_id":"99","control_epoch":4,"source_id":"123","lease_id":if mode==Mode::MIT {0} else {8}});
            let mut receipt = drive.clone(); receipt["kind"] = json!("trajectory_drive"); receipt["schema_version"] = json!(1);
            let controllers = vec![json!({"state":"active","claimed_interfaces":["joint1/position","joint1/velocity"]})];
            assert!(request.verified(&drive, &receipt, &controllers));
            for (key, value) in [("fresh",json!(false)),("ready",json!(false)),("motion_inhibited",json!(true)),
                ("hold_for_switch",json!(true)),("boot_id",json!("100")),("control_epoch",json!(5)),("source_id",json!("456")),
                ("lease_id",json!(9)),("joint_mask",json!(65)),("motor_speed_limit",json!(0.3)),("drive_mode",json!("unknown"))] {
                let mut changed = drive.clone(); changed[key] = value;
                assert!(!request.verified(&changed, &receipt, &controllers), "{key}");
            }
            let effort = vec![json!({"state":"active","claimed_interfaces":["joint1/effort"]})];
            assert_eq!(request.verified(&drive, &receipt, &effort), mode == Mode::MIT);
            assert!(!request.verified(&drive, &Value::Null, &controllers));
            let unknown_claims = vec![json!({"state":"active"})];
            assert_eq!(request.verified(&drive, &receipt, &unknown_claims), mode == Mode::MIT);
        }
    }
}

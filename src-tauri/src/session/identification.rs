//! The UI supplies a preview for comparison. Only the remote model determines targets.
use serde_json::Value;

pub(super) fn managed(message: &Value) -> bool {
    message.get("gravity_route").is_some() || message.get("managed_start_urad").is_some()
        || message.get("gravity_drive_identity").is_some()
}

pub(super) fn new_profile(message: &Value) -> bool {
    matches!(message["gravity_route"].as_str(), Some("managed_mit_measured_v1" | "managed_pos_vel_v1"))
}

fn valid_route(message: &Value) -> bool {
    let pos_vel = match message["gravity_route"].as_str() {
        Some("managed_mit_v1") => return message.get("gravity_drive_identity").is_none(),
        Some("managed_mit_measured_v1") if !wide(message) => false,
        Some("managed_pos_vel_v1") => true,
        _ => return false,
    };
    let Some(identity) = message["gravity_drive_identity"].as_str() else { return false; };
    if identity.len() > 63 { return false; }
    let mut parts = identity.split(':');
    for index in 0..4 {
        let Some(text) = parts.next() else { return false; };
        let Ok(value) = text.parse::<u64>() else { return false; };
        if value.to_string() != text || (index % 2 == 1 && value > u32::MAX as u64)
            || (value > 0) != (index != 3 || pos_vel) { return false; }
    }
    parts.next().is_none()
}

fn valid_start(start: &str) -> bool {
    start.len() <= 71 && start.split(',').count() == 6
        && start.split(',').all(|q| q.parse::<i32>().is_ok_and(|v| v.to_string() == q))
}

pub(super) fn wide(message: &Value) -> bool {
    message.get("range_confirmation").is_some() || message.get("range_preview").is_some()
}

pub(super) fn triple(message: &Value) -> bool {
    message.get("friction_profile").is_some()
}

pub(super) fn directional(message: &Value) -> bool {
    message.get("friction_direction").is_some()
}

pub(super) fn needs_upgraded_stack(message: &Value) -> bool {
    wide(message)
        || (message["op"] == "gravity_id_send_goal"
            && message["max_effort_nm"]
                .as_f64()
                .is_some_and(|nm| nm > 10.0))
}

fn endpoint(text: &str) -> Option<i64> {
    let value = text.parse::<i64>().ok()?;
    (value.unsigned_abs() <= 9_007_199_254_740_991 && value.to_string() == text).then_some(value)
}

fn valid_preview(text: &str, axes: usize) -> bool {
    text.len() <= axes * 36
        && text.split(',').count() == axes
        && text.split(',').all(|pair| {
            let Some((a, b)) = pair.split_once(':') else {
                return false;
            };
            matches!((endpoint(a), endpoint(b)), (Some(lo), Some(hi)) if lo < hi)
        })
}

pub(super) fn validate(op: &str, message: &Value) -> Result<(), String> {
    let gravity = op == "gravity_id_send_goal";
    if managed(message) && (!gravity || !valid_route(message)
        || message["confirmation"] != "ARMED" || message["mode"] != 0
        || !message["managed_start_urad"].as_str().is_some_and(valid_start)
        || !message["joint_mask"].as_u64().is_some_and(|n| (1..=63).contains(&n))
        || message["lock_gripper"] != true || message["write_yaml"] != false || message["hot_reload"] != false
        || message.get("output_yaml_path").is_some_and(|path| path != "")
        || !message["max_velocity_rad_s"].as_f64().is_some_and(|v| (0.001..=0.15).contains(&v))
        || message.get("max_effort_nm").is_none()
        || !message["capture_window_s"].as_f64().is_some_and(|v| (0.1..=60.0).contains(&v))
        || !message["settle_time_s"].as_f64().is_some_and(|v| v > 0.0 && v <= 60.0)
        || !message["command_timeout_ms"].as_f64().is_some_and(|v| (v as f32) > 0.0 && (v as f32).is_finite())
        || message.get("friction_joint").is_some())
    {
        return Err("受管重力辨识需确认起点和参数、锁定夹爪且禁止自动应用".into());
    }
    if gravity
        && (message.get("mode").is_some_and(|m| m != 0)
            || message
                .get("pose_set_id")
                .is_some_and(|poses| !poses.as_array().is_some_and(Vec::is_empty)))
    {
        return Err("重力辨识禁止自定义模式或姿态集".into());
    }
    if gravity
        && message.get("max_effort_nm").is_some_and(|nm| {
            !nm.as_f64()
                .is_some_and(|v| (v as f32) > 0.0 && v <= 28.0 && (v <= 10.0 || v as f32 > 10.0))
        })
    {
        return Err(
            "重力辨识前馈上限须为正数且不超过 28 N·m，并可用 ROS float32 区分两档范围".into(),
        );
    }
    if triple(message) || directional(message) || message.get("friction_start_urad").is_some() {
        let route = match (message.get("friction_profile"), message.get("friction_direction")) {
            (Some(profile), None) => matches!(
                profile.as_str(),
                Some(
                    "triple_both" | "triple_negative" | "triple_positive"
                        | "triple_negative_offset" | "triple_positive_offset"
                )
            ),
            (None, Some(direction)) => matches!(direction.as_str(), Some("negative" | "positive")),
            _ => false,
        };
        if op != "trajectory_command"
            || message.get("friction_joint").is_none()
            || message["confirmation"] != "ARMED"
            || wide(message)
            || !route
            || !message["friction_start_urad"]
                .as_i64()
                .is_some_and(|v| v.unsigned_abs() <= 9_007_199_254_740_991)
        {
            return Err("单侧或三档往返需要确认测试轴、固定路线和实测起点，不能与大行程混用".into());
        }
    }
    if !wide(message) {
        return Ok(());
    }
    let axes = if gravity {
        if message["mode"] != 0
            || !message["joint_mask"]
                .as_u64()
                .is_some_and(|mask| (1..=63).contains(&mask))
            || !message["max_velocity_rad_s"]
                .as_f64()
                .is_some_and(|v| (0.001..=0.15).contains(&v))
            || !message["write_yaml"].is_boolean()
            || !message["hot_reload"].is_boolean()
        {
            return Err("大行程重力辨识需要明确的拟合轴、速度和保存选项".into());
        }
        6
    } else if op == "trajectory_command" && message.get("friction_joint").is_some() {
        1
    } else {
        return Err("只有重力和摩擦力辨识可选择大行程".into());
    };
    if message["confirmation"] != "ARMED"
        || message["range_confirmation"] != "URDF_90"
        || !message["range_preview"]
            .as_str()
            .is_some_and(|s| valid_preview(s, axes))
    {
        return Err("大行程必须提供匹配的范围预览和两项确认".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identification_controller_is_explicit_locked_and_bound_to_six_angles() {
        let op = "gravity_id_send_goal";
        let valid = json!({"op":op,"gravity_route":"managed_mit_v1","confirmation":"ARMED","mode":0,
            "managed_start_urad":"-11023,2,3,4,5,6","joint_mask":30,"lock_gripper":true,
            "capture_window_s":0.2,"settle_time_s":0.3,"command_timeout_ms":100,
            "max_velocity_rad_s":0.15,"max_effort_nm":10,"hot_reload":false,"write_yaml":false});
        assert!(validate(op, &valid).is_ok());
        assert!(validate("trajectory_command", &valid).is_err());
        for (route, identity) in [("managed_mit_measured_v1", "42:2:43:0"),
                                  ("managed_pos_vel_v1", "42:2:43:4")] {
            let mut msg = valid.clone();
            msg["gravity_route"] = json!(route);
            assert!(validate(op, &msg).is_err());
            msg["gravity_drive_identity"] = json!(identity);
            assert!(new_profile(&msg) && validate(op, &msg).is_ok());
            for bad in ["", "42:2:43", "42:2:43:4:", "0:2:43:4", "42:02:43:4",
                        "42:4294967296:43:4", "42:2:43:4294967296", "42:0:43:0", "42:2:0:4"] {
                msg["gravity_drive_identity"] = json!(bad);
                assert!(validate(op, &msg).is_err(), "{bad}");
            }
            msg["gravity_drive_identity"] = json!(if identity.ends_with('0') {"42:2:43:4"} else {"42:2:43:0"});
            assert!(validate(op, &msg).is_err());
            msg["gravity_route"] = json!("managed_mit_v1");
            assert!(validate(op, &msg).is_err());
        }
        for (key, invalid) in [("gravity_route",json!("unknown")),("managed_start_urad",json!("-0,0,0,0,0,0")),
            ("managed_start_urad",json!("1,2,3,4,5")),("managed_start_urad",json!("1,2,3,4,5,2147483648")),
            ("joint_mask",json!(64)),("lock_gripper",json!(false)),("write_yaml",json!(true)),("hot_reload",json!(true)),
            ("output_yaml_path",json!("/tmp/a")),("max_velocity_rad_s",json!(0.16)),("command_timeout_ms",json!(0)),
            ("capture_window_s",json!(0.09)),("settle_time_s",json!(0)),("confirmation",json!("")),
            ("friction_joint",json!("joint1")), ("pose_set_id",json!(["override"]))] {
            let mut msg = valid.clone();
            msg[key] = invalid;
            assert!(validate(op, &msg).is_err(), "{key}");
        }
    }
    #[test]
    fn identification_effort_accepts_the_encoding_boundary_without_an_implicit_upgrade() {
        let op = "gravity_id_send_goal";
        let mut msg = json!({"op":op,"max_effort_nm":10});
        assert!(validate(op, &msg).is_ok() && !needs_upgraded_stack(&msg));
        msg["max_effort_nm"] = json!(28);
        assert!(validate(op, &msg).is_ok() && needs_upgraded_stack(&msg));
        for invalid in [
            json!(28.001),
            json!(10.0000001),
            json!(0),
            json!(-1),
            json!(1e-100),
            json!("28"),
            Value::Null,
        ] {
            msg["max_effort_nm"] = invalid;
            assert!(validate(op, &msg).is_err());
        }
    }

    #[test]
    fn wide_goals_require_the_expected_number_of_canonical_intervals_and_two_confirmations() {
        let op = "gravity_id_send_goal";
        let goal = json!({"op":op, "mode":0, "pose_set_id":[], "max_velocity_rad_s":0.15,
            "joint_mask":30, "write_yaml":false, "hot_reload":false, "confirmation":"ARMED",
            "range_confirmation":"URDF_90", "range_preview":"-1:1,-2:0,-3:5,-4:6,-5:7,-6:9"});
        assert!(validate(op, &goal).is_ok());
        assert!(validate("trajectory_command", &goal).is_err());
        for (key, value) in [
            ("mode", json!(2)),
            ("pose_set_id", json!(["URDF_90"])),
            ("joint_mask", json!(0)),
            ("range_confirmation", json!("ARMED")),
            ("confirmation", json!("")),
            ("hot_reload", Value::Null),
            ("range_preview", json!("-1:1")),
            ("max_velocity_rad_s", json!(0.151)),
        ] {
            let mut bad = goal.clone();
            bad[key] = value;
            assert!(validate(op, &bad).is_err(), "{key}");
        }
        for key in ["range_preview", "range_confirmation"] {
            let mut partial = goal.clone();
            partial.as_object_mut().unwrap().remove(key);
            assert!(wide(&partial) && validate(op, &partial).is_err());
        }
        for pair in [
            "",
            "1:1",
            "5:2",
            "-1:2,",
            "0:1,2:3",
            "1.0:2",
            "+1:2",
            "01:2",
            "-0:2",
            "0:9007199254740992",
        ] {
            assert!(!valid_preview(pair, 1), "{pair}");
        }
        assert!(validate(op, &json!({"mode":2})).is_err());
        assert!(validate(op, &json!({"pose_set_id":["URDF_90"]})).is_err());
    }
}

//! The only executable reference is the one-use preview returned by the robot.
use serde_json::Value;

fn keys(value: &Value, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
}

fn range(value: &Value, low: f64, high: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && (low..=high).contains(&n))
}

fn settings(kind: &str, cfg: &Value) -> bool {
    let profile = cfg["profile"].as_str();
    let base = ["drive", "profile", "max_effort_nm", "timeout_ms"];
    if !range(&cfg["max_effort_nm"], 0.001, 28.) || !range(&cfg["timeout_ms"], 1., 250.) {
        return false;
    }
    if kind == "friction" {
        return keys(cfg, &[&base[..], &["axis"]].concat())
            && cfg["drive"] == "MIT"
            && matches!(profile, Some("standard" | "wide" | "triple"))
            && matches!(cfg["axis"].as_u64(), Some(1..=6));
    }
    keys(
        cfg,
        &[
            &base[..],
            &[
                "speed",
                "joint_mask",
                "pose_count",
                "relax_j13",
                "sampling_policy",
                "settle_s",
                "window_s",
            ],
        ]
        .concat(),
    ) && matches!(cfg["drive"].as_str(), Some("MIT" | "POS_VEL"))
        && matches!(profile, Some("standard" | "wide"))
        && matches!(cfg["pose_count"].as_u64(), Some(12 | 24))
        && cfg["joint_mask"]
            .as_u64()
            .is_some_and(|mask| mask > 0 && mask & !62 == 0)
        && cfg.get("relax_j13").is_none_or(|r| {
            r == false || (r == true && cfg["drive"] == "MIT" && profile == Some("standard"))
        })
        && cfg.get("sampling_policy").is_none_or(|p| {
            cfg["relax_j13"] != true
                && ((p == "measured_j123" && cfg["drive"] == "MIT" && profile == Some("standard"))
                    || (p == "pos_vel_plateau"
                        && cfg["drive"] == "POS_VEL"
                        && cfg["settle_s"].as_f64() == Some(0.30)
                        && cfg["window_s"].as_f64() == Some(0.20)))
        })
        && range(
            &cfg["speed"],
            0.001,
            if cfg["drive"] == "MIT" { 2. } else { 1. },
        )
        && range(&cfg["settle_s"], 0.01, 60.)
        && range(&cfg["window_s"], 0.1, 60.)
}

pub(super) fn validate(op: &str, msg: &Value) -> Result<(), String> {
    if op == "trajectory_command"
        && msg.as_object().is_some_and(|fields| {
            fields
                .keys()
                .any(|k| k.starts_with("friction_") || k.starts_with("range_"))
        })
    {
        return Err("摩擦辨识已迁移至独立 ActionServer，请重新预览".into());
    }
    if op.starts_with("gravity_id_") {
        return Err("旧的重力辨识协议已移除".into());
    }
    if !matches!(op, "identification_send_goal" | "identification_server") {
        return Ok(());
    }
    let Some(kind @ ("gravity" | "friction")) = msg["kind"].as_str() else {
        return Err("辨识类型无效".into());
    };
    if op == "identification_server" {
        let valid = keys(msg, &["op", "request_id", "kind", "operation", "settings"])
            && match msg["operation"].as_str() {
                Some("preview") => settings(kind, &msg["settings"]),
                Some("start_server" | "stop_server" | "get_status") => {
                    msg.get("settings").is_none()
                }
                _ => false,
            };
        return if valid {
            Ok(())
        } else {
            Err("辨识服务操作或预览参数无效".into())
        };
    }
    if !keys(
        msg,
        &[
            "op",
            "request_id",
            "kind",
            "command_id",
            "preview_id",
            "confirmation",
        ],
    ) || msg["confirmation"] != "ARMED"
        || !msg["command_id"].as_str().is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 80
                && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || !msg["preview_id"].as_str().is_some_and(|id| {
            id.len() == 32
                && id
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        })
    {
        return Err("仅可在现场确认后执行本次已预览的辨识任务".into());
    }
    Ok(())
}

/// The manager confirms its JTC goal. The Bridge independently confirms
/// fresh stationary feedback before publishing or retaining the terminal.
pub(super) fn terminal(value: &Value) -> bool {
    if value["op"] != "identification_result" || value["terminal"] != true {
        return false;
    }
    let verified = value["bridge_stop_verified"] == true;
    match value["task_phase"].as_str() {
        Some("succeeded") => verified && value["success"] == true && value["stop_verified"] == true,
        Some("canceled") => verified && value["success"] == false && value["stop_verified"] == true,
        Some("failed") => value["success"] == false && (verified || value["rejected"] == true),
        _ => false,
    }
}

#[cfg(test)]
pub(super) fn fixture(kind: &str, id: &str) -> Value {
    serde_json::json!({"op":"identification_send_goal", "kind":kind,"command_id":id,
        "preview_id":"0123456789abcdef0123456789abcdef","confirmation":"ARMED"})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn result_requires_matching_outcome_and_stop_evidence_except_before_dispatch() {
        for phase in ["succeeded", "canceled", "failed"] {
            let proof = json!({"op":"identification_result","terminal":true,"task_phase":phase,
                "success":phase=="succeeded","bridge_stop_verified":true,"stop_verified":true});
            assert!(terminal(&proof));
            for key in [
                "op",
                "terminal",
                "task_phase",
                "success",
                "bridge_stop_verified",
            ] {
                let mut bad = proof.clone();
                bad[key] = Value::Null;
                assert!(!terminal(&bad));
            }
            let mut bad = proof.clone();
            bad["success"] = json!(phase != "succeeded");
            assert!(!terminal(&bad));
            bad = proof.clone();
            bad["stop_verified"] = json!(false);
            assert_eq!(terminal(&bad), phase == "failed");
        }
        assert!(terminal(
            &json!({"op":"identification_result","terminal":true,"task_phase":"failed",
            "success":false, "rejected":true})
        ));
    }

    #[test]
    fn requires_bound_confirmed_goal_without_caller_supplied_motion_or_parameters() {
        for kind in ["gravity", "friction"] {
            let op = "identification_send_goal";
            let valid = fixture(kind, "id-1");
            assert!(validate(op, &valid).is_ok());
            for key in ["command_id", "confirmation", "kind", "preview_id"] {
                let mut bad = valid.clone();
                bad.as_object_mut().unwrap().remove(key);
                assert!(validate(op, &bad).is_err());
                bad[key] = json!("invalid!");
                assert!(validate(op, &bad).is_err());
            }
            for key in [
                "pose_set_id",
                "joint_mask",
                "hot_reload",
                "write_yaml",
                "mode",
                "speed",
                "pose_count",
                "friction_joint",
                "trajectory_points",
                "controller",
                "axis",
            ] {
                let mut bad = valid.clone();
                bad[key] = json!(1);
                assert!(validate(op, &bad).is_err());
            }
        }
    }
    #[test]
    fn only_approved_drive_profile_and_sample_ranges_reach_the_server() {
        let op = "identification_server";
        let mut valid = json!({"op":op,"operation":"preview","kind":"gravity","settings":{
            "drive":"MIT","profile":"standard","joint_mask":30,"pose_count":24,
            "relax_j13":true,"settle_s":1.5,"window_s":1,"speed":0.15,"timeout_ms":200,"max_effort_nm":10}});
        assert!(validate(op, &valid).is_ok());
        for (key, value) in [
            ("drive", json!("POS_VEL")),
            ("pose_count", json!(13)),
            ("pose_count", json!("12")),
            ("joint_mask", json!(31)),
            ("joint_mask", json!(0)),
            ("window_s", json!(0.09)),
            ("profile", json!("wide")),
            ("speed", json!(2.001)),
            ("settle_s", json!(0)),
            ("timeout_ms", json!(251)),
            ("max_effort_nm", json!(29)),
            ("relax_j13", json!(1)),
            ("trajectory", json!([])),
        ] {
            let mut bad = valid.clone();
            bad["settings"][key] = value;
            assert!(validate(op, &bad).is_err());
        }
        let mut pos = valid.clone();
        for speed in [0.151, 0.5, 1., 2.] {
            pos["settings"]["speed"] = json!(speed);
            assert!(validate(op, &pos).is_ok());
        }
        pos["settings"]["drive"] = json!("POS_VEL");
        pos["settings"]["relax_j13"] = json!(false);
        pos["settings"]["sampling_policy"] = json!("pos_vel_plateau");
        pos["settings"]["settle_s"] = json!(0.3);
        pos["settings"]["window_s"] = json!(0.2);
        pos["settings"]["speed"] = json!(1.);
        assert!(validate(op, &pos).is_ok());
        for (key, value) in [
            ("drive", json!("MIT")),
            ("speed", json!(1.001)),
            ("relax_j13", json!(true)),
            ("settle_s", json!(0.29)),
            ("window_s", json!(0.19)),
        ] {
            let mut bad = pos.clone();
            bad["settings"][key] = value;
            assert!(validate(op, &bad).is_err());
        }
        let mut measured = valid.clone();
        measured["settings"]["sampling_policy"] = json!("measured_j123");
        assert!(validate(op, &measured).is_err());
        measured["settings"]["relax_j13"] = json!(false);
        assert!(validate(op, &measured).is_ok());
        for (key, value) in [
            ("profile", json!("wide")),
            ("drive", json!("POS_VEL")),
            ("sampling_policy", json!(null)),
            ("sampling_policy", json!("auto")),
            ("tolerance_by_joint_rad", json!([0.1])),
        ] {
            let mut bad = measured.clone();
            bad["settings"][key] = value;
            assert!(validate(op, &bad).is_err());
        }
        valid["settings"]["drive"] = json!("POS_VEL");
        valid["settings"]["relax_j13"] = json!(false);
        valid["settings"]["pose_count"] = json!(12);
        assert!(validate(op, &valid).is_ok());
        valid["kind"] = json!("friction");
        valid["settings"] = json!({"drive":"MIT","profile":"standard","axis":1,"timeout_ms":250,"max_effort_nm":10});
        for route in ["standard", "triple", "wide"] {
            valid["settings"]["profile"] = json!(route);
            assert!(validate(op, &valid).is_ok());
        }
        for (key, value) in [
            ("axis", json!(0)),
            ("axis", json!(7)),
            ("axis", json!(2.5)),
            ("drive", json!("POS_VEL")),
            ("speed", json!(0.1)),
            ("sampling_policy", json!("measured_j123")),
            ("direction", json!("negative")),
        ] {
            let mut bad = valid.clone();
            bad["settings"][key] = value;
            assert!(validate(op, &bad).is_err());
        }
        for operation in ["start_server", "get_status", "stop_server"] {
            valid["operation"] = json!(operation);
            assert!(validate(op, &valid).is_err());
            let mut simple = valid.clone();
            simple.as_object_mut().unwrap().remove("settings");
            assert!(validate(op, &simple).is_ok());
        }
    }
}

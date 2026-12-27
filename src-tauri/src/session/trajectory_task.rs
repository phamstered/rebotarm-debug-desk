//! A submission ACK only confirms that Bridge sent the request. Match the JTC
//! action result or a verified protective stop before releasing the task.
use serde_json::Value;

/// Exclude the selected local tunnel port, but bind recovery to the original
/// robot, remote Bridge endpoint, ROS graph and feedback configuration.
pub fn connection_identity(profile: &Value) -> Option<String> {
    profile["host"].as_str().filter(|host| !host.is_empty())?;
    Some(
        serde_json::json!([
            profile["host"],
            profile["sshPort"],
            profile["username"],
            profile["identityFile"],
            profile["remotePort"],
            profile["rosDomainId"],
            profile["rosSetupScript"],
            profile["commandTopic"],
            profile["statusTopic"],
            profile["jointStateTopic"]
        ])
        .to_string(),
    )
}

pub fn terminal(value: &Value) -> bool {
    value["op"] == "trajectory_task_state"
        && value["terminal"] == true
        && matches!(
            (value["task_phase"].as_str(), value["evidence"].as_str()),
            (Some("succeeded"), Some("jtc_succeeded" | "target_observed"))
                | (Some("canceled"), Some("jtc_canceled" | "output_disabled" | "hold_observed"))
                | (Some("failed"), Some("jtc_aborted" | "not_published"))
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{
        tasks::{Owner, Phase, Tasks},
        windows::WindowToken,
    };
    use serde_json::json;
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };
    fn owner(label: &str, epoch: u64) -> Owner {
        Owner {
            epoch,
            window: WindowToken {
                label: label.into(),
                incarnation: epoch,
            },
        }
    }
    fn configured() -> Arc<Tasks> {
        let tasks = Arc::new(Tasks::default());
        tasks.configure_motor(1, &json!({"host":"fixture", "statusTopic":"/status"}));
        tasks
    }
    fn request() -> Value {
        json!({"op":"trajectory_command","command_id":"direct-1"})
    }
    fn proof(phase: &str, evidence: &str) -> Value {
        json!({"op":"trajectory_task_state","command_id":"direct-1","terminal":true,"task_phase":phase,"evidence":evidence})
    }
    #[test]
    fn sweep_is_confirmed_single_axis_only_and_holds_a_real_trajectory_lease() {
        let tasks = configured();
        let now = Instant::now();
        let submit = |label: &str, value: &Value| tasks.admit(owner(label, 1), value, now);
        let mut sweep = request();
        sweep["friction_joint"] = json!("joint2");
        assert!(submit("page-gravity", &request()).is_err());
        assert!(submit("page-gravity", &sweep).is_err());
        sweep["confirmation"] = json!("ARMED");
        assert!(submit("page-motion", &sweep).is_err());
        for (field, value) in [("friction_joint",json!("joint7")), ("trajectory_points",json!([])), ("topic",json!("/other"))] {
            let mut bad = sweep.clone();
            bad[field] = value;
            assert!(submit("page-gravity", &bad).is_err());
        }
        let admission = submit("page-gravity", &sweep).unwrap();
        assert!(admission.permit.unwrap()());
        assert!(tasks.migration("page-gravity").is_err());
        assert!(submit("page-motion", &request()).is_err());
        tasks.observe(1, &proof("succeeded", "published"));
        assert!(tasks.snapshot().is_some());
        tasks.observe(1, &proof("succeeded", "target_observed"));
        assert!(tasks.snapshot().is_none());
    }

    #[test]
    fn triple_sweep_requires_one_fixed_profile_and_confirmed_start() {
        for profile in ["triple_both", "triple_negative", "triple_positive",
                        "triple_negative_offset", "triple_positive_offset"] {
            let tasks = configured();
            let submit = |value: &Value| tasks.admit(owner("page-gravity", 1), value, Instant::now());
            let msg = json!({"op":"trajectory_command","command_id":"direct-1","friction_joint":"joint2",
                "confirmation":"ARMED","friction_profile":profile,"friction_start_urad":-70000});
            for key in ["friction_profile", "friction_start_urad", "confirmation", "friction_joint"] {
                let mut bad = msg.clone();
                bad.as_object_mut().unwrap().remove(key);
                assert!(submit(&bad).is_err());
            }
            for (key, value) in [
                ("friction_direction", json!("negative")), ("friction_profile", json!("custom")),
                ("friction_profile", Value::Null), ("friction_start_urad", json!("0")),
                ("friction_start_urad", json!(0.5)), ("friction_start_urad", json!(9007199254740992_i64)),
                ("velocities", json!([0.3])), ("trajectory_points", json!([])),
                ("op", json!("gravity_id_send_goal")), ("friction_joint", json!("joint7")),
            ] {
                let mut bad = msg.clone();
                bad[key] = value;
                assert!(submit(&bad).is_err(), "{key}");
            }
            let mut mixed = msg.clone();
            mixed["range_confirmation"] = json!("URDF_90");
            mixed["range_preview"] = json!("-1000000:0");
            assert!(submit(&mixed).is_err());
            assert!(tasks.admit(owner("page-motion", 1), &msg, Instant::now()).is_err());
            assert!(submit(&msg).unwrap().permit.unwrap()());
        }
    }

    #[test]
    fn directional_sweep_requires_a_complete_preview_and_no_other_trajectory_fields() {
        let tasks = configured();
        let submit = |value: &Value| tasks.admit(owner("page-gravity", 1), value, Instant::now());
        let mut sweep = json!({"op":"trajectory_command","command_id":"direct-1","friction_joint":"joint2",
            "confirmation":"ARMED","friction_direction":"negative","friction_start_urad":-10000});
        for field in ["friction_direction", "friction_start_urad", "friction_joint", "confirmation"] {
            let mut bad = sweep.clone();
            bad.as_object_mut().unwrap().remove(field);
            assert!(submit(&bad).is_err());
        }
        for (key, value) in [
            ("friction_direction", json!("other")), ("friction_start_urad", json!("0")),
            ("friction_start_urad", json!(0.5)), ("friction_start_urad", json!(9007199254740992_i64)),
            ("friction_start_urad", Value::Null), ("trajectory_points", json!([])),
        ] {
            let mut bad = sweep.clone();
            bad[key] = value;
            assert!(submit(&bad).is_err());
        }
        let mut mixed = sweep.clone();
        mixed["range_confirmation"] = json!("URDF_90");
        mixed["range_preview"] = json!("-10000:0");
        assert!(submit(&mixed).is_err());
        assert!(tasks.admit(owner("page-motion", 1), &sweep, Instant::now()).is_err());
        assert!(submit(&sweep).unwrap().permit.unwrap()());
        tasks.observe(1, &proof("succeeded", "target_observed"));
        sweep["friction_direction"] = json!("positive");
        sweep["command_id"] = json!("direct-2");
        assert!(submit(&sweep).is_ok());
    }

    #[test]
    fn identification_wide_sweep_needs_the_page_and_both_confirmations_without_custom_targets() {
        let tasks = configured();
        let submit = |label: &str, value: &Value| tasks.admit(owner(label, 1), value, Instant::now());
        let sweep = json!({"op":"trajectory_command","command_id":"direct-1","friction_joint":"joint2",
            "confirmation":"ARMED","range_confirmation":"URDF_90","range_preview":"-2983000:-157000"});
        assert!(submit("page-motion", &sweep).is_err());
        for field in ["confirmation", "range_preview", "range_confirmation", "friction_joint"] {
            let mut bad = sweep.clone();
            bad.as_object_mut().unwrap().remove(field);
            assert!(submit("page-gravity", &bad).is_err());
        }
        let mut custom = sweep.clone();
        custom["trajectory_points"] = json!([]);
        assert!(submit("page-gravity", &custom).is_err());
        assert!(tasks.snapshot().is_none());
        assert!(submit("page-gravity", &sweep).unwrap().permit.unwrap()());
        assert!(tasks.migration("page-gravity").is_err());
        tasks.observe(1, &proof("succeeded", "target_observed"));
        assert!(tasks.snapshot().is_none());
    }

    fn started() -> (Arc<Tasks>, u64, Instant) {
        let tasks = configured();
        let now = Instant::now();
        let admission = tasks
            .admit(owner("page-motion", 1), &request(), now)
            .unwrap();
        assert!(admission.permit.unwrap()());
        tasks.reply(
            admission.ticket,
            1,
            &request(),
            Ok(&json!({"op":"trajectory_command_ack","command_id":"direct-1","accepted":true})),
        );
        (tasks, admission.ticket.unwrap(), now)
    }
    #[test]
    fn admission_holds_motion_and_migration_until_evidence_bearing_terminal() {
        let tasks = configured();
        assert!(tasks
            .admit(owner("page-monitor", 1), &request(), Instant::now())
            .is_err());
        let (tasks, _, now) = started();
        assert!(tasks.migration("page-motion").is_err());
        assert!(tasks.begin_controller(owner("page-status", 1)).is_err());
        assert!(tasks
            .admit(
                owner("page-motion", 1),
                &json!({"op":"position_move","command_id":"next"}),
                now
            )
            .is_err());
        for message in [
            json!({"op":"trajectory_command_ack","command_id":"direct-1","accepted":true}),
            json!({"op":"trajectory_cancel_ack","command_id":"direct-1","accepted":true}),
            proof("succeeded", "published"),
            proof("canceled", "target_observed"),
            proof("failed", "timeout"),
            {
                let mut v = proof("succeeded", "target_observed");
                v["terminal"] = false.into();
                v
            },
            {
                let mut v = proof("succeeded", "target_observed");
                v["command_id"] = "other".into();
                v
            },
        ] {
            tasks.observe(1, &message);
            assert!(tasks.snapshot().is_some());
        }
        tasks.observe(0, &proof("succeeded", "target_observed"));
        assert!(tasks.snapshot().is_some());
        tasks.observe(1, &proof("succeeded", "target_observed"));
        assert!(tasks.snapshot().is_none());
        assert!(tasks.migration("page-motion").is_ok());
    }
    #[test]
    fn jtc_result_releases_only_the_matching_goal_and_phase_in_live_and_recovery_paths() {
        for (phase, evidence) in [
            ("succeeded", "jtc_succeeded"),
            ("canceled", "jtc_canceled"),
            ("failed", "jtc_aborted"),
            ("failed", "not_published"), // Asynchronous goal rejection after the submission ACK.
        ] {
            let event = proof(phase, evidence);
            let wrong_phase = if phase == "failed" { "succeeded" } else { "failed" };
            let (tasks, _, _) = started();
            tasks.observe(0, &event);
            let mut unrelated = event.clone();
            unrelated["command_id"] = "different".into();
            tasks.observe(1, &unrelated);
            tasks.observe(1, &proof(wrong_phase, evidence));
            assert!(tasks.snapshot().is_some());
            tasks.observe(1, &event);
            assert!(tasks.snapshot().is_none());

            let (tasks, id, now) = started();
            tasks.lost(None, "disconnect");
            tasks.configure_motor(2, &json!({"host":"fixture", "statusTopic":"/status"}));
            let query = tasks.poll(2, now).unwrap();
            assert!(query.recovery);
            assert_eq!(query.message["op"], "trajectory_task_status");
            let mut status = json!({"op":"trajectory_task_status","command_id":"direct-1",
                "known":true,"terminal":true,"busy":false,"task_phase":phase,"result":unrelated});
            assert!(!tasks.recover(id, 2, &status));
            status["result"] = event;
            status["task_phase"] = wrong_phase.into();
            assert!(!tasks.recover(id, 2, &status));
            status["task_phase"] = phase.into();
            assert!(tasks.recover(id, 2, &status));
            assert!(tasks.snapshot().is_none());
        }
    }
    #[test]
    fn jtc_stop_reason_remains_visible_until_the_matching_terminal() {
        let (tasks, _, _) = started();
        tasks.observe(1, &json!({"op":"trajectory_task_state","command_id":"direct-1",
            "terminal":false,"task_phase":"stopping","message":"JTC 取消未在 1 秒内确认"}));
        let state = tasks.snapshot().unwrap();
        assert_eq!(state.phase, Phase::Stopping);
        assert_eq!(state.message, "JTC 取消未在 1 秒内确认");
        tasks.observe(1, &proof("canceled", "hold_observed"));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn lost_owner_revokes_heartbeat_and_cancels_once_then_only_queries() {
        let (tasks, id, now) = started();
        let beat = tasks.poll(1, now).unwrap();
        assert_eq!(beat.message["op"], "trajectory_heartbeat");
        assert!((beat.permit)());
        tasks.finish_action(id, beat.action);
        tasks.lost(Some(&owner("page-motion", 1)), "owner closed");
        assert!(!(beat.permit)());
        let cancel = tasks.poll(1, now).unwrap();
        assert_eq!(
            cancel.message,
            json!({"op":"trajectory_cancel","command_id":"direct-1"})
        );
        tasks.observe(
            1,
            &json!({"op":"trajectory_cancel_ack","command_id":"direct-1","accepted":true}),
        );
        assert!(tasks.snapshot().is_some());
        tasks.finish_action(id, cancel.action);
        let query = tasks.poll(1, now + Duration::from_secs(1)).unwrap();
        assert_eq!(query.message["op"], "trajectory_task_status");
        tasks.observe(1, &proof("canceled", "output_disabled"));
        assert!(!(cancel.permit)());
        assert!(!(query.permit)());
    }
    #[test]
    fn managed_hold_releases_only_correlated_terminal_not_request_ack() {
        let (tasks, _, _) = started();
        for message in [
            proof("running", "hold_observed"),
            proof("canceled", "hold_requested"),
            {
                let mut value = proof("canceled", "hold_observed");
                value["terminal"] = false.into();
                value
            },
            {
                let mut value = proof("canceled", "hold_observed");
                value["command_id"] = "another-task".into();
                value
            },
        ] {
            tasks.observe(1, &message);
            assert!(tasks.snapshot().is_some());
        }
        tasks.observe(0, &proof("canceled", "hold_observed"));
        assert!(tasks.snapshot().is_some());
        tasks.observe(1, &proof("canceled", "hold_observed"));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn only_owner_activity_renews_and_disable_ack_is_not_terminal() {
        let (tasks, id, now) = started();
        tasks.touch(&owner("page-monitor", 1), now + Duration::from_secs(5));
        let cancel = tasks.poll(1, now + Duration::from_secs(5)).unwrap();
        assert_eq!(cancel.message["op"], "trajectory_cancel");
        tasks.finish_action(id, cancel.action);
        let disable = json!({"op":"joint_command","mode":3});
        let a = tasks.admit(owner("page-motor", 1), &disable, now).unwrap();
        assert!(a.permit.unwrap()());
        tasks.reply(
            a.ticket,
            1,
            &disable,
            Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":100})),
        );
        assert!(tasks.snapshot().is_some());
        tasks.observe(1, &proof("canceled", "output_disabled"));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn old_bridge_ack_generic_error_and_lost_reply_preserve_uncertain_publication() {
        for response in [
            Ok(json!({"op":"trajectory_command_ack","points":2})),
            Ok(json!({"op":"error","message":"publication failure"})),
            Ok(json!({"op":"trajectory_command_ack","command_id":"direct-1","accepted":false})),
            Err("timeout"),
        ] {
            let tasks = configured();
            let now = Instant::now();
            let a = tasks
                .admit(owner("page-motion", 1), &request(), now)
                .unwrap();
            assert!(a.permit.unwrap()());
            tasks.reply(a.ticket, 1, &request(), response.as_ref().map_err(|e| *e));
            assert_eq!(tasks.snapshot().unwrap().phase, Phase::Stopping);
            assert_eq!(
                tasks.poll(1, now).unwrap().message["op"],
                "trajectory_cancel"
            );
        }
        let tasks = configured();
        let a = tasks
            .admit(owner("page-motion", 1), &request(), Instant::now())
            .unwrap();
        assert!(a.permit.unwrap()());
        tasks.reply(a.ticket,1,&request(),Ok(&json!({"op":"trajectory_command_ack","command_id":"direct-1","accepted":false,"evidence":"not_published"})));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn explicit_cancel_is_id_bound_and_unsent_or_successor_commands_cannot_escape() {
        let tasks = configured();
        let now = Instant::now();
        let a = tasks
            .admit(owner("page-motion", 1), &request(), now)
            .unwrap();
        assert!(tasks
            .cancel_trajectory(a.ticket.unwrap() + 1, "direct-1")
            .is_err());
        assert!(tasks.cancel_trajectory(a.ticket.unwrap(), "other").is_err());
        tasks
            .cancel_trajectory(a.ticket.unwrap(), "direct-1")
            .unwrap();
        assert!(!a.permit.unwrap()());
        assert!(tasks.poll(1, now).is_none());
        assert!(tasks.snapshot().is_none());
        let next = tasks
            .admit(owner("page-motion", 1), &request(), now)
            .unwrap();
        assert!(tasks
            .cancel_trajectory(a.ticket.unwrap(), "direct-1")
            .is_err());
        assert!(next.permit.unwrap()());
    }
    #[test]
    fn reconnected_sessions_query_exact_retained_result_without_resuming_or_canceling() {
        let (tasks, id, now) = started();
        tasks.lost(None, "disconnect");
        tasks.configure_motor(2, &json!({"host":"other", "statusTopic":"/status"}));
        assert!(tasks.poll(2, now).is_none());
        tasks.configure_motor(2, &json!({"host":"fixture", "statusTopic":"/status"}));
        let query = tasks.poll(2, now).unwrap();
        assert!(query.recovery);
        assert_eq!(query.message["op"], "trajectory_task_status");
        let valid = json!({"op":"trajectory_task_status","command_id":"direct-1","known":true,"terminal":true,"busy":false,
            "task_phase":"canceled","result":proof("canceled","output_disabled")});
        tasks.configure_motor(2, &json!({"host":"other", "statusTopic":"/status"}));
        assert!(!tasks.recover(id, 2, &valid));
        tasks.configure_motor(2, &json!({"host":"fixture", "statusTopic":"/status"}));
        for key in [
            "command_id",
            "known",
            "terminal",
            "busy",
            "result",
            "task_phase",
        ] {
            let mut bad = valid.clone();
            bad[key] = Value::Null;
            assert!(!tasks.recover(id, 2, &bad));
        }
        let mut bad = valid.clone();
        bad["result"]["evidence"] = "published".into();
        assert!(!tasks.recover(id, 2, &bad));
        assert!(!tasks.recover(id, 0, &valid));
        assert!(tasks.recover(id, 2, &valid));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn recovery_identity_ignores_local_port_but_includes_robot_graph_and_feedback_sources() {
        let profile = json!({"host":"fixture","localPort":1000,"jointStateTopic":"/joints"});
        let id = connection_identity(&profile);
        let mut local = profile.clone();
        local["localPort"] = 2000.into();
        assert_eq!(connection_identity(&local), id);
        for key in [
            "host",
            "sshPort",
            "username",
            "identityFile",
            "remotePort",
            "rosDomainId",
            "rosSetupScript",
            "commandTopic",
            "statusTopic",
            "jointStateTopic",
        ] {
            let mut other = profile.clone();
            other[key] = "changed".into();
            assert_ne!(connection_identity(&other), id);
        }
        assert!(connection_identity(&Value::Null).is_none());
    }

    #[test]
    fn unknown_or_malformed_state_stops_renewal_and_requests_cancel() {
        for state in [
            serde_json::json!({"task_phase":"uncertain","terminal":false}),
            serde_json::json!({"task_phase":"unrecognized","terminal":false}),
            serde_json::json!({"task_phase":"running","terminal":"false"}),
        ] {
            let (tasks, _, now) = started();
            let mut value = state;
            value["op"] = "trajectory_task_state".into();
            value["command_id"] = "direct-1".into();
            tasks.observe(1, &value);
            assert_eq!(tasks.snapshot().unwrap().phase, Phase::Uncertain);
            assert_eq!(
                tasks.poll(1, now).unwrap().message["op"],
                "trajectory_cancel"
            );
        }
    }
}

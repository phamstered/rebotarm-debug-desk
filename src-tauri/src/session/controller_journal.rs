//! Bound remote completion proof for one Controller operation. Only submit can
//! execute, and the native worker calls it exactly once. All recovery is query.
use crate::ConnectionProfile;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Read, process::Stdio, time::Duration};
use tokio::io::AsyncWriteExt;

pub fn new_id() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|e| format!("无法生成 Controller 任务编号：{e}"))?;
    Ok(format!(
        "controller-{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ))
}
pub fn new_arm_id() -> Result<String, String> {
    Ok(new_id()?.replacen("controller-", "arm-mode-", 1))
}
pub fn new_collection_id() -> Result<String, String> {
    Ok(new_id()?.replacen("controller-", "collection-", 1))
}
pub fn new_bag_id() -> Result<String, String> {
    Ok(new_id()?.replacen("controller-", "bag-", 1))
}
#[derive(Debug, PartialEq, Eq)]
pub enum Proof {
    Pending,
    Progress(String),
    Unknown,
    Succeeded,
    ManagerSucceeded(Value),
    TrajectorySucceeded(Value),
    CollectionSucceeded(Value),
    BagSucceeded(Value),
    Rejected(String),
    Uncertain(String),
    ArmFailedQuiescent(String),
    TrajectoryStartExited(String),
    ArmPlannerFailed(String),
    ArmStopRejected(String),
    ArmStopWaitExpired(String),
}
pub struct Job {
    id: String,
    hash: String,
    command: Option<String>,
}
/// Recovery data deliberately cannot contain executable command text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ticket {
    pub id: String,
    pub hash: String,
}
impl Ticket {
    pub fn validate(&self) -> Result<(), String> {
        let suffix = self.id.strip_prefix("controller-")
            .or_else(|| self.id.strip_prefix("arm-mode-"))
            .or_else(|| self.id.strip_prefix("collection-"))
            .or_else(|| self.id.strip_prefix("bag-"));
        let hex = |s: &str, n| s.len() == n && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if !suffix.is_some_and(|s| hex(s, 48)) || !hex(&self.hash, 64) {
            return Err("远端任务恢复编号或摘要无效".into());
        }
        Ok(())
    }
}
impl Job {
    pub fn ticket(&self) -> Ticket {
        Ticket { id: self.id.clone(), hash: self.hash.clone() }
    }
    pub fn recover(ticket: Ticket) -> Result<Self, String> {
        ticket.validate()?;
        Ok(Self { id: ticket.id, hash: ticket.hash, command: None })
    }
    pub fn new(id: String, command: String) -> Result<Self, String> {
        let suffix = id.strip_prefix("controller-").or_else(|| id.strip_prefix("arm-mode-")).or_else(|| id.strip_prefix("collection-")).or_else(|| id.strip_prefix("bag-"));
        let limit = if id.starts_with("arm-mode-") || id.starts_with("collection-") { 131072 } else { 32768 };
        if !suffix.is_some_and(|value| value.len() == 48 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            || command.is_empty() || command.len() > limit || command.contains('\0')
        {
            return Err("Controller 远端任务参数无效".into());
        }
        Ok(Self {
            id,
            hash: format!("{:x}", Sha256::digest(command.as_bytes())),
            command: Some(command),
        })
    }
    fn query_request(&self) -> Value {
        json!({"op":"query","id":self.id,"command_hash":self.hash})
    }
    fn submission(&mut self) -> Result<Value, String> {
        let command = self
            .command
            .take()
            .ok_or("Controller 切换已提交；只允许查询，禁止重发")?;
        Ok(json!({"op":"submit","id":self.id,"command_hash":self.hash,"command":command}))
    }
    pub async fn submit(&mut self, profile: &ConnectionProfile) -> Result<Proof, String> {
        let request = self.submission()?;
        self.exchange(profile, request).await
    }
    pub async fn query(&self, profile: &ConnectionProfile) -> Result<Proof, String> {
        let mut request = self.query_request();
        if self.id.starts_with("arm-mode-") { request["audit_domain"] = json!(profile.ros_domain_id); }
        self.exchange(profile, request).await
    }
    /// Manual recovery needs proof the submitting shell has ended, even when
    /// its supervised Controller remains alive. This never grants automatic
    /// release: the caller must still obtain post-completion DISABLE feedback.
    pub async fn ended_for_manual_exit(&self, profile: &ConnectionProfile) -> Result<bool, String> {
        let mut request = self.query_request();
        request["audit_domain"] = json!(profile.ros_domain_id);
        self.manual_exit_proof(&self.exchange_value(profile, request).await?)
    }
    fn manual_exit_proof(&self, value: &Value) -> Result<bool, String> {
        self.proof(value)?; // validate exact version, ID, hash and record shape
        Ok(self.id.starts_with("arm-mode-") && (
            (value["phase"] == "rejected" && value["started"] == false) ||
            (value["started"] == true && value["timed_out"] == false &&
                (value["phase"] == "succeeded" && value["exit_code"] == 0 ||
                 value["phase"] == "uncertain" && value["exit_code"].as_u64()
                    .is_some_and(|code| (1..=255).contains(&code))))))
    }
    fn proof(&self, value: &Value) -> Result<Proof, String> {
        if value["version"] != 1 || value["id"] != self.id || value["command_hash"] != self.hash {
            return Err("Controller 远端记录的版本、编号或命令摘要不匹配".into());
        }
        let mut detail = value["message"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(512)
            .collect::<String>();
        let stage = value["progress"].as_str().and_then(crate::arm_workflow::stage_line);
        if self.id.starts_with("arm-mode-") && value["phase"] == "uncertain" {
            if let Some(progress) = &stage {
                let step: String = progress.message.chars().take(80).collect();
                detail = format!("阶段 {} · {step}。{detail}", progress.stage);
            }
        }
        match value["phase"].as_str() {
            Some("unknown") => Ok(Proof::Unknown),
            Some("reserved") if value["started"] == false => Ok(Proof::Pending),
            Some("running") if value["started"] == true => Ok(value["progress"].as_str().filter(|line| line.len() <= 2048).map(|line| Proof::Progress(line.into())).unwrap_or(Proof::Pending)),
            Some("succeeded")
                if value["started"] == true
                    && value["exit_code"] == 0
                    && value["timed_out"] == false =>
            {
                if self.id.starts_with("collection-") || self.id.starts_with("bag-") {
                    let receipt = value.get("receipt").filter(|v| v.is_object() && v.to_string().len() <= 1024)
                        .ok_or("采集完成记录缺少有效回执")?;
                    Ok(if self.id.starts_with("bag-") { Proof::BagSucceeded(receipt.clone()) } else { Proof::CollectionSucceeded(receipt.clone()) })
                } else if self.id.starts_with("arm-mode-") && value["receipt"].is_object() {
                    let receipt = &value["receipt"];
                    if receipt.to_string().len() > 1024 { return Err("Manager 回执过大".into()); }
                    Ok(if receipt["kind"] == "trajectory_drive" { Proof::TrajectorySucceeded(receipt.clone()) } else { Proof::ManagerSucceeded(receipt.clone()) })
                } else { Ok(Proof::Succeeded) }
            }
            Some("rejected") if value["started"] == false => Ok(Proof::Rejected(detail)),
            Some("uncertain") if value["started"] == true => {
                if self.id.starts_with("arm-mode-") && value["timed_out"] == false
                    && value["exit_code"] == 1
                    && value["recovery"] == json!({"kind":"planner_failed","schema_version":1}) {
                    Ok(Proof::ArmPlannerFailed(detail))
                } else if self.id.starts_with("arm-mode-") && value["timed_out"] == false
                    && value["exit_code"] == 1
                    && value["recovery"] == json!({"kind":"stop_rejected","schema_version":1}) {
                    Ok(Proof::ArmStopRejected(detail))
                } else if self.id.starts_with("arm-mode-") && value["timed_out"] == false
                    && value["exit_code"] == 1
                    && value["recovery"] == json!({"kind":"stop_wait_expired","schema_version":1}) {
                    Ok(Proof::ArmStopWaitExpired(detail))
                } else if self.id.starts_with("arm-mode-") && value["arm_quiescent"] == true
                    && value["timed_out"] == false
                    && value["exit_code"].as_u64().is_some_and(|code| (1..=255).contains(&code)) {
                    // The fixed wrapper reserves 73 for a reaped managed
                    // supervisor that exited 1 before its self-check passed.
                    if value["exit_code"] == 73 && value.get("recovery").is_none()
                        && value.get("receipt").is_none()
                        && stage.is_some_and(|p| p.stage == "startup")
                    {
                        Ok(Proof::TrajectoryStartExited(detail))
                    } else {
                        Ok(Proof::ArmFailedQuiescent(detail))
                    }
                } else { Ok(Proof::Uncertain(detail)) }
            },
            _ => Err("Controller 远端完成记录无效".into()),
        }
    }
    async fn exchange(&self, profile: &ConnectionProfile, payload: Value) -> Result<Proof, String> {
        self.proof(&self.exchange_value(profile, payload).await?)
    }
    async fn exchange_value(&self, profile: &ConnectionProfile, payload: Value) -> Result<Value, String> {
        let remote = remote_command();
        let request = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
        let output = tokio::time::timeout(Duration::from_secs(15), async {
            let mut child = crate::ssh_base(profile)
                .kill_on_drop(true)
                .arg("-o")
                .arg("BatchMode=yes")
                .arg(crate::ssh_target(profile))
                .arg(remote)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Controller 记录 SSH 启动失败：{e}"))?;
            let mut stdin = child.stdin.take().ok_or("Controller 记录请求输入不可用")?;
            stdin.write_all(&request).await.map_err(|e| e.to_string())?;
            drop(stdin);
            child.wait_with_output().await.map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "Controller 记录 SSH 超时；仅查询恢复，不重发切换".to_string())??;
        if !output.status.success() {
            return Err(format!(
                "Controller 记录查询未确认：{}",
                crate::ros_control_error(&String::from_utf8_lossy(&output.stderr))
            ));
        }
        if output.stdout.len() > 16384 {
            return Err("Controller 远端记录超过大小限制".into());
        }
        serde_json::from_slice(&output.stdout).map_err(|e| format!("Controller 记录 JSON 无效：{e}"))
    }
}

fn remote_command() -> String {
    let script = include_str!("../controller_remote.py");
    format!("python3 -c '{}'", script.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_exit_accepts_bound_normal_failure_without_weakening_automatic_recovery() {
        let job = Job::new(new_arm_id().unwrap(), "exit 1".into()).unwrap();
        let value = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
            "started":true,"exit_code":1,"timed_out":false,"arm_quiescent":false});
        assert!(job.manual_exit_proof(&value).unwrap());
        assert!(matches!(job.proof(&value).unwrap(), Proof::Uncertain(_)));
        for (key, invalid) in [("phase",json!("running")), ("phase",json!("unknown")),
            ("timed_out",json!(true)), ("timed_out",json!(null)), ("exit_code",json!(-9)),
            ("exit_code",json!(null)), ("exit_code",json!(0)), ("exit_code",json!(256))] {
            let mut changed=value.clone(); changed[key]=invalid;
            assert!(!job.manual_exit_proof(&changed).unwrap());
        }
        for key in ["id", "command_hash", "version"] {
            let mut changed=value.clone(); changed[key]=json!("wrong");
            assert!(job.manual_exit_proof(&changed).is_err());
        }
        let other=Job::new(new_id().unwrap(), "exit 1".into()).unwrap();
        let mut changed=value; changed["id"]=json!(other.id); changed["command_hash"]=json!(other.hash);
        assert!(!other.manual_exit_proof(&changed).unwrap());
    }

    #[test]
    fn stop_rejection_requires_exact_receipt_bound_to_normal_arm_exit() {
        let job = Job::new(new_arm_id().unwrap(), "exit 1".into()).unwrap();
        let value = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
            "started":true,"exit_code":1,"timed_out":false,"arm_quiescent":false,
            "recovery":{"kind":"stop_rejected","schema_version":1},"message":"RETURN refused"});
        assert!(matches!(job.proof(&value).unwrap(), Proof::ArmStopRejected(_)));
        for (key, invalid) in [("timed_out",json!(true)),("exit_code",json!(124)),
            ("exit_code",json!(-9)),("exit_code",json!(0)),("recovery",json!(null)),
            ("recovery",json!({"kind":"stop_rejected","schema_version":2})),
            ("recovery",json!({"kind":"stop_rejected","schema_version":1,"extra":true}))] {
            let mut changed = value.clone(); changed[key] = invalid;
            assert!(matches!(job.proof(&changed).unwrap(), Proof::Uncertain(_)));
        }
        for key in ["id", "command_hash"] {
            let mut changed = value.clone(); changed[key] = json!("wrong");
            assert!(job.proof(&changed).is_err());
        }
        let other = Job::new(new_id().unwrap(), "exit 1".into()).unwrap();
        let mut changed = value; changed["id"] = json!(other.id); changed["command_hash"] = json!(other.hash);
        assert!(matches!(other.proof(&changed).unwrap(), Proof::Uncertain(_)));
    }
    #[test]
    fn stop_wait_expiry_requires_exact_receipt_bound_to_normal_arm_exit() {
        let job = Job::new(new_arm_id().unwrap(), "exit 1".into()).unwrap();
        let value = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
            "started":true,"exit_code":1,"timed_out":false,"arm_quiescent":false,
            "recovery":{"kind":"stop_wait_expired","schema_version":1},"message":"RETURN still active"});
        assert!(matches!(job.proof(&value).unwrap(), Proof::ArmStopWaitExpired(_)));
        for (key, invalid) in [("timed_out",json!(true)),("exit_code",json!(124)),
            ("exit_code",json!(-9)),("exit_code",json!(0)),("recovery",json!(null)),
            ("recovery",json!({"kind":"stop_wait_expired","schema_version":2})),
            ("recovery",json!({"kind":"stop_wait_expired","schema_version":1,"extra":true}))] {
            let mut changed = value.clone(); changed[key] = invalid;
            assert!(matches!(job.proof(&changed).unwrap(), Proof::Uncertain(_)));
        }
        for key in ["id", "command_hash"] {
            let mut changed = value.clone(); changed[key] = json!("wrong");
            assert!(job.proof(&changed).is_err());
        }
        let other = Job::new(new_id().unwrap(), "exit 1".into()).unwrap();
        let mut changed = value; changed["id"] = json!(other.id); changed["command_hash"] = json!(other.hash);
        assert!(matches!(other.proof(&changed).unwrap(), Proof::Uncertain(_)));
    }
    #[test]
    fn only_explicit_normal_planner_failure_is_settled_with_live_controllers() {
        let job = Job::new(new_arm_id().unwrap(), "exit 1".into()).unwrap();
        let value = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
            "started":true,"exit_code":1,"timed_out":false,"arm_quiescent":false,
            "recovery":{"kind":"planner_failed","schema_version":1},"message":"planner failed"});
        assert!(matches!(job.proof(&value).unwrap(), Proof::ArmPlannerFailed(_)));
        for (key, invalid) in [("timed_out",json!(true)),("exit_code",json!(124)),("exit_code",json!(-9)),
            ("recovery",json!(null)),("recovery",json!({"kind":"planner_failed","schema_version":2})),
            ("recovery",json!({"kind":"controller_failed","schema_version":1}))] {
            let mut changed = value.clone(); changed[key] = invalid;
            assert!(matches!(job.proof(&changed).unwrap(), Proof::Uncertain(_)));
        }
        let other = Job::new(new_id().unwrap(), "exit 1".into()).unwrap();
        let mut changed = value; changed["id"] = json!(other.id); changed["command_hash"] = json!(other.hash);
        assert!(matches!(other.proof(&changed).unwrap(), Proof::Uncertain(_)));
    }
    #[test]
    fn startup_exit_requires_bound_failure_stage_and_live_absence_audit() {
        let job = Job::new(new_arm_id().unwrap(), "exit 73".into()).unwrap();
        let record = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
            "started":true,"exit_code":73,"timed_out":false,"arm_quiescent":true,
            "progress":"ARM_STAGE|startup|[5/9] Controller Manager",
            "message":"首次错误：POS_VEL lease expired"});
        let Proof::TrajectoryStartExited(detail) = job.proof(&record).unwrap() else { panic!() };
        assert!(detail.contains("[5/9]") && detail.contains("lease expired"));
        for (key, bad) in [("exit_code", json!(1)), ("exit_code", json!(-9)),
            ("timed_out", json!(true)), ("arm_quiescent", json!(false)),
            ("recovery", json!({})), ("receipt", json!({})),
            ("progress", json!("ARM_STAGE|planner|[5/9] Controller Manager")),
            ("progress", Value::Null), ("command_hash", json!("unbound"))] {
            let mut value = record.clone();
            value[key] = bad;
            assert!(!matches!(job.proof(&value), Ok(Proof::TrajectoryStartExited(_))), "{key}");
        }
    }
    #[test]
    fn only_known_failed_quiescent_arm_jobs_allow_post_failure_disable_recovery() {
        for arm in [true, false] {
            let job = Job::new(if arm { new_arm_id().unwrap() } else { new_id().unwrap() }, "exit 1".into()).unwrap();
            let value = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"uncertain",
                "started":true,"exit_code":1,"timed_out":false,"arm_quiescent":true,"message":"failed"});
            assert_eq!(matches!(job.proof(&value).unwrap(), Proof::ArmFailedQuiescent(_)), arm);
            for (key, invalid) in [("timed_out",json!(true)),("exit_code",json!(null)),("exit_code",json!(-9)),("arm_quiescent",json!(false))] {
                let mut changed = value.clone(); changed[key] = invalid;
                assert!(matches!(job.proof(&changed).unwrap(), Proof::Uncertain(_)));
            }
        }
    }

    #[test]
    fn persisted_ticket_is_query_only_and_rejects_executable_or_malformed_fields() {
        let job = Job::new(new_bag_id().unwrap(), "echo never replay".into()).unwrap();
        let value = serde_json::to_value(job.ticket()).unwrap();
        let mut restored = Job::recover(serde_json::from_value(value.clone()).unwrap()).unwrap();
        assert!(restored.submission().is_err());
        assert_eq!(restored.query_request(), job.query_request());
        assert!(restored.query_request().get("command").is_none());
        let mut injected = value.clone(); injected["command"] = json!("touch unexpected");
        assert!(serde_json::from_value::<Ticket>(injected).is_err());
        for (key, bad) in [("id", json!("bag-../bad")), ("hash", json!("0".repeat(63))), ("hash", json!("Z".repeat(64)))] {
            let mut invalid = value.clone(); invalid[key] = bad;
            assert!(Job::recover(serde_json::from_value(invalid).unwrap()).is_err());
        }
    }
    #[test]
    fn bag_success_requires_bound_receipt_and_cannot_repeat_submission() {
        let mut job=Job::new(new_bag_id().unwrap(),"echo bag".into()).unwrap();
        let request=job.submission().unwrap();assert!(job.submission().is_err());
        let mut proof=json!({"version":1,"id":request["id"],"command_hash":request["command_hash"],
            "phase":"succeeded","started":true,"exit_code":0,"timed_out":false});
        assert!(job.proof(&proof).is_err());
        proof["receipt"]=json!({"kind":"play"});
        assert_eq!(job.proof(&proof).unwrap(),Proof::BagSucceeded(proof["receipt"].clone()));
        proof["command_hash"]=json!("wrong");assert!(job.proof(&proof).is_err());
    }
    #[test]
    fn collection_success_requires_its_bound_receipt_and_submission_is_one_shot() {
        assert!(Job::new(new_collection_id().unwrap(), "x".repeat(131073)).is_err());
        let mut job = Job::new(new_collection_id().unwrap(), "echo receipt".into()).unwrap();
        assert!(job.submission().is_ok()); assert!(job.submission().is_err());
        let mut proof = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"succeeded","started":true,"exit_code":0,"timed_out":false});
        assert!(job.proof(&proof).is_err());
        proof["receipt"] = json!({"state":"idle"});
        assert_eq!(job.proof(&proof).unwrap(), Proof::CollectionSucceeded(json!({"state":"idle"})));
        proof["command_hash"] = json!("a".repeat(64)); assert!(job.proof(&proof).is_err());
        assert!(job.query_request().get("command").is_none());
    }
    #[test]
    fn arm_policy_binds_large_command_and_progress_to_a_distinct_operation_id() {
        assert!(Job::new(new_id().unwrap(), "x".repeat(32769)).is_err());
        assert!(Job::new(new_arm_id().unwrap(), "x".repeat(131073)).is_err());
        let mut job = Job::new(new_arm_id().unwrap(), "x".repeat(40000)).unwrap();
        assert!(job.submission().is_ok()); assert!(job.submission().is_err());
        let progress = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"running","started":true,"progress":"ARM_STAGE|verify|checking"});
        assert_eq!(job.proof(&progress).unwrap(), Proof::Progress("ARM_STAGE|verify|checking".into()));
        let mut other=progress.clone(); other["id"]=json!(new_id().unwrap()); assert!(job.proof(&other).is_err());
        assert!(job.query_request().get("command").is_none());
    }
    #[test]
    fn recovery_query_cannot_execute_and_proof_is_bound_to_id_and_full_command() {
        let id = new_id().unwrap();
        assert_ne!(id, new_id().unwrap());
        let mut job = Job::new(id, "echo fixture".into()).unwrap();
        assert_eq!(job.submission().unwrap()["command"], "echo fixture");
        assert!(job.submission().is_err());
        assert!(job.query_request().get("command").is_none());
        let success = json!({"version":1,"id":job.id,"command_hash":job.hash,"phase":"succeeded","started":true,"exit_code":0,"timed_out":false});
        assert_eq!(job.proof(&success).unwrap(), Proof::Succeeded);
        for (key, value) in [
            ("id", json!(new_id().unwrap())),
            ("command_hash", json!("0".repeat(64))),
            ("exit_code", json!(1)),
            ("started", json!(false)),
            ("timed_out", json!(true)),
            ("version", json!(2)),
        ] {
            let mut invalid = success.clone();
            invalid[key] = value;
            assert!(job.proof(&invalid).is_err());
        }
        let mut pending = success.clone();
        pending["phase"] = json!("unknown");
        assert_eq!(job.proof(&pending).unwrap(), Proof::Unknown);
        pending["phase"] = json!("rejected");
        assert!(job.proof(&pending).is_err());
        pending["started"] = json!(false);
        assert!(matches!(job.proof(&pending), Ok(Proof::Rejected(_))));
    }
    #[test]
    fn quoted_remote_helper_accepts_json_stdin_and_missing_query_has_no_side_effect() {
        use std::io::Write;
        let job = Job::new(new_id().unwrap(), "echo do-not-execute".into()).unwrap();
        let home = std::env::temp_dir().join(new_id().unwrap());
        assert!(!home.exists());
        let mut child = std::process::Command::new("bash")
            .arg("-c")
            .arg(remote_command())
            .env("HOME", &home)
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&job.query_request()).unwrap())
            .unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(
            job.proof(&serde_json::from_slice(&result.stdout).unwrap())
                .unwrap(),
            Proof::Unknown
        );
        assert!(!home.exists());
    }
    #[test]
    fn actual_journal_subprocess_regressions_run_without_ros_or_ssh() {
        let output = std::process::Command::new("python3")
            .arg("tests/test_controller_remote.py")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

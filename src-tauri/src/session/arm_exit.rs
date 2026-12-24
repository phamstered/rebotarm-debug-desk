//! Shared shutdown evidence. Only explicit exits can issue a stop. A failed
//! managed startup may observe existing shutdown proof, never create it.
use super::{
    controller_task::same_profile,
    motor_task::{sequence_covers, Context, Motor},
    motor_v2_task::Evidence,
    runtime::Runtime,
};
use serde_json::Value;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

// A delayed frame from before cleanup (or from before the current connection)
// must not authorize a stop or report success. Both subscriptions run natively.
fn paired(ctx: &Context, since: Instant, now: Instant) -> Option<(&Evidence, u32)> {
    let status = ctx.status.as_ref()?;
    let drive = ctx.control.as_ref()?;
    let v = &drive.value;
    let seq = u32::try_from(v["last_command_sequence"].as_u64()?).ok()?;
    let age = Duration::from_millis(v["age_ms"].as_u64()?)
        .saturating_add(now.saturating_duration_since(drive.at));
    (status.at >= since
        && drive.at >= since
        && drive.fresh(now)
        && now.saturating_duration_since(status.at) < Duration::from_millis(500)
        && age < Duration::from_millis(500)
        && status.sequence == seq
        && status.mode == 3
        && status.fault_code == Some(0)
        && v["mode"] == 3
        && v["fault_code"] == 0
        && v["switching"] == false
        && matches!(v["operation_state"].as_u64(), Some(0 | 2..=4))
        && v["control_epoch"].as_u64()? != 0
        && v["lease_id"] == 0
        && v["disabled_verified"].is_boolean()
        && v["enabled_joint_mask"].as_u64()? <= 127)
        .then_some((drive, seq))
}

/// The remote process audit must precede both new samples. Keep the exact
/// hardware generation and sequence observed at the audit boundary.
pub(super) struct StartupFence {
    since: Instant,
    boot: String,
    generation: u64,
    operation: u64,
    owner: String,
    sequence: u32,
    hardware_stamp: u64,
    drive_stamp: u64,
}

impl StartupFence {
    fn capture(ctx: &Context, boot: Option<&str>) -> Result<Self, String> {
        let s = ctx.status.as_ref().ok_or("缺少硬件反馈")?;
        let d = ctx.control.as_ref().ok_or("缺少驱动反馈")?;
        if Some(d.boot.as_str()) != boot || !d.fresh(Instant::now()) {
            return Err("STM32 启动身份已变更或驱动反馈过期".into());
        }
        Ok(Self {
            since: Instant::now(),
            boot: d.boot.clone(),
            generation: d.value["control_epoch"].as_u64().ok_or("缺少驱动代次")?,
            operation: d.value["operation_id"].as_u64().ok_or("缺少驱动操作编号")?,
            owner: d.value["owner_source_id"].as_str().ok_or("缺少驱动来源")?.into(),
            sequence: s.sequence,
            hardware_stamp: s.stamp,
            drive_stamp: d.stamp,
        })
    }

    pub(super) fn confirmed(&self, ctx: &Context, now: Instant) -> Result<bool, String> {
        let s = ctx.status.as_ref().ok_or("缺少硬件反馈")?;
        let d = ctx.control.as_ref().ok_or("缺少驱动反馈")?;
        let v = &d.value;
        if d.boot != self.boot || v["control_epoch"] != self.generation
            || v["operation_id"] != self.operation || v["owner_source_id"] != self.owner
            || s.sequence != self.sequence || v["last_command_sequence"] != self.sequence
        {
            return Err("核验期间 STM32 身份、驱动代次、操作编号、来源或指令序列变化".into());
        }
        if self.sequence == 0 || v["protocol_version"] != 4 || !d.disabled()
            || s.mode != 3 || s.fault_code != Some(0) || v["fault_code"] != 0
            || v["error_code"] != 0 || v["reject_code"] != 0
            || !matches!(v["operation_state"].as_u64(), Some(0 | 2))
        {
            return Err(format!(
                "关闭证据不完整，序列={}，模式={}/{}，使能掩码={}，关闭确认={}，租约={}，故障={}，驱动错误={}，拒绝码={}",
                s.sequence, s.mode, v["mode"], v["enabled_joint_mask"], v["disabled_verified"],
                v["lease_id"], v["fault_code"], v["error_code"], v["reject_code"]
            ));
        }
        Ok(s.stamp > self.hardware_stamp && d.stamp > self.drive_stamp
            && paired(ctx, self.since, now).is_some())
    }
}

/// Called only by the live managed startup after the bound, read-only
/// journal query proved that both supervisor and command owners have exited.
pub(super) async fn settle_failed_start(
    hub: &Runtime, id: u64, epoch: u64, label: &str, profile: &crate::ConnectionProfile,
    boot: Option<&str>,
) -> Result<u32, String> {
    let ctx = hub.tasks.arm_exit_context(id, epoch).ok_or("原启动任务已变更或正在停止")?;
    let fence = StartupFence::capture(&ctx, boot)?;
    loop {
        if fence.since.elapsed() >= Duration::from_secs(1) {
            return Err("未收到进程退出后的新鲜 HardwareStatus 和 MotorControlStatus 关闭证据".into());
        }
        if hub.with_mode_owner(label, profile, |owner| {
            hub.tasks.finish_failed_start(id, &owner, &fence)
        })? {
            return Ok(fence.sequence);
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn acknowledge(proof: &mut Motor, epoch: u64, previous: u32, ack: &Value) -> Result<(), String> {
    super::finite_recovery::disable_ack(ack)?;
    let sent = ack["sequence"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n != 0)
        .ok_or("DISABLE 回执序列无效")?;
    if previous != 0 && (sent == previous || !sequence_covers(sent, previous)) {
        return Err("DISABLE 回执序列未推进".into());
    }
    proof.acknowledge_disable(epoch, ack);
    Ok(())
}

// Only a running, hash-matched exit journal can request this handshake.
// The marker carries no authority on its own: check both live streams again
// in the transport queue, and never resend when the same progress is polled.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct DrainRequest {
    boot: u64,
    generation: u32,
    sequence: u32,
    stamp: u64,
}

impl DrainRequest {
    pub(super) fn parse(line: &str) -> Option<Self> {
        let fields = line.strip_prefix("ARM_STAGE|cleanup|DISABLE_PROOF ")?;
        let mut parts = fields.split(' ');
        let boot = parts.next()?.parse().ok()?;
        let generation = parts.next()?.parse().ok()?;
        let sequence = parts.next()?.parse().ok()?;
        let stamp = parts.next()?.parse().ok()?;
        (parts.next().is_none() && boot != 0 && generation != 0 && stamp != 0)
            .then_some(Self { boot, generation, sequence, stamp })
    }

    fn matches(self, drive: &Evidence) -> bool {
        drive.boot.parse().ok() == Some(self.boot)
            && drive.value["control_epoch"] == self.generation
            && drive.value["protocol_version"] == 4
            && drive.value["enabled_joint_mask"] == 0
    }
}

#[derive(Clone, Copy)]
pub(super) enum ExitCheck {
    Final,
    BeforeDrain(DrainRequest),
    AfterDrain(DrainRequest),
}

impl ExitCheck {
    fn permits(self, drive: &Evidence, sequence: u32) -> bool {
        match self {
            Self::Final => true,
            // Both samples use the same firmware clock. A delayed SSH reply
            // must not authorize a write past the observer's 10 s window.
            Self::BeforeDrain(req) => req.matches(drive) && req.sequence == sequence
                && drive.stamp.checked_sub(req.stamp).is_some_and(|ns| (1..5_000_000_000).contains(&ns)),
            Self::AfterDrain(_) => false,
        }
    }
}

pub(super) async fn verify(
    hub: &Runtime,
    id: u64,
    epoch: u64,
    profile: &Value,
    initial_boot: Option<&str>,
    check: ExitCheck,
) -> Result<(), String> {
    let completed = !matches!(check, ExitCheck::BeforeDrain(_));
    let request = match check {
        ExitCheck::Final => None,
        ExitCheck::BeforeDrain(req) | ExitCheck::AfterDrain(req) => {
            if initial_boot.and_then(|b| b.parse().ok()) != Some(req.boot) {
                return Err("缺少原 STM32 启动身份或启动身份已改变，不补发 DISABLE".into());
            }
            Some(req)
        }
    };
    let since = Instant::now();
    let mut boot = initial_boot.map(str::to_owned);
    let mut pending: Option<(Motor, u64)> = None;
    let result = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let session = hub.context();
            if session["epoch"] != epoch
                || session["connected"] != true
                || !same_profile(profile, &session["profile"])
            {
                return Err("连接已改变，需在原机器人上重新确认退出".into());
            }
            let ctx = hub
                .tasks
                .live_exit_context(id, epoch, completed)
                .ok_or("退出任务已变更或被中止")?;
            if let Some(current) = &ctx.control {
                if boot.get_or_insert_with(|| current.boot.clone()) != &current.boot {
                    return Err("核验期间 STM32 已重启，请重新确认退出".into());
                }
                if pending
                    .as_ref()
                    .is_some_and(|(_, expected)| current.value["control_epoch"] != *expected)
                {
                    return Err("发送 DISABLE 后控制会话已改变，请重新确认退出".into());
                }
            }
            let now = Instant::now();
            if let Some((drive, seq)) = paired(&ctx, since, now) {
                if request.is_some_and(|req| !req.matches(drive)) {
                    return Err("关闭回执与原控制代次或七轴状态不符，保留占用".into());
                }
                if let Some(req) = request {
                    if req.sequence != 0 && (seq == 0 || !sequence_covers(seq, req.sequence)) {
                        return Err("关闭回执序列倒退，保留占用".into());
                    }
                    if drive.stamp <= req.stamp {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        continue;
                    }
                }
                if seq != 0 && drive.disabled() {
                    if pending
                        .as_ref()
                        .is_none_or(|(motor, _)| motor.stopped(Some(&ctx), now))
                    {
                        return Ok(());
                    }
                } else if pending.is_none() && check.permits(drive, seq) {
                    let mut proof = Motor::start(Some(&ctx), epoch, now)?;
                    proof.stopping(Some(&ctx), epoch, now);
                    let tasks = hub.tasks.clone();
                    let expected_boot = drive.boot.clone();
                    let expected_epoch = drive.value["control_epoch"]
                        .as_u64()
                        .ok_or("缺少控制会话编号")?;
                    let permit = Arc::new(move || {
                        tasks.live_exit_context(id, epoch, completed).is_some_and(|current| {
                            paired(&current, since, Instant::now()).is_some_and(|(e, s)| {
                                check.permits(e, s)
                                    && e.boot == expected_boot
                                    && e.value["control_epoch"] == expected_epoch
                                    && s == seq
                                    && (s == 0 || !e.disabled())
                            })
                        })
                    });
                    let ack = hub.send_arm_exit_disable(epoch, profile, permit).await?;
                    acknowledge(&mut proof, epoch, seq, &ack)?;
                    pending = Some((proof, expected_epoch));
                }
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await;
    result.unwrap_or_else(|_| {
        let detail = hub
            .tasks
            .live_exit_context(id, epoch, completed)
            .and_then(|ctx| {
                let status = ctx.status?;
                let drive = ctx.control?;
                let value = &drive.value;
                Some(format!(
                    "硬件序列={}，驱动序列={}，关闭确认={}，使能掩码={}，租约={}，故障码={}",
                    status.sequence,
                    value["last_command_sequence"],
                    value["disabled_verified"],
                    value["enabled_joint_mask"],
                    value["lease_id"],
                    value["fault_code"]
                ))
            })
            .unwrap_or_else(|| "缺少本次退出对应的硬件或驱动反馈".to_string());
        Err(format!("等待 STM32 七轴关闭回执超时。{detail}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn drain_marker_must_be_exact_and_newer_feedback_must_arrive_in_time() {
        let line = "ARM_STAGE|cleanup|DISABLE_PROOF 99 7 0 100";
        let req = DrainRequest::parse(line).unwrap();
        assert!(DrainRequest::parse(&format!("{line} extra")).is_none());
        assert!(DrainRequest::parse(&line.replace("cleanup", "startup")).is_none());
        let mut drive = feedback(Instant::now()).control.unwrap();
        drive.boot = "99".into();
        drive.value["protocol_version"] = json!(4);
        drive.value["control_epoch"] = json!(7);
        drive.value["enabled_joint_mask"] = json!(0);
        for stamp in [1, 100, 101, 5_000_000_100] {
            drive.stamp = stamp;
            assert_eq!(ExitCheck::BeforeDrain(req).permits(&drive, 0), stamp == 101);
            assert!(!ExitCheck::BeforeDrain(req).permits(&drive, 1));
            assert!(!ExitCheck::AfterDrain(req).permits(&drive, 0));
        }
    }

    fn feedback(now: Instant) -> Context {
        let mut ctx = Context::new(1, &json!({"host":"fixture","statusTopic":"/status"})).unwrap();
        ctx.observe(1, &json!({"op":"topic_message","topic":"/status","data":{
            "last_command_sequence":1,"mode":3,"fault_code":0,"header":{"stamp":{"sec":1,"nanosec":0}}
        }}), now);
        let mut caps = super::super::motor_v2_task::tests::caps();
        caps["operation_state"] = json!(0);
        ctx.observe(
            1,
            &json!({"op":"motor_control_status","motor_control":caps}),
            now,
        );
        ctx
    }

    #[test]
    fn only_fresh_matching_idle_feedback_can_authorize_exit() {
        let now = Instant::now();
        let ctx = feedback(now);
        assert!(paired(&ctx, now, now).unwrap().0.disabled());
        let later = now + Duration::from_millis(500);
        assert!(paired(&ctx, now, later).is_none());
        assert!(paired(&ctx, now + Duration::from_millis(1), now).is_none());
        for (key, invalid) in [
            ("age_ms", json!(500)),
            ("fault_code", json!(11)),
            ("mode", json!(1)),
            ("lease_id", json!(6)),
            ("switching", json!(true)),
            ("control_epoch", json!(0)),
            ("operation_state", json!(1)),
            ("last_command_sequence", json!(2)),
            ("disabled_verified", Value::Null),
            ("enabled_joint_mask", json!(128)),
        ] {
            let mut other = ctx.clone();
            other.control.as_mut().unwrap().value[key] = invalid;
            assert!(paired(&other, now, now).is_none(), "{key}");
        }
        let mut other = ctx.clone();
        other.status.as_mut().unwrap().fault_code = Some(7);
        assert!(paired(&other, now, now).is_none());
        other.status = None;
        assert!(paired(&other, now, now).is_none());
    }

    #[test]
    fn startup_fence_requires_progress_on_both_streams_and_stable_fault_free_shutdown() {
        let mut ctx = feedback(Instant::now());
        let drive = &mut ctx.control.as_mut().unwrap().value;
        drive["protocol_version"] = json!(4);
        drive["operation_id"] = json!(17);
        drive["error_code"] = json!(0);
        drive["reject_code"] = json!(0);
        assert!(StartupFence::capture(&ctx, None).is_err());
        assert!(StartupFence::capture(&ctx, Some("different")).is_err());
        let fence = StartupFence::capture(&ctx, Some("99")).unwrap();
        let now = Instant::now();
        assert!(!fence.confirmed(&ctx, now).unwrap());
        let status = ctx.status.as_mut().unwrap();
        status.at = now;
        status.stamp += 1;
        assert!(!fence.confirmed(&ctx, now).unwrap());
        let drive = ctx.control.as_mut().unwrap();
        drive.at = now;
        drive.stamp += 1;
        assert!(fence.confirmed(&ctx, now).unwrap());
        assert!(!fence.confirmed(&ctx, now + Duration::from_millis(500)).unwrap());
        for (key, invalid) in [
            ("protocol_version", json!(3)), ("control_epoch", json!(8)),
            ("operation_id", json!(18)), ("owner_source_id", json!("43")),
            ("operation_state", json!(1)), ("operation_state", json!(3)),
            ("switching", json!(true)), ("lease_id", json!(17)),
            ("fault_code", json!(11)), ("error_code", json!(7)), ("reject_code", json!(1)),
            ("enabled_joint_mask", json!(1)), ("disabled_verified", json!(false)),
            ("last_command_sequence", json!(2)), ("mode", json!(0)),
        ] {
            let mut other = ctx.clone();
            other.control.as_mut().unwrap().value[key] = invalid;
            assert!(fence.confirmed(&other, now).is_err(), "{key}");
        }
        let mut reboot = ctx.clone();
        reboot.control.as_mut().unwrap().boot = "100".into();
        assert!(fence.confirmed(&reboot, now).is_err());
        ctx.status.as_mut().unwrap().fault_code = Some(11);
        assert!(fence.confirmed(&ctx, now).is_err());
    }

    #[test]
    fn stop_ack_must_advance_nonzero_sequence_and_cannot_replace_feedback() {
        let now = Instant::now();
        let ctx = feedback(now);
        let mut proof = Motor::start(Some(&ctx), 1, now).unwrap();
        proof.stopping(Some(&ctx), 1, now);
        let ack = |seq: u32| json!({"op":"joint_command_ack","mode":3,"sequence":seq});
        for seq in [0, 1, 2] {
            assert!(acknowledge(&mut proof, 1, 2, &ack(seq)).is_err());
        }
        assert!(acknowledge(&mut proof, 1, u32::MAX, &ack(1)).is_ok());
        assert!(!proof.stopped(Some(&ctx), now));
    }
}

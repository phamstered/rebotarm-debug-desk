//! Native ownership for Bridge's leased Position/Pick and Motor tasks. Request admission,
//! the writer's final permission check, and page migration share one lock.
//! Controller switches and leased direct trajectories share admission. Direct
//! trajectories need a correlated terminal result to release ownership.
use super::{command_queue::SendPermit, windows::WindowToken};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Owner {
    pub epoch: u64,
    pub window: WindowToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Position,
    Pick,
    Gravity,
    Motor,
    Controller,
    ArmMode,
    Trajectory,
    Joint4,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Submitting,
    Running,
    Stopping,
    Uncertain,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    pub id: u64,
    pub epoch: u64,
    pub window: String,
    pub command_id: String,
    pub kind: Kind,
    pub phase: Phase,
    pub message: String,
    pub recovery_error: bool,
}

struct Task {
    snapshot: Snapshot,
    owner: Owner,
    sent: bool,
    admitted: bool,
    stop_pending: bool,
    // A normal Motion cancel remains revocable until the matching terminal.
    // This is local to the original owner and is never restored from disk.
    user_cancel: bool,
    seen: Instant,
    probed: Option<Instant>,
    heartbeat_at: Option<Instant>,
    action_next: u64,
    inflight: Option<u64>,
    motor: Option<super::motor_task::Motor>,
    controller: Option<super::controller_stop::Stop>,
    leased_origin: Option<String>,
    joint4: Option<super::joint4_task::State>,
    leased_durable: bool,
    leased_prepared: bool,
    leased_terminal: bool,
    motor_durable: bool,
    motor_prepared: bool,
    motor_terminal: bool,
    finite_durable: bool,
    finite_prepared: bool,
    finite_restored: bool,
    finite_terminal: Option<super::controller_stop::Outcome>,
}
#[derive(Default)]
struct Inner {
    sequence: u64,
    finite_recovery_enabled: bool,
    motor_recovery_enabled: bool,
    leased_recovery_enabled: bool,
    leased_cleanup_wake: Arc<tokio::sync::Notify>,
    task: Option<Task>,
    automation: Option<Owner>,
    migrations: BTreeSet<String>,
    local_operations: BTreeSet<String>,
    playback_conflicts: BTreeSet<String>,
    playback: bool,
    motor_context: Option<super::motor_task::Context>,
    connection_identity: Option<(u64, String)>,
}

#[derive(Default)]
pub struct Tasks {
    inner: Mutex<Inner>,
    observations: Mutex<Option<std::sync::Weak<super::observations::Observations>>>,
    recovery_error: Mutex<Option<String>>,
}

/// One calibration sequence owns the gaps between its leased position moves.
pub struct Automation { tasks: Arc<Tasks>, owner: Owner }
impl Drop for Automation {
    fn drop(&mut self) {
        self.tasks.lost(Some(&self.owner), "自动标定结束或取消；停止未完成运动");
        let mut inner = self.tasks.inner.lock().unwrap();
        if inner.automation.as_ref() == Some(&self.owner) { inner.automation = None; }
    }
}

pub struct Admission {
    pub ticket: Option<u64>,
    pub permit: Option<SendPermit>,
}
pub struct StopAction {
    pub ticket: u64,
    pub action: u64,
    pub message: Value,
    pub permit: SendPermit,
    pub recovery: bool,
    pub heartbeat: bool,
}
pub struct Migration {
    tasks: Arc<Tasks>,
    label: String,
}
pub struct LocalOperation {
    tasks: Arc<Tasks>,
    label: String,
    playback: bool,
}
impl Drop for LocalOperation {
    fn drop(&mut self) {
        let mut inner = self.tasks.inner.lock().unwrap();
        inner.local_operations.remove(&self.label);
        inner.playback_conflicts.remove(&self.label);
        if self.playback { inner.playback = false; }
    }
}

impl LocalOperation {
    pub fn transfer(&mut self, label: &str) -> Result<(), String> {
        if self.label == label { return Ok(()); }
        let mut inner = self.tasks.inner.lock().unwrap();
        if inner.migrations.contains(label) || inner.local_operations.contains(label) {
            return Err("接管页面正在迁移或已有任务".into());
        }
        inner.local_operations.remove(&self.label);
        if inner.playback_conflicts.remove(&self.label) { inner.playback_conflicts.insert(label.into()); }
        inner.local_operations.insert(label.into());
        self.label = label.into();
        Ok(())
    }
}

impl Drop for Migration {
    fn drop(&mut self) {
        self.tasks
            .inner
            .lock()
            .unwrap()
            .migrations
            .remove(&self.label);
    }
}

fn start_kind(op: &str) -> Option<Kind> {
    match op {
        "position_move" | "position_group_start" => Some(Kind::Position),
        "visual_pick_start" => Some(Kind::Pick),
        "gravity_id_send_goal" => Some(Kind::Gravity),
        "trajectory_command" => Some(Kind::Trajectory),
        "joint4_start" => Some(Kind::Joint4),
        _ => None,
    }
}
fn leased(kind: Kind) -> bool {
    matches!(kind, Kind::Position | Kind::Pick | Kind::Gravity | Kind::Trajectory | Kind::Joint4)
}
fn same_connection(task: &Task, identity: Option<&(u64, String)>, epoch: u64) -> bool {
    !leased(task.snapshot.kind) || identity.is_some_and(|(current_epoch, identity)|
        *current_epoch == epoch && task.leased_origin.as_ref() == Some(identity))
}
fn heartbeat(op: &str) -> bool {
    matches!(op, "position_motion_info" | "visual_pick_status")
}
pub(super) fn actuation(op: &str, message: &Value) -> bool {
    start_kind(op).is_some()
        || matches!(
            op,
            "trajectory_command"
                | "gravity_id_send_goal"
                | "position_group_resume"
                | "position_group_pause"
                | "joint4_capture"
        )
        || super::motor_command::mutation(message)
}
fn stopped(task: &Task) -> bool {
    matches!(task.snapshot.phase, Phase::Stopping | Phase::Uncertain)
}
fn check_owner_timeout(task: &mut Task, now: Instant) {
    if (!stopped(task) || task.user_cancel)
        && now.saturating_duration_since(task.seen) >= Duration::from_secs(5)
    {
        stop(task, "任务所属窗口失联，已请求取消");
    }
}
fn stop(task: &mut Task, reason: &str) {
    if task.motor.as_ref().is_some_and(|m| m.lease_hold) { return; }
    // Owner loss or a protective stop supersedes even a previously sent
    // user cancel. Fence its writer and queue one unmarked cancellation.
    if !stopped(task) || task.user_cancel {
        task.stop_pending = true;
    }
    task.user_cancel = false;
    task.snapshot.phase = Phase::Stopping;
    task.snapshot.message = reason.into();
}

// Terminal evidence freezes this finite operation. Retain its admission and
// migration reservation until the app worker has durably cleared its journal.
fn finite_complete(inner: &mut Inner, outcome: super::controller_stop::Outcome) {
    let task = inner.task.as_mut().unwrap();
    if task.finite_terminal.is_some() { return; }
    task.controller.as_ref().unwrap().finish(outcome);
    if task.finite_durable {
        task.finite_terminal = Some(outcome);
        task.snapshot.phase = Phase::Uncertain;
        task.snapshot.message = "控制操作已核验，等待恢复记录持久化清理；保留占用".into();
    } else {
        inner.task = None;
    }
}

fn motor_complete(inner: &mut Inner) {
    let Some(task) = inner.task.as_mut() else { return; };
    if task.motor_terminal { return; }
    if task.motor_durable {
        task.motor_terminal = true;
        task.snapshot.phase = Phase::Stopping;
        task.snapshot.message = "Motor 已停止或未下发，等待恢复记录清理".into();
    } else {
        inner.task = None;
    }
}

fn leased_complete(inner: &mut Inner) {
    let Some(task) = inner.task.as_mut() else { return; };
    if task.leased_terminal { return; }
    if task.leased_durable {
        task.leased_terminal = true;
        task.snapshot.phase = Phase::Stopping;
        task.snapshot.message = "原任务终态已核验，等待恢复记录清理".into();
        // The single worker may still be completing the previous cleanup.
        // notify_one retains a permit even when no waiter is registered yet.
        inner.leased_cleanup_wake.notify_one();
    } else { inner.task = None; }
}

impl Tasks {
    pub fn recovery_failed(&self, message: String) {
        *self.recovery_error.lock().unwrap() = Some(message);
    }
    pub fn bind_observations(&self, observations: &Arc<super::observations::Observations>) {
        *self.observations.lock().unwrap() = Some(Arc::downgrade(observations));
    }
    pub fn check_activity(&self, check: super::activity::Check<'_>) -> Result<(), String> {
        if !matches!(check, super::activity::Check::Migration(_)) {
            if let Some(error) = self.recovery_error.lock().unwrap().as_ref() { return Err(error.clone()); }
        }
        let observations = self.observations.lock().unwrap().as_ref().and_then(|weak| weak.upgrade());
        if let Some(observations) = observations { super::activity::check(&observations.activity_snapshot(), check)?; }
        Ok(())
    }

    /// Records stop intent only. The application worker performs the correlated
    /// cancel; a new connection may only query the old task's retained result.
    pub fn cancel_trajectory(&self, id: u64, command_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let task = inner.task.as_mut().filter(|task| task.snapshot.id == id
            && task.snapshot.kind == Kind::Trajectory && task.snapshot.command_id == command_id)
            .ok_or("直接轨迹任务已改变，请刷新状态")?;
        stop(task, "已请求取消直接轨迹，等待原任务结果");
        Ok(())
    }

    pub fn joint4_command(&self, owner: &Owner, release: bool) -> Result<Option<String>, String> {
        let mut inner = self.inner.lock().unwrap();
        let Some(task) = inner.task.as_mut() else { return Ok(None); };
        if task.snapshot.kind != Kind::Joint4 || &task.owner != owner {
            return Err("已有其他页面或连接持有任务，请等待终态确认".into());
        }
        if release { stop(task, "已请求释放 Joint4 姿态，等待核验；重力前馈不会因此关闭"); }
        Ok(Some(task.snapshot.command_id.clone()))
    }

    pub fn enable_leased_recovery(&self) { self.inner.lock().unwrap().leased_recovery_enabled = true; }
    pub(super) fn leased_cleanup_wake(&self) -> Arc<tokio::sync::Notify> {
        self.inner.lock().unwrap().leased_cleanup_wake.clone()
    }
    pub fn leased_needs_prepare(&self, id: u64) -> bool {
        self.inner.lock().unwrap().task.as_ref().is_some_and(|t|
            t.snapshot.id == id && t.leased_durable && !t.leased_prepared && !t.leased_terminal)
    }
    pub fn leased_record(&self, id: u64, profile: Value) -> Result<super::leased_recovery::Record, String> {
        let inner = self.inner.lock().unwrap();
        let task = inner.task.as_ref().filter(|t|t.snapshot.id == id && t.leased_durable && !t.leased_terminal)
            .ok_or("运动恢复任务已失效")?;
        if task.leased_origin != super::trajectory_task::connection_identity(&profile) { return Err("运动恢复来源身份不匹配".into()); }
        Ok(super::leased_recovery::Record { kind:task.snapshot.kind, window:task.snapshot.window.clone(),
            command_id:task.snapshot.command_id.clone(), profile,
            joint4_action:task.joint4.as_ref().map(|j|j.action.clone()) })
    }
    pub fn leased_prepared(&self, id: u64, command_id: &str) -> Result<(), String> {
        let mut inner=self.inner.lock().unwrap();
        let task=inner.task.as_mut().filter(|t|t.snapshot.id==id && t.snapshot.command_id==command_id
            && t.leased_durable && !t.sent && !t.leased_terminal && !stopped(t)).ok_or("运动任务在恢复记录落盘期间已失效")?;
        task.leased_prepared=true; Ok(())
    }
    pub fn leased_terminal(&self) -> Option<Snapshot> {
        self.inner.lock().unwrap().task.as_ref().filter(|t|t.leased_terminal).map(|t|t.snapshot.clone())
    }
    pub fn leased_release(&self, id:u64, command_id:&str) -> bool {
        let mut inner=self.inner.lock().unwrap();
        if !inner.task.as_ref().is_some_and(|t|t.snapshot.id==id && t.snapshot.command_id==command_id && t.leased_terminal) { return false; }
        inner.task=None; true
    }
    pub fn leased_cleanup_error(&self,id:u64,message:&str) {
        if let Some(task)=self.inner.lock().unwrap().task.as_mut().filter(|t|t.snapshot.id==id && t.leased_terminal) {
            task.snapshot.message=message.chars().take(512).collect();
        }
    }
    pub fn restore_leased(&self, record:&super::leased_recovery::Record) -> Result<u64,String> {
        record.validate()?;
        let mut inner=self.inner.lock().unwrap();
        if inner.task.is_some() { return Err("已有任务，不能覆盖运动恢复记录".into()); }
        inner.sequence=inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?;
        let id=inner.sequence;
        inner.task=Some(Task {
            snapshot:Snapshot { id, epoch:0, window:record.window.clone(),command_id:record.command_id.clone(),kind:record.kind,
                phase:Phase::Uncertain,message:"桌面已重启，等待重连原机器人查询原任务；不重发、不恢复续租".into(),recovery_error:false },
            owner:Owner {epoch:0,window:WindowToken {label:record.window.clone(),incarnation:0}},
            sent:true,admitted:false,stop_pending:false,user_cancel:false,seen:Instant::now(),probed:None,heartbeat_at:None,
            action_next:0,inflight:None,motor:None,controller:None,
            leased_origin:super::trajectory_task::connection_identity(&record.profile),
            joint4:record.joint4_action.as_ref().map(|action|super::joint4_task::State {action:action.clone(),operation:None,capture_ready:false}),
            leased_durable:true,leased_prepared:true,leased_terminal:false,
            motor_durable:false,motor_prepared:false,motor_terminal:false,
            finite_durable:false,finite_prepared:false,finite_restored:false,finite_terminal:None,
        }); Ok(id)
    }
    pub fn enable_motor_recovery(&self) {
        self.inner.lock().unwrap().motor_recovery_enabled = true;
    }
    pub fn motor_needs_prepare(&self, id: u64) -> bool {
        self.inner.lock().unwrap().task.as_ref().is_some_and(|t|
            t.snapshot.id == id && t.motor_durable && !t.motor_prepared && !t.motor_terminal)
    }
    pub fn motor_record_kind(&self, id: u64) -> Option<String> {
        self.inner.lock().unwrap().task.as_ref().filter(|t|t.snapshot.id==id)
            .and_then(|t|t.motor.as_ref()).and_then(|m|m.v2.as_ref()).map(|v|v.record_kind().into())
    }
    pub fn motor_prepared(&self, id: u64, command_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let task = inner.task.as_mut().filter(|t| t.snapshot.id == id && t.snapshot.command_id == command_id
            && t.motor_durable && !t.sent && !t.motor_terminal && !stopped(t))
            .ok_or("Motor 在恢复记录落盘期间已失效")?;
        task.motor_prepared = true;
        Ok(())
    }
    pub fn motor_terminal(&self) -> Option<Snapshot> {
        self.inner.lock().unwrap().task.as_ref().filter(|t| t.motor_terminal).map(|t| t.snapshot.clone())
    }
    pub fn motor_release(&self, id: u64, command_id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if !inner.task.as_ref().is_some_and(|t| t.snapshot.id == id && t.snapshot.command_id == command_id && t.motor_terminal) { return false; }
        inner.task = None;
        true
    }
    pub fn motor_cleanup_error(&self, id: u64, message: &str) {
        if let Some(task) = self.inner.lock().unwrap().task.as_mut().filter(|t| t.snapshot.id == id && t.motor_terminal) {
            task.snapshot.message = message.chars().take(512).collect();
        }
    }
    pub fn restore_motor(&self, command_id: String, profile: &Value, v2: bool) -> Result<u64, String> {
        let context = super::motor_task::Context::new(0, profile).ok_or("Motor 恢复配置缺少反馈身份")?;
        let mut inner = self.inner.lock().unwrap();
        if inner.task.is_some() { return Err("已有控制任务，不能覆盖 Motor 恢复记录".into()); }
        inner.sequence = inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?;
        let id = inner.sequence;
        inner.task = Some(Task {
            snapshot: Snapshot { id, epoch: 0, window: "page-motor".into(), command_id, kind: Kind::Motor,
                phase: Phase::Uncertain, message: "桌面已重启，等待重连原机器人关闭输出并核验；不会重发运动指令".into(), recovery_error: false },
            owner: Owner { epoch: 0, window: WindowToken { label: "page-motor".into(), incarnation: 0 } },
            sent: true, admitted: false, stop_pending: true, user_cancel: false, seen: Instant::now(), probed: None,
            heartbeat_at: None, action_next: 0, inflight: None,
            motor: super::motor_task::Motor::for_confirmation(Some(&context), 0, Instant::now()).map(|mut m| { m.requires_control_status = v2; m }), controller: None,
            leased_origin: None, joint4: None, finite_durable: false, finite_prepared: false,
            finite_restored: false, finite_terminal: None,
            leased_durable: false, leased_prepared: false, leased_terminal: false, motor_durable: true, motor_prepared: true, motor_terminal: false,
        });
        Ok(id)
    }
    pub fn enable_finite_recovery(&self) {
        self.inner.lock().unwrap().finite_recovery_enabled = true;
    }
    pub fn restore_finite(&self, kind: Kind, window: String, command_id: String, profile: &Value) -> Result<u64, String> {
        if !matches!(kind, Kind::Controller | Kind::ArmMode) || !matches!(window.as_str(), "page-motion" | "page-control" | "page-status") {
            return Err("控制恢复任务种类或页面无效".into());
        }
        let mut inner = self.inner.lock().unwrap();
        if inner.task.is_some() { return Err("已有控制任务，不能覆盖恢复记录".into()); }
        let context = super::motor_task::Context::new(0, profile).ok_or("控制恢复配置缺少反馈身份")?;
        let controller = super::controller_stop::Stop::new(Some(&context), 0, Instant::now());
        inner.sequence = inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?;
        let id = inner.sequence;
        inner.task = Some(Task {
            snapshot: Snapshot { id, epoch: 0, window: window.clone(), command_id, kind,
                phase: Phase::Uncertain, message: "桌面已重启，等待原连接查询控制结果；不重发、不恢复运动授权".into(), recovery_error: false },
            owner: Owner { epoch: 0, window: WindowToken { label: window, incarnation: 0 } },
            sent: true, admitted: false, stop_pending: false, user_cancel: false, seen: Instant::now(), probed: None,
            heartbeat_at: None, action_next: 0, inflight: None, motor: None, controller: Some(controller),
            leased_origin: None, joint4: None, leased_durable: false, leased_prepared: false, leased_terminal: false, motor_durable: false, motor_prepared: false, motor_terminal: false, finite_durable: true, finite_prepared: true,
            finite_restored: true, finite_terminal: None,
        });
        Ok(id)
    }
    pub fn finite_prepared(&self, id: u64, command_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let task = inner.task.as_mut().filter(|t| t.snapshot.id == id && t.snapshot.command_id == command_id
            && t.controller.is_some() && !t.sent && t.finite_terminal.is_none()).ok_or("控制操作在记录落盘期间已失效")?;
        task.finite_prepared = true;
        Ok(())
    }
    pub fn finite_terminal(&self) -> Option<Snapshot> {
        self.inner.lock().unwrap().task.as_ref().filter(|t| t.finite_terminal.is_some()).map(|t| t.snapshot.clone())
    }
    pub fn finite_release(&self, id: u64, command_id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if !inner.task.as_ref().is_some_and(|t| t.snapshot.id == id && t.snapshot.command_id == command_id && t.finite_terminal.is_some()) { return false; }
        inner.task = None;
        true
    }
    pub fn finite_message(&self, id: u64, message: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(task) = inner.task.as_mut().filter(|t| t.snapshot.id == id && t.controller.is_some()) {
            task.snapshot.message = message.chars().take(512).collect();
        }
    }

    pub fn manager_v2_seen(&self) -> bool {
        self.inner.lock().unwrap().motor_context.as_ref().is_some_and(|c| c.control_seen)
    }

    pub(super) fn current_motor_boot(&self, epoch: u64) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        let motor = inner.motor_context.as_ref().filter(|c| c.epoch == epoch)?;
        motor.control.as_ref().filter(|e| e.fresh(Instant::now())).map(|e| e.boot.clone())
    }

    /// Only the original live arm job may finish a supported exit. A recovered
    /// journal, a replacement job or a concurrent stop cannot inherit this grant.
    pub(super) fn arm_exit_context(&self, id: u64, epoch: u64) -> Option<super::motor_task::Context> {
        self.live_exit_context(id, epoch, true)
    }

    pub(super) fn live_exit_context(&self, id: u64, epoch: u64, completed: bool) -> Option<super::motor_task::Context> {
        let inner = self.inner.lock().unwrap();
        inner.task.as_ref().filter(|t| {
            t.snapshot.id == id && t.snapshot.kind == Kind::ArmMode && t.snapshot.epoch == epoch
                && t.sent && !t.finite_restored && t.finite_terminal.is_none()
                && (completed || t.snapshot.phase == Phase::Running)
                && t.controller.as_ref().is_some_and(|c| c.completed() == completed && !c.requested())
        })?;
        inner.motor_context.as_ref().filter(|c| c.epoch == epoch).cloned()
    }

    /// Verify the latest frame and finish under the same lock as DISABLE,
    /// disconnect and replacement ownership. Durable cleanup still owns release.
    pub(super) fn finish_failed_start(
        &self, id: u64, owner: &Owner, fence: &super::arm_exit::StartupFence,
    ) -> Result<bool, String> {
        let mut inner = self.inner.lock().unwrap();
        inner.task.as_ref().filter(|t| {
            t.snapshot.id == id && t.snapshot.kind == Kind::ArmMode && &t.owner == owner
                && t.sent && !t.finite_restored && t.finite_terminal.is_none()
                && t.snapshot.phase == Phase::Running
                && t.controller.as_ref().is_some_and(|c| c.completed() && !c.requested())
        }).ok_or("原启动任务已变更或正在停止")?;
        let ctx = inner.motor_context.as_ref().filter(|c| c.epoch == owner.epoch)
            .ok_or("原连接已变更")?;
        if !fence.confirmed(ctx, Instant::now())? { return Ok(false); }
        finite_complete(&mut inner, super::controller_stop::Outcome::Finished);
        Ok(true)
    }

    pub fn trajectory_activation_ready(&self) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        let context = inner.motor_context.as_ref().ok_or("缺少当前硬件上下文")?;
        let now = Instant::now();
        super::motor_task::Motor::start(Some(context), context.epoch, now)?;
        let evidence = context.control.as_ref().filter(|e| e.fresh(now))
            .ok_or("受管轨迹需要新鲜固件驱动反馈")?;
        if evidence.value["protocol_version"] != 4 || evidence.value["fault_code"] != 0
            || evidence.value["switching"] != false || evidence.value["operation_state"] == 1
            || !matches!(evidence.value["mode"].as_u64(), Some(0 | 1 | 3)) {
            return Err("受管轨迹要求协议 v4、无故障且没有进行中的驱动事务".into());
        }
        Ok(())
    }

    pub fn manager_activation_ready(&self) -> Result<(), String> {
        let inner = self.inner.lock().unwrap();
        let context = inner.motor_context.as_ref().ok_or("缺少当前硬件上下文")?;
        super::motor_task::Motor::start(Some(context), context.epoch, Instant::now())?;
        if context.control_seen && !super::motor_task::Motor::mit_evidence(Some(context), Instant::now()) {
            return Err("请在 Motor 页面恢复整组 7 轴 MIT 并释放 V2 控制权，等待新鲜读回；lease=0 不代表 owner 已释放".into());
        }
        Ok(())
    }

    pub fn automation(self: &Arc<Self>, owner: Owner) -> Result<Automation, String> {
        if owner.window.label != "page-handeye" { return Err("只有手眼页面可开始自动标定".into()); }
        let mut inner = self.inner.lock().unwrap();
        self.check_activity(super::activity::Check::Motion)?;
        if inner.task.is_some() || inner.automation.is_some() || inner.playback || !inner.local_operations.is_empty() || !inner.migrations.is_empty() {
            return Err("已有运动、采样或窗口操作，不能开始自动标定".into());
        }
        inner.automation = Some(owner.clone());
        Ok(Automation { tasks: self.clone(), owner })
    }

    pub fn begin_controller(&self, owner: Owner) -> Result<u64, String> {
        self.begin_finite_control(owner, Kind::Controller)
    }

    pub fn begin_arm_mode(&self, owner: Owner) -> Result<u64, String> {
        self.begin_finite_control(owner, Kind::ArmMode)
    }

    fn begin_finite_control(&self, owner: Owner, kind: Kind) -> Result<u64, String> {
        if !matches!(owner.window.label.as_str(), "page-motion" | "page-control" | "page-status") {
            return Err("只有控制模式、Motion 或 Status 页面可以切换 Controller".into());
        }
        let mut inner = self.inner.lock().unwrap();
        self.check_activity(super::activity::Check::Motion)?;
        if inner.task.is_some() || inner.automation.is_some() || inner.playback { return Err("已有共享运动、回放或控制任务，等待终态后再切换 Controller".into()); }
        if inner.migrations.contains(&owner.window.label) { return Err("页面正在迁移，不能切换 Controller".into()); }
        inner.sequence = inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?;
        let id = inner.sequence;
        let controller=super::controller_stop::Stop::new(inner.motor_context.as_ref(),owner.epoch,Instant::now());
        inner.task = Some(Task {
            snapshot: Snapshot { id, epoch: owner.epoch, window: owner.window.label.clone(),
                command_id: if kind == Kind::ArmMode { super::controller_journal::new_arm_id()? } else { super::controller_journal::new_id()? }, kind,
                phase: Phase::Submitting, message: "核验 Controller 切换前状态".into(), recovery_error: false },
            owner, sent: false, admitted: false, stop_pending: false, user_cancel: false, seen: Instant::now(),
            probed: None, heartbeat_at: None, action_next: 0, inflight: None, motor: None, controller: Some(controller), leased_origin: None, joint4: None,
            leased_durable: false, leased_prepared: false, leased_terminal: false, motor_durable: false, motor_prepared: false, motor_terminal: false, finite_durable: inner.finite_recovery_enabled, finite_prepared: false, finite_restored: false, finite_terminal: None,
        });
        Ok(id)
    }

    pub fn arm_progress(&self, id: u64, message: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(task) = inner.task.as_mut().filter(|t| t.snapshot.id == id && t.snapshot.kind == Kind::ArmMode && t.finite_terminal.is_none() && !t.controller.as_ref().unwrap().requested()) {
            task.snapshot.message = message.chars().take(512).collect();
            if task.sent { task.snapshot.phase = Phase::Running; }
        }
    }

    pub fn controller_sent(&self, id: u64) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        self.check_activity(super::activity::Check::Motion)?;
        let task = inner.task.as_mut().filter(|t| t.snapshot.id == id && matches!(t.snapshot.kind, Kind::Controller | Kind::ArmMode))
            .ok_or("Controller 任务已失效，未发送切换")?;
        if task.sent || stopped(task) || task.finite_terminal.is_some() { return Err("Controller 任务已发送或撤销".into()); }
        if task.finite_durable && !task.finite_prepared { return Err("控制恢复记录尚未持久化，拒绝提交".into()); }
        task.sent = true;
        task.snapshot.phase = Phase::Running;
        task.snapshot.message = "Controller 切换中，完成后核验新状态".into();
        Ok(())
    }

    pub fn request_controller_disable(&self, profile: &Value) -> bool {
        let mut inner=self.inner.lock().unwrap();
        let Some(task)=inner.task.as_mut().filter(|task|task.controller.is_some() && task.finite_terminal.is_none()) else {return false;};
        let control=task.controller.as_mut().unwrap();
        if !control.matches_profile(profile) {return false;}
        control.request();
        task.snapshot.phase=Phase::Stopping;
        task.snapshot.message="已确认支撑并请求 DISABLE，等待 Controller 结束及输出关闭确认".into();
        true
    }

    /// The caller has queried the exact original journal and explicitly confirmed
    /// support. Bind completion + DISABLE to the same ID in one lock so a late
    /// recovery cannot disable a replacement task on the same robot.
    pub fn request_finished_arm_exit(&self, id: u64, profile: &Value) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let task = inner.task.as_mut().filter(|t| t.snapshot.id == id
            && t.snapshot.kind == Kind::ArmMode && t.sent && t.finite_terminal.is_none())
            .ok_or("原控制任务已改变，未请求关闭新任务")?;
        let control = task.controller.as_mut().ok_or("原控制会话不存在")?;
        if !control.matches_profile(profile) { return Err("机器人身份不匹配，未请求关闭输出".into()); }
        if !control.completed() { control.complete(task.action_next); task.probed = None; }
        control.request();
        task.snapshot.phase = Phase::Stopping;
        task.snapshot.message = "强制退出：原控制步骤已结束，等待新的 DISABLE 与硬件关闭反馈".into();
        Ok(())
    }

    pub fn controller_outcome(&self, id: u64) -> Result<tokio::sync::watch::Receiver<super::controller_stop::Outcome>,String> {
        self.inner.lock().unwrap().task.as_ref().filter(|t|t.snapshot.id==id)
            .and_then(|t|t.controller.as_ref()).map(|c|c.outcome()).ok_or("Controller 任务已失效".into())
    }
    pub fn controller_remote_completed(&self, id: u64) {
        let mut inner=self.inner.lock().unwrap();
        if let Some(task)=inner.task.as_mut().filter(|t|t.snapshot.id==id && t.sent) {
            if let Some(control)=&mut task.controller {
                if !control.completed() {control.complete(task.action_next);task.probed=None;}
            }
        }
    }
    pub fn controller_finish(&self, id: u64, verified: bool, message: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(task) = inner.task.as_mut().filter(|t| t.snapshot.id == id && matches!(t.snapshot.kind, Kind::Controller | Kind::ArmMode)) else { return false; };
        if task.finite_terminal.is_some() { return true; }
        let control=task.controller.as_mut().unwrap();
        if !task.sent || verified && !control.requested() && !task.finite_restored {
            finite_complete(&mut inner, super::controller_stop::Outcome::Finished);
            return true;
        }
        if verified && !control.completed() && !task.finite_restored {control.complete(task.action_next);task.probed=None;}
        if control.requested() && control.completed() {
            task.snapshot.phase=Phase::Stopping;
            task.snapshot.message="Controller 已结束；等待新的 DISABLE 序列及硬件输出关闭反馈".into();
        } else {
            task.snapshot.phase = Phase::Uncertain;
            task.snapshot.message = message.chars().take(512).collect();
        }
        false
    }

    pub fn configure_motor(&self, epoch: u64, profile: &Value) {
        let mut inner = self.inner.lock().unwrap();
        let mut next = super::motor_task::Context::new(epoch, profile);
        if let (Some(previous), Some(next)) = (&inner.motor_context, &mut next) {
            if previous.identity == next.identity {
                next.control_seen = previous.control_seen;
                next.control = previous.control.clone();
                if let Some(control) = &mut next.control { control.value["fresh"] = json!(false); }
                next.retired_control_boots = previous.retired_control_boots.clone();
            }
        }
        inner.motor_context = next;
        inner.connection_identity = super::trajectory_task::connection_identity(profile).map(|identity| (epoch, identity));
    }

    pub fn snapshot(&self) -> Option<Snapshot> {
        self.inner
            .lock()
            .unwrap()
            .task
            .as_ref()
            .map(|task| task.snapshot.clone())
    }

    /// Serialize an offline context change against native task/migration
    /// admission. A retained uncertain task is still an active reservation.
    pub fn with_idle_context<T>(&self, change: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let inner = self.inner.lock().unwrap();
        if inner.task.is_some() || inner.automation.is_some() || !inner.local_operations.is_empty() || !inner.migrations.is_empty() {
            return Err("任务或窗口迁移尚未结束，不能切换离线配置".into());
        }
        change()
    }

    pub fn local_operation(self: &Arc<Self>, label: &str) -> Result<LocalOperation, String> {
        self.local_activity(label, false, false)
    }
    pub fn camera_operation(self: &Arc<Self>, label: &str) -> Result<LocalOperation, String> {
        // Reserve the page and exclude playback without creating a Controller
        // transaction, its DISABLE path, or a durable motor recovery record.
        let reservation = self.sampling_operation(label)?;
        let inner = self.inner.lock().unwrap();
        if inner.task.is_some() || inner.automation.is_some() {
            return Err("已有共享运动或控制任务，请等待结束再启动外置相机".into());
        }
        Ok(reservation)
    }
    pub fn sampling_operation(self: &Arc<Self>, label: &str) -> Result<LocalOperation, String> {
        self.local_activity(label, true, false)
    }
    pub fn settling_operation(self: &Arc<Self>, label: &str) -> Result<LocalOperation, String> {
        // Stop/finalize may coexist with an already running playback, but keeps
        // a new playback from starting while the stop outcome is unresolved.
        self.local_activity(label, true, true)
    }
    fn local_activity(self: &Arc<Self>, label: &str, conflicts: bool, stopping: bool) -> Result<LocalOperation, String> {
        let mut inner = self.inner.lock().unwrap();
        if inner.migrations.contains(label) { return Err("页面正在迁移，不能开始本地任务".into()); }
        if conflicts && !stopping { self.check_activity(super::activity::Check::Sampling)?; }
        if conflicts && !stopping && inner.playback { return Err("回放运行中或结果待确认，不能开始采样/录制".into()); }
        if !inner.local_operations.insert(label.into()) { return Err("此页面已有本地任务正在进行".into()); }
        if conflicts { inner.playback_conflicts.insert(label.into()); }
        Ok(LocalOperation { tasks: self.clone(), label: label.into(), playback: false })
    }

    pub fn playback_operation(self: &Arc<Self>, label: &str, starting: bool) -> Result<LocalOperation, String> {
        let mut inner = self.inner.lock().unwrap();
        if starting { self.check_activity(super::activity::Check::PlaybackStart)?; }
        if inner.playback || inner.migrations.contains(label) || inner.local_operations.contains(label)
            || (starting && (inner.task.is_some() || inner.automation.is_some() || !inner.playback_conflicts.is_empty())) {
            return Err("运动、采样、本地操作或页面迁移未结束，不能开始回放".into());
        }
        inner.local_operations.insert(label.into());
        inner.playback = true;
        Ok(LocalOperation { tasks: self.clone(), label: label.into(), playback: true })
    }

    pub fn migration(self: &Arc<Self>, label: &str) -> Result<Migration, String> {
        let mut inner = self.inner.lock().unwrap();
        self.check_activity(super::activity::Check::Migration(label))?;
        if inner.automation.as_ref().is_some_and(|o| o.window.label == label) { return Err("自动标定中不能迁移窗口".into()); }
        if inner.local_operations.contains(label) { return Err("此页面的本地任务尚未结束，不能迁移窗口".into()); }
        if inner
            .task
            .as_ref()
            .is_some_and(|task| task.owner.window.label == label)
        {
            return Err("此页面的运动任务尚未确认结束，不能迁移窗口".into());
        }
        if !inner.migrations.insert(label.into()) {
            return Err("页面正在迁移".into());
        }
        Ok(Migration {
            tasks: self.clone(),
            label: label.into(),
        })
    }

    pub fn touch(&self, owner: &Owner, now: Instant) {
        if let Some(task) = self
            .inner
            .lock()
            .unwrap()
            .task
            .as_mut()
            .filter(|task| &task.owner == owner)
        {
            if task.user_cancel { check_owner_timeout(task, now); }
            if !stopped(task) || task.user_cancel {
                task.seen = now;
            }
        }
    }

    pub fn lost(&self, owner: Option<&Owner>, reason: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(task) = inner
            .task
            .as_mut()
            .filter(|task| owner.is_none_or(|owner| &task.owner == owner))
        {
            if task.finite_terminal.is_some() || task.motor_terminal || task.leased_terminal { return; }
            // The writer uses this same lock before setting sent. Clearing an
            // unsent ticket therefore cannot race with a later transmission.
            if !task.sent {
                if task.controller.is_some() { finite_complete(&mut inner, super::controller_stop::Outcome::Finished); }
                else if task.motor.is_some() { motor_complete(&mut inner); }
                else { leased_complete(&mut inner); }
                return;
            }
            if matches!(task.snapshot.kind, Kind::Controller | Kind::ArmMode) {
                if task.snapshot.phase != Phase::Uncertain && !task.controller.as_ref().unwrap().requested() {
                    task.snapshot.phase = Phase::Uncertain;
                    task.snapshot.message = "Controller 操作结果未确认；窗口退出或断线不代表操作结束".into();
                }
            } else { stop(task, reason); }
        }
    }

    pub fn admit(
        self: &Arc<Self>,
        owner: Owner,
        message: &Value,
        now: Instant,
    ) -> Result<Admission, String> {
        let op = message["op"].as_str().ok_or("请求缺少 op")?;
        let mut inner = self.inner.lock().unwrap();
        // WebViews share a Bridge socket. Only the original Motion page may
        // opt into a normal user cancel, never a recovery or watchdog stop.
        let user_cancel = match (op, message.get("user_cancel")) {
            ("position_cancel", Some(value)) => value.as_bool().ok_or("user_cancel 必须为布尔值")?,
            _ => false,
        };
        if user_cancel && !inner.task.as_ref().is_some_and(|task| {
            task.snapshot.kind == Kind::Position && task.owner == owner
                && owner.window.label == "page-motion" && message["command_id"] == task.snapshot.command_id
                && !task.leased_terminal && !stopped(task)
                && same_connection(task, inner.connection_identity.as_ref(), owner.epoch)
        }) {
            return Err("手动取消需要原 Motion 页面及匹配的当前运动任务，不能覆盖已请求的停止".into());
        }
        if op == "visual_pick_cancel" && !inner.task.as_ref().is_some_and(|task|
            task.snapshot.kind == Kind::Pick && message["command_id"] == task.snapshot.command_id) {
            return Err("取消编号不匹配当前视觉抓取任务".into());
        }
        if actuation(op, message) && inner.automation.as_ref().is_some_and(|o| o != &owner || op != "position_move") {
            return Err("自动标定持有运动权限，其他运动与模式切换不可用".into());
        }
        let checks_activity = actuation(op, message) && op != "position_group_pause"
            && !(op == "joint4_start" && message["action"] == "release_pose");
        if checks_activity { self.check_activity(super::activity::Check::Motion)?; }
        if actuation(op, message) && inner.playback { return Err("回放仍在运行或退出未确认，不能提交运动".into()); }
        if actuation(op, message) && inner.migrations.contains(&owner.window.label) {
            return Err("页面正在迁移，不能提交运动".into());
        }
        let motor_context = inner.motor_context.clone();
        let leased_origin = if start_kind(op).is_some() {
            Some(inner.connection_identity.as_ref().filter(|(epoch, _)| *epoch == owner.epoch)
                .ok_or("任务缺少当前机器人连接身份")?.1.clone())
        } else { None };
        if matches!(op, "joint4_start" | "joint4_capture") {
            super::joint4_task::validate(&owner.window.label, message)?;
        }
        if op == "joint4_capture" && !inner.task.as_ref().is_some_and(|task|
            task.snapshot.kind == Kind::Joint4 && task.owner == owner && task.admitted
            && !stopped(task) && message["command_id"] == task.snapshot.command_id
            && task.joint4.as_ref().is_some_and(|j| j.action == "begin_pose" && j.capture_ready && j.operation.is_none())) {
            return Err("Capture 需要本页面已受理的 Joint4 姿态任务，且没有在途采样".into());
        }
        let is_motor = super::motor_command::mutation(message);
        if is_motor && owner.window.label != "page-motor" {
            return Err("只有 Motor 页面可以发送连续关节指令".into());
        }
        super::identification::validate(op, message)?;
        if op == "trajectory_command" {
            if message.get("result_protocol").is_some() {
                return Err("直接轨迹结果协议由原生会话协商，页面不能指定".into());
            }
            if message.get("friction_joint").is_some() {
                let axis = message["friction_joint"].as_str().unwrap_or("");
                if owner.window.label != "page-gravity" || message["confirmation"] != "ARMED"
                    || !matches!(axis, "joint1" | "joint2" | "joint3" | "joint4" | "joint5" | "joint6")
                    || !message.as_object().is_some_and(|fields| fields.keys().all(|k|
                        matches!(k.as_str(), "op" | "request_id" | "command_id" | "friction_joint" | "friction_direction" | "friction_profile" | "friction_start_urad" | "confirmation" | "range_confirmation" | "range_preview")))
                {
                    return Err("自动摩擦辨识仅允许辨识页确认单轴，禁止自定义轨迹".into());
                }
            } else if owner.window.label != "page-motion" {
                return Err("只有 Motion 页面可以下发直接轨迹".into());
            }
        }
        if op=="gravity_id_send_goal" && owner.window.label!="page-gravity" {return Err("只有重力辨识页面可以开始辨识".into());}
        if let Some(task) = &mut inner.task {
            if op=="gravity_id_cancel" && (task.snapshot.kind!=Kind::Gravity || message["command_id"]!=task.snapshot.command_id) {
                return Err("取消编号不匹配当前重力辨识任务".into());
            }
            if op == "trajectory_cancel" && (task.snapshot.kind != Kind::Trajectory || message["command_id"] != task.snapshot.command_id) {
                return Err("取消编号不匹配当前直接轨迹任务".into());
            }
            if op == "joint4_cancel" && (task.snapshot.kind != Kind::Joint4 || message["command_id"] != task.snapshot.command_id) {
                return Err("取消编号不匹配当前 Joint4 任务".into());
            }
            let cancel = (op == "joint_command" && message["mode"].as_i64() == Some(3))
                || (op == "joint4_cancel" && task.snapshot.kind == Kind::Joint4 && message["command_id"] == task.snapshot.command_id)
                || (op == "trajectory_cancel" && task.snapshot.kind == Kind::Trajectory && message["command_id"] == task.snapshot.command_id)
                || (op == "visual_pick_cancel" && task.snapshot.kind == Kind::Pick)
                || (op == "gravity_id_cancel" && task.snapshot.kind == Kind::Gravity && message["command_id"]==task.snapshot.command_id)
                || (op == "position_cancel"
                    && task.snapshot.kind == Kind::Position
                    && message["command_id"] == task.snapshot.command_id);
            if cancel {
                if let Some(motor) = &mut task.motor { motor.lease_hold = false; motor.explicit_stop = true; }
                if task.finite_terminal.is_none() && !task.motor_terminal && !task.leased_terminal {
                    if let Some(control)=&mut task.controller {control.request();}
                    stop(task, "已请求停止，等待 Bridge 确认任务终态");
                    task.user_cancel = user_cancel;
                }
                task.stop_pending = false;
                if let Some(motor) = &mut task.motor {
                    // An explicit DISABLE supersedes an in-flight automatic
                    // stop; its late ACK cannot acknowledge this new attempt.
                    task.inflight = None;
                    motor.stopping(motor_context.as_ref(), owner.epoch, now);
                }
            }
            // A deliberate recovery may replace only this page's stopped Motor
            // operation on the same robot. Keep its durable occupancy until proof.
            let recovering = op == "motor_recover_fault" && task.snapshot.kind == Kind::Motor &&
                (task.owner == owner || (task.owner.window.label == owner.window.label && task.owner.epoch != owner.epoch)) &&
                stopped(task) && !task.motor_terminal &&
                task.motor.as_ref().is_some_and(|motor| motor.matches(motor_context.as_ref(), owner.epoch));
            if recovering {
                let motor = super::motor_task::Motor::start_request(motor_context.as_ref(), owner.epoch, now, message)?;
                task.motor = Some(motor);
                task.owner = owner.clone();
                task.snapshot.epoch = owner.epoch;
                task.snapshot.phase = Phase::Submitting;
                task.snapshot.message = "正在清除驱动故障并核验失能；不恢复运动".into();
                task.admitted = false;
                task.stop_pending = false;
                task.inflight = None;
                task.seen = now;
            }
            if actuation(op, message)
                && !recovering
                && !(is_motor
                    && task.snapshot.kind == Kind::Motor
                    && task.owner == owner
                    && task.admitted
                    && task.motor.as_ref().is_some_and(|motor| motor.continuation(message))
                    && !stopped(task))
                && op != "joint4_capture"
                && !(matches!(op, "position_group_pause" | "position_group_resume")
                    && task.snapshot.kind == Kind::Position
                    && task.owner == owner
                    && message["command_id"] == task.snapshot.command_id
                    && !stopped(task))
            {
                if is_motor && task.snapshot.kind == Kind::Motor && task.owner == owner && stopped(task) {
                    return Err(format!("Motor 续发被停止状态拒绝：{}", task.snapshot.message));
                }
                return Err(format!(
                    "{} 持有运动任务 {}；需等待终态确认",
                    task.owner.window.label, task.snapshot.command_id
                ));
            }
        }
        let existing_motor = inner
            .task
            .as_ref()
            .filter(|task| task.snapshot.kind == Kind::Motor)
            .map(|task| task.snapshot.id);
        let ticket = if existing_motor.is_some() && (is_motor || super::motor_command::disable(message)) {
            existing_motor
        } else if let Some(kind) =
            start_kind(op).or(if is_motor { Some(Kind::Motor) } else { None })
        {
            let generated = format!(
                "motor-{}",
                inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?
            );
            let command = if is_motor {
                Some(generated.as_str())
            } else {
                message["command_id"].as_str()
            }
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or("运动 command_id 无效")?;
            let motor = if is_motor {
                Some(super::motor_task::Motor::start_request(
                    motor_context.as_ref(),
                    owner.epoch,
                    now, message,
                )?)
            } else {
                None
            };
            inner.sequence = inner.sequence.checked_add(1).ok_or("原生任务编号耗尽")?;
            let id = inner.sequence;
            inner.task = Some(Task {
                snapshot: Snapshot {
                    id,
                    epoch: owner.epoch,
                    window: owner.window.label.clone(),
                    command_id: command.into(),
                    kind,
                    phase: Phase::Submitting,
                    message: "等待 Bridge 受理".into(),
                    recovery_error: false,
                },
                owner: owner.clone(),
                sent: false,
                admitted: false,
                stop_pending: false,
                user_cancel: false,
                seen: now,
                probed: None,
                heartbeat_at: None,
                action_next: 0,
                inflight: None,
                motor,
                controller: None,
                leased_durable: leased(kind) && inner.leased_recovery_enabled, leased_prepared: false, leased_terminal: false, motor_durable: is_motor && inner.motor_recovery_enabled, motor_prepared: false, motor_terminal: false, finite_durable: false, finite_prepared: false, finite_restored: false, finite_terminal: None,
                leased_origin,
                joint4: (kind == Kind::Joint4).then(|| super::joint4_task::State {
                    action: message["action"].as_str().unwrap().into(), operation: None, capture_ready: false,
                }),
            });
            Some(id)
        } else {
            None
        };
        if op == "joint4_capture" {
            inner.task.as_mut().unwrap().joint4.as_mut().unwrap().operation = message["operation_id"].as_str().map(String::from);
        }
        let expected = inner.task.as_ref().map(|task| task.snapshot.id);
        drop(inner);
        // Heartbeats must be checked at write time, including a query queued
        // before another window acquired a task. Never renew for a dead owner.
        let is_heartbeat = heartbeat(op);
        let is_continuation = matches!(op, "position_group_pause" | "position_group_resume" | "joint4_capture");
        let is_cancel = matches!(op, "position_cancel" | "visual_pick_cancel" | "gravity_id_cancel" | "trajectory_cancel" | "joint4_cancel")
            || (op == "joint_command" && message["mode"].as_i64() == Some(3));
        let tasks = self.clone();
        let is_disable = op == "joint_command" && message["mode"].as_i64() == Some(3);
        let command = message.clone();
        let permit =
            (ticket.is_some() || is_heartbeat || is_continuation || is_cancel).then(|| {
                Arc::new(move || {
                    let mut inner = tasks.inner.lock().unwrap();
                    let identity = inner.connection_identity.clone();
                    let motor_context = inner.motor_context.clone();
                    let Some(task) = inner.task.as_mut() else {
                        return ticket.is_none() && !is_continuation && !user_cancel;
                    };
                    if !is_disable && !same_connection(task, identity.as_ref(), owner.epoch) {
                        return false;
                    }
                    if !is_disable && task.motor.as_ref().is_some_and(|motor| !motor.matches(motor_context.as_ref(), owner.epoch)) { return false; }
                    if is_cancel {
                        if expected != Some(task.snapshot.id) { return false; }
                        if !user_cancel { return true; }
                        if !task.user_cancel || task.leased_terminal || task.owner != owner
                            || command["command_id"] != task.snapshot.command_id { return false; }
                        check_owner_timeout(task, Instant::now());
                        return task.user_cancel;
                    }
                    if is_heartbeat {
                        // On reconnection, status may prove the previous session ended;
                        // a query on a new socket cannot renew the old Bridge owner.
                        return task.owner.epoch < owner.epoch
                            || (task.owner == owner && !stopped(task));
                    }
                    if checks_activity && tasks.check_activity(super::activity::Check::Motion).is_err() { return false; }
                    if expected != Some(task.snapshot.id) || task.owner != owner || stopped(task) {
                        return false;
                    }
                    if task.motor_terminal || task.leased_terminal || (task.motor_durable && !task.motor_prepared)
                        || (task.leased_durable && !task.leased_prepared) { return false; }
                    if is_motor {
                        if let Some(reason)=task.motor.as_ref().and_then(|motor|motor.write_block_reason(&command,motor_context.as_ref(),Instant::now())) {
                            stop(task,&format!("{reason}；已撤销发送并请求 DISABLE"));
                            return false;
                        }
                    }
                    if ticket.is_some() {
                        task.sent = true;
                        if let Some(motor) = &mut task.motor {
                            motor.last_command = Instant::now();
                            if let Some(operation) = &mut motor.v2 { operation.written(&command); }
                        }
                    }
                    true
                }) as SendPermit
            });
        Ok(Admission { ticket, permit })
    }

    pub fn disable_reply(&self, ticket: u64, action: u64, epoch: u64, response: Result<&Value,&str>) {
        {
            let mut inner=self.inner.lock().unwrap();
            if let Some(task)=inner.task.as_mut().filter(|t|t.snapshot.id==ticket && t.controller.is_some()) {
                if task.inflight != Some(action) {return;}
                if let Ok(value)=response { task.controller.as_mut().unwrap().acknowledge(action,epoch,value); }
                let confirmed=inner.task.as_ref().unwrap().controller.as_ref().unwrap().confirmed(inner.motor_context.as_ref(),Instant::now());
                if confirmed {
                    finite_complete(&mut inner, super::controller_stop::Outcome::Disabled);
                }
                return;
            }
            if let Some(task)=inner.task.as_mut().filter(|t|t.snapshot.id==ticket && t.motor.is_some()) {
                if task.inflight != Some(action) { return; }
                if let Ok(value)=response { task.motor.as_mut().unwrap().acknowledge_disable(epoch,value); }
                let confirmed=inner.task.as_ref().unwrap().motor.as_ref().unwrap().stopped(inner.motor_context.as_ref(),Instant::now());
                if confirmed { motor_complete(&mut inner); }
                return;
            }
        }
    }

    pub fn reply(
        &self,
        ticket: Option<u64>,
        epoch: u64,
        request: &Value,
        response: Result<&Value, &str>,
    ) {
        // Lease-loss rejection may arrive before the unsolicited status push.
        if let Ok(value) = response {
            if value["op"] == "error" && value["motor_control"].is_object() { self.observe(epoch, value); }
        }
        if request["op"] == "joint4_capture" {
            let mut inner = self.inner.lock().unwrap();
            if let Some(task) = inner.task.as_mut().filter(|t| t.owner.epoch == epoch
                && t.snapshot.kind == Kind::Joint4 && request["command_id"] == t.snapshot.command_id) {
                let state = task.joint4.as_mut().unwrap();
                if state.operation.as_deref() == request["operation_id"].as_str() {
                    state.operation = None;
                    if !response.is_ok_and(|v| super::joint4_task::capture_reply(v, request)) {
                        stop(task, "Joint4 采样结果未确认，已请求释放姿态；不会重发采样");
                    }
                }
            }
            return;
        }
        if ticket.is_none() {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        let Some(task) = inner.task.as_mut() else {
            return;
        };
        if task.controller.is_some() || task.motor_terminal || task.leased_terminal { return; }
        if task.snapshot.kind == Kind::Motor && ticket == Some(task.snapshot.id) {
            if request["op"] == "joint_command" && request["mode"] == 3 {
                if let Ok(value) = response {
                    task.motor
                        .as_mut()
                        .unwrap()
                        .acknowledge_disable(epoch, value);
                    if value["op"] == "joint_command_ack" && value["mode"] == 3 {
                        task.snapshot.message =
                            "DISABLE 已发布，等待新鲜 HardwareStatus 确认输出关闭".into();
                    }
                }
                let confirmed = inner
                    .task
                    .as_ref()
                    .unwrap()
                    .motor
                    .as_ref()
                    .unwrap()
                    .stopped(inner.motor_context.as_ref(), Instant::now());
                if confirmed {
                    motor_complete(&mut inner);
                }
                return;
            }
            if task.owner.epoch != epoch {
                return;
            }
            if task.motor.as_ref().unwrap().v2.is_some() {
                if response.is_err() && !task.sent { motor_complete(&mut inner); return; }
                let outcome = match response {
                    Ok(value) => task.motor.as_mut().unwrap().v2.as_mut().unwrap().reply(request, value, Instant::now()),
                    Err(_) => super::motor_v2_task::Reply::Unknown,
                };
                match outcome {
                    super::motor_v2_task::Reply::Complete if !stopped(task) => motor_complete(&mut inner),
                    super::motor_v2_task::Reply::Admitted if !stopped(task) => {
                        task.admitted = true;
                        if request["op"] == "motor_control_lease" && task.motor.as_ref().unwrap().v2.as_ref().unwrap().awaiting_first_frame() {
                            task.motor.as_mut().unwrap().last_command = Instant::now();
                        }
                        task.snapshot.phase = Phase::Running; task.snapshot.message = "V2 许可已确认，等待或持续发送控制帧".into();
                    },
                    // A late response may update stop evidence, but cannot replace
                    // the original watchdog/cancellation cause or revive the stream.
                    _ if stopped(task) => {},
                    _ => stop(task, "V2 操作结果未确认，已请求 DISABLE 并保留占用"),
                }
                return;
            }
            match response {
                Ok(value)
                    if value["op"] == "joint_command_ack"
                        && value["mode"] == request["mode"]
                        && value["sequence"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .is_some() =>
                {
                    task.admitted = true;
                    if !stopped(task) {
                        task.snapshot.phase = Phase::Running;
                        task.snapshot.message = "Motor 连续发送中".into();
                    }
                }
                Ok(value) if value["op"] == "error" && !task.admitted => {
                    motor_complete(&mut inner);
                }
                Err(_) if !task.sent => {
                    motor_complete(&mut inner);
                }
                _ => stop(task, "Motor 发布结果未确认，已请求 DISABLE"),
            }
            return;
        }
        if task.owner.epoch != epoch {
            return;
        }
        if ticket != Some(task.snapshot.id) {
            return;
        }
        let expected_ack = format!("{}_ack", request["op"].as_str().unwrap_or(""));
        match response {
            Ok(value)
                if (value["op"] == "error" && !matches!(task.snapshot.kind, Kind::Trajectory | Kind::Joint4)
                    || (value["op"] == expected_ack
                        && value["command_id"] == task.snapshot.command_id
                        && value["accepted"] == false
                        && (match task.snapshot.kind { Kind::Trajectory => value["evidence"] == "not_published", Kind::Joint4 => super::joint4_task::start_reply(value, request), _ => true })))
                    && !task.admitted =>
            {
                leased_complete(&mut inner);
            }
            Ok(value)
                if value["command_id"] == task.snapshot.command_id
                    && ((value["op"] == expected_ack && value["accepted"] == true
                        && (task.snapshot.kind != Kind::Joint4 || super::joint4_task::start_reply(value, request)))
                        || (task.snapshot.kind == Kind::Pick && value["op"] == "visual_pick_state" && value["busy"] == true)) =>
            {
                task.admitted = true;
                if let Some(joint4) = &mut task.joint4 { joint4.capture_ready = value["success"] == true; }
                if !stopped(task) {
                    task.snapshot.phase = Phase::Running;
                    task.snapshot.message = "Bridge 已受理".into();
                }
            }
            Err(_) if !task.sent => {
                leased_complete(&mut inner);
            }
            _ => {
                stop(task, "受理结果未确认，已请求取消；不会自动重发运动");
            }
        }
    }

    pub fn recover(&self, ticket: u64, epoch: u64, value: &Value) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(task) = inner.task.as_ref().filter(|task| {
            task.snapshot.id == ticket
                && task.sent && !task.leased_terminal
                && epoch >= task.owner.epoch
                && value["command_id"] == task.snapshot.command_id
        }) else {
            return false;
        };
        if !same_connection(task, inner.connection_identity.as_ref(), epoch) { return false; }
        let terminal = match task.snapshot.kind {
            Kind::Motor | Kind::Controller | Kind::ArmMode => false,
            Kind::Joint4 => value["op"] == "joint4_task_status" && value["known"] == true
                && value["terminal"] == true && value["busy"] == false
                && value["result"]["command_id"] == task.snapshot.command_id
                && value["task_phase"] == value["result"]["task_phase"]
                && super::joint4_task::terminal(&value["result"], &task.joint4.as_ref().unwrap().action),
            Kind::Trajectory => value["op"] == "trajectory_task_status" && value["known"] == true
                && value["terminal"] == true && value["busy"] == false
                && value["result"]["command_id"] == task.snapshot.command_id
                && value["task_phase"] == value["result"]["task_phase"]
                && super::trajectory_task::terminal(&value["result"]),
            Kind::Gravity => value["op"]=="gravity_id_task_status" && value["known"]==true && value["terminal"]==true &&
                value["result"]["op"]=="gravity_id_result" && value["result"]["command_id"]==task.snapshot.command_id &&
                value["result"]["terminal"]==true && value["status"]==value["result"]["task_phase"] &&
                matches!(value["status"].as_str(),Some("succeeded" | "failed" | "canceled")),
            Kind::Position => {
                value["op"] == "position_task_status"
                    && value["known"] == true
                    && value["terminal"] == true
                    && value["motion_state"]["op"] == "position_motion"
                    && value["motion_state"]["command_id"] == task.snapshot.command_id
                    && value["motion_state"]["motion_phase"] == value["motion_phase"]
                    && matches!(
                        value["motion_phase"].as_str(),
                        Some("succeeded" | "failed" | "canceled")
                    )
            }
            Kind::Pick => {
                value["op"] == "visual_pick_state"
                    && value["busy"] == false
                    && matches!(
                        value["pick_phase"].as_str(),
                        Some("holding" | "failed" | "canceled")
                    )
            }
        };
        if terminal {
            leased_complete(&mut inner);
        }
        terminal
    }

    pub fn heartbeat_reply(&self, ticket: u64, epoch: u64, response: Result<&Value, &str>) {
        let mut inner = self.inner.lock().unwrap();
        let Some(task) = inner.task.as_mut().filter(|task| {
            task.snapshot.id == ticket && task.owner.epoch == epoch && !stopped(task)
        }) else {
            return;
        };
        if task.snapshot.kind == Kind::Pick
            && response.is_ok_and(|value| {
                value["op"] == "visual_pick_state"
                    && value["command_id"] == task.snapshot.command_id
                    && value["busy"] == false
                    && matches!(
                        value["pick_phase"].as_str(),
                        Some("holding" | "failed" | "canceled")
                    )
            })
        {
            leased_complete(&mut inner);
            return;
        }
        let renewed = response.is_ok_and(|value| {
            value["command_id"] == task.snapshot.command_id
                && match task.snapshot.kind {
                    Kind::Motor | Kind::Controller | Kind::ArmMode => false,
                    Kind::Joint4 => value["op"] == "joint4_heartbeat_ack" && value["renewed"] == true,
                    Kind::Trajectory => value["op"] == "trajectory_heartbeat_ack" && value["renewed"] == true,
                    Kind::Gravity => value["op"]=="gravity_id_heartbeat_ack" && value["renewed"]==true,
                    Kind::Position => {
                        value["op"] == "position_motion_heartbeat_ack" && value["renewed"] == true
                    }
                    Kind::Pick => value["op"] == "visual_pick_state" && value["busy"] == true,
                }
        });
        if !renewed {
            stop(task, "任务续租未确认，已请求取消");
        }
    }

    pub fn observe(&self, epoch: u64, message: &Value) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(context) = &mut inner.motor_context {
            context.observe(epoch, message, Instant::now());
        }
        let context = inner.motor_context.clone();
        if let Some(task) = inner.task.as_mut().filter(|t| t.owner.epoch == epoch && t.sent && !t.motor_terminal) {
            if task.motor.as_mut().is_some_and(|motor| motor.observe_hold(context.as_ref(), Instant::now())) {
                task.snapshot.phase = Phase::Uncertain;
                task.snapshot.message = "控制租约已失效；固件本地 HOLD，保留输出及占用；禁止恢复旧目标，关闭输出需显式操作".into();
                task.stop_pending = false;
                task.inflight = None; // Fence an automatic DISABLE queued before HOLD arrived.
            }
        }
        if inner.task.as_ref().and_then(|task|task.controller.as_ref())
            .is_some_and(|control|control.confirmed(inner.motor_context.as_ref(),Instant::now())) {
            finite_complete(&mut inner, super::controller_stop::Outcome::Disabled);
            return;
        }
        if inner
            .task
            .as_ref()
            .and_then(|task| task.motor.as_ref())
            .is_some_and(|motor| motor.stopped(inner.motor_context.as_ref(), Instant::now()))
        {
            motor_complete(&mut inner);
            return;
        }
        let Some(task) = inner.task.as_mut().filter(|task| {
            task.owner.epoch == epoch
                && task.sent
                && message["command_id"] == task.snapshot.command_id
        }) else {
            return;
        };
        if matches!(task.snapshot.kind, Kind::Controller | Kind::ArmMode) || task.leased_terminal { return; }
        let terminal = match task.snapshot.kind {
            Kind::Joint4 if message["op"] == "joint4_task_state" => super::joint4_task::terminal(message, &task.joint4.as_ref().unwrap().action),
            Kind::Trajectory if message["op"] == "trajectory_task_state" => super::trajectory_task::terminal(message),
            Kind::Gravity if message["op"]=="gravity_id_result" => message["terminal"]==true && matches!(message["task_phase"].as_str(),Some("succeeded" | "failed" | "canceled")),
            Kind::Gravity if matches!(message["op"].as_str(),Some("gravity_id_status" | "gravity_id_feedback")) => false,
            Kind::Position if message["op"] == "position_motion" => matches!(
                message["motion_phase"].as_str(),
                Some("succeeded" | "failed" | "canceled")
            ),
            Kind::Pick if message["op"] == "visual_pick_state" => {
                message["busy"] == false
                    && matches!(
                        message["pick_phase"].as_str(),
                        Some("holding" | "failed" | "canceled")
                    )
            }
            _ => return,
        };
        if terminal {
            leased_complete(&mut inner);
            return;
        }
        if matches!(task.snapshot.kind, Kind::Trajectory | Kind::Joint4) && (message["terminal"] != false
            || (task.snapshot.kind == Kind::Joint4 && message["action"] != task.joint4.as_ref().unwrap().action)
            || !matches!(message["task_phase"].as_str(), Some("queued" | "running" | "stopping"))) {
            stop(task, "任务状态或终态证据未确认，已请求取消并保留占用");
            task.snapshot.phase = Phase::Uncertain;
            return;
        }
        task.admitted = true;
        if message["task_phase"] == "running" {
            if let Some(joint4) = &mut task.joint4 { joint4.capture_ready = true; }
        }
        if matches!(task.snapshot.kind, Kind::Trajectory | Kind::Joint4) && message["task_phase"] == "stopping" && !stopped(task) {
            task.snapshot.phase = Phase::Stopping;
            task.snapshot.message = message["message"]
                .as_str()
                .filter(|text| task.snapshot.kind == Kind::Trajectory && !text.is_empty())
                .unwrap_or("Bridge 正在停止任务，等待终态证据")
                .into();
            return;
        }
        if message["motion_phase"] == "stop_failed" || message["pick_phase"] == "stop_failed" {
            if task.user_cancel { stop(task, "Bridge 未能确认停止，已请求保护性取消"); }
            else { task.snapshot.message = "Bridge 未能确认停止，任务仍被占用".into(); }
            task.snapshot.phase = Phase::Uncertain;
        } else if !stopped(task) {
            task.snapshot.phase = Phase::Running;
            task.snapshot.message = message["message"]
                .as_str()
                .unwrap_or("运动进行中")
                .chars()
                .take(512)
                .collect();
        }
    }

    pub fn poll(self: &Arc<Self>, epoch: u64, now: Instant) -> Option<StopAction> {
        let mut inner = self.inner.lock().unwrap();
        let context = inner.motor_context.clone();
        let identity = inner.connection_identity.clone();
        let task = inner.task.as_mut()?;
        if !same_connection(task, identity.as_ref(), epoch) {
            task.snapshot.phase = Phase::Uncertain;
            task.snapshot.message = "任务结果未确认，请重连原机器人配置核验；未向其他连接发送控制请求".into();
            return None;
        }
        if task.finite_terminal.is_some() || task.motor_terminal || task.leased_terminal { return None; }
        if let Some(control)=&mut task.controller {
            if !control.requested() {return None;}
            if !task.sent {
                finite_complete(&mut inner, super::controller_stop::Outcome::Finished);return None;
            }
            if task.inflight.is_some() || task.probed.is_some_and(|at|now.saturating_duration_since(at)<Duration::from_secs(1)) {return None;}
            if let Err(error)=control.prepare(context.as_ref(),epoch,now) {
                task.snapshot.phase=Phase::Uncertain;task.snapshot.message=error;return None;
            }
            task.snapshot.phase=Phase::Stopping;
            task.snapshot.message=if control.completed() {"Controller 已结束，正在重新确认 DISABLE 输出关闭"} else {"DISABLE 已请求；Controller 远端结果尚未确认，保留占用并继续关闭输出"}.into();
            task.probed=Some(now);
            task.action_next=task.action_next.checked_add(1).expect("task action exhausted");
            let action=task.action_next;task.inflight=Some(action);
            let ticket=task.snapshot.id;let tasks=self.clone();
            return Some(StopAction {ticket,action,message:json!({"op":"joint_command","mode":3}),recovery:false,heartbeat:false,
                permit:Arc::new(move || tasks.inner.lock().unwrap().task.as_ref().is_some_and(|t|t.snapshot.id==ticket && t.inflight==Some(action))) });
        }
        if task.snapshot.kind == Kind::Motor {
            if task.motor.as_ref().is_some_and(|motor| motor.lease_hold) { return None; }
            if !task
                .motor
                .as_ref()
                .unwrap()
                .matches(context.as_ref(), epoch)
            {
                task.snapshot.phase = Phase::Uncertain;
                task.snapshot.message =
                    "Motor 停止未确认，请重新连接原机器人核验；未向另一连接发送 DISABLE".into();
                return None;
            }
            if !stopped(task)
                && (task.owner.epoch != epoch
                    || now.saturating_duration_since(task.motor.as_ref().unwrap().last_command)
                        >= task.motor.as_ref().unwrap().timeout())
            {
                let motor = task.motor.as_ref().unwrap();
                let gap = now.saturating_duration_since(motor.last_command).as_millis();
                let limit = motor.timeout().as_millis();
                stop(task, &format!("Motor 指令流已中断：发送间隔 {gap} ms / 门限 {limit} ms，已请求 DISABLE"));
            }
            if !stopped(task) {
                return None;
            }
            if task.inflight.is_some()
                || task
                    .probed
                    .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(1))
            {
                return None;
            }
            if !task.sent {
                motor_complete(&mut inner);
                return None;
            }
            task.probed = Some(now);
            task.stop_pending = false;
            task.action_next = task
                .action_next
                .checked_add(1)
                .expect("task action exhausted");
            let action = task.action_next;
            task.inflight = Some(action);
            task.motor
                .as_mut()
                .unwrap()
                .stopping(context.as_ref(), epoch, now);
            let ticket = task.snapshot.id;
            let tasks = self.clone();
            return Some(StopAction {
                ticket,
                action,
                message: json!({"op":"joint_command","mode":3}),
                recovery: false,
                heartbeat: false,
                permit: Arc::new(move || {
                    let inner = tasks.inner.lock().unwrap();
                    inner.task.as_ref().is_some_and(|task| task.snapshot.id == ticket
                        && task.inflight == Some(action) && !task.motor_terminal
                        && task.motor.as_ref().is_some_and(|motor| motor.matches(inner.motor_context.as_ref(), epoch)))
                }),
            });
        }
        let new_session = task.owner.epoch != epoch;
        if new_session {
            task.stop_pending = false;
            task.user_cancel = false;
        } else {
            check_owner_timeout(task, now);
        }
        let recovery = new_session || (stopped(task) && !task.stop_pending);
        if task.inflight.is_some() && !task.stop_pending {
            return None;
        }
        let heartbeat = !recovery && !task.stop_pending;
        if heartbeat {
            if !task.admitted
                || !task.sent
                || task.heartbeat_at.is_some_and(|at| {
                    now.saturating_duration_since(at) < Duration::from_millis(500)
                })
            {
                return None;
            }
            task.heartbeat_at = Some(now);
        } else if recovery {
            if task
                .probed
                .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(1))
            {
                return None;
            }
            task.probed = Some(now);
        } else {
            if !task.stop_pending {
                return None;
            }
            task.stop_pending = false;
            task.probed = Some(now);
            if !task.sent {
                leased_complete(&mut inner);
                return None;
            }
        }
        let ticket = task.snapshot.id;
        task.action_next = task
            .action_next
            .checked_add(1)
            .expect("task action sequence exhausted");
        let action = task.action_next;
        task.inflight = Some(action);
        let message = match (task.snapshot.kind, recovery, heartbeat) {
            (Kind::Motor | Kind::Controller | Kind::ArmMode, _, _) => unreachable!("Native task handled above"),
            (Kind::Joint4, false, true) => json!({"op":"joint4_heartbeat","command_id":task.snapshot.command_id}),
            (Kind::Joint4, false, false) => json!({"op":"joint4_cancel","command_id":task.snapshot.command_id}),
            (Kind::Joint4, true, _) => json!({"op":"joint4_task_status","command_id":task.snapshot.command_id}),
            (Kind::Trajectory, false, true) => json!({"op":"trajectory_heartbeat","command_id":task.snapshot.command_id}),
            (Kind::Trajectory, false, false) => json!({"op":"trajectory_cancel","command_id":task.snapshot.command_id}),
            (Kind::Trajectory, true, _) => json!({"op":"trajectory_task_status","command_id":task.snapshot.command_id}),
            (Kind::Gravity, false, true) => json!({"op":"gravity_id_heartbeat","command_id":task.snapshot.command_id}),
            (Kind::Gravity, false, false) => json!({"op":"gravity_id_cancel","command_id":task.snapshot.command_id}),
            (Kind::Gravity, true, _) => json!({"op":"gravity_id_task_status","command_id":task.snapshot.command_id}),
            (Kind::Position, false, true) => {
                json!({"op":"position_motion_heartbeat", "command_id":task.snapshot.command_id})
            }
            (Kind::Pick, false, true) => json!({"op":"visual_pick_status"}),
            (Kind::Position, false, false) => {
                json!({"op":"position_cancel", "command_id":task.snapshot.command_id})
            }
            (Kind::Pick, false, false) => json!({"op":"visual_pick_cancel","command_id":task.snapshot.command_id}),
            (Kind::Position, true, _) => {
                json!({"op":"position_task_status", "command_id":task.snapshot.command_id})
            }
            (Kind::Pick, true, _) => json!({"op":"visual_pick_observe"}),
        };
        let tasks = self.clone();
        Some(StopAction {
            ticket,
            action,
            message,
            recovery,
            heartbeat,
            permit: Arc::new(move || {
                let inner = tasks.inner.lock().unwrap();
                inner.task
                    .as_ref()
                    .is_some_and(|task| {
                        task.snapshot.id == ticket
                            && same_connection(task, inner.connection_identity.as_ref(), epoch)
                            && (!heartbeat
                                || (!stopped(task)
                                    && task.owner.epoch == epoch
                                    && task.seen.elapsed() < Duration::from_secs(5)))
                    })
            }),
        })
    }

    pub fn finish_action(&self, ticket: u64, action: u64) {
        if let Some(task) = self
            .inner
            .lock()
            .unwrap()
            .task
            .as_mut()
            .filter(|task| task.snapshot.id == ticket && task.inflight == Some(action))
        {
            task.inflight = None;
        }
    }

    pub fn stop_error(&self, ticket: u64, error: &str) {
        if let Some(task) = self
            .inner
            .lock()
            .unwrap()
            .task
            .as_mut()
            .filter(|task| task.snapshot.id == ticket && !task.leased_terminal)
        {
            task.snapshot.phase = Phase::Uncertain;
            task.snapshot.message = format!(
                "停止尚未确认：{}",
                error.chars().take(256).collect::<String>()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn owner(label: &str) -> Owner {
        Owner {
            epoch: 1,
            window: WindowToken {
                label: label.into(),
                incarnation: 1,
            },
        }
    }
    fn start(tasks: &Arc<Tasks>, kind: &str, now: Instant) -> Admission {
        tasks.configure_motor(1, &json!({"host":"fixture"}));
        tasks
            .admit(
                owner("page-motion"),
                &json!({"op":kind,"command_id":"command-1"}),
                now,
            )
            .unwrap()
    }
    #[test]
    fn automatic_calibration_reserves_motion_and_releases_without_disabling() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        tasks.configure_motor(1,&json!({"host":"fixture"}));
        assert!(tasks.automation(owner("page-motion")).is_err());
        let reservation=tasks.automation(owner("page-handeye")).unwrap();
        assert!(tasks.begin_arm_mode(owner("page-control")).is_err());
        assert!(tasks.migration("page-handeye").is_err());
        assert!(tasks.admit(owner("page-motion"),&json!({"op":"position_move","command_id":"x"}),now).is_err());
        assert!(tasks.admit(owner("page-handeye"),&json!({"op":"trajectory_command","command_id":"x"}),now).is_err());
        let motion=tasks.admit(owner("page-handeye"),&json!({"op":"position_move","command_id":"auto"}),now).unwrap();
        assert!(motion.permit.as_ref().unwrap()()); // Simulate the transport accepting the send.
        drop(reservation);
        assert!(tasks.snapshot().is_some()); // Cancellation retains the durable task until verified terminal.
        drop(motion);
        let idle=Arc::new(Tasks::default());
        let reservation=idle.automation(owner("page-handeye")).unwrap();drop(reservation);
        assert!(idle.snapshot().is_none());
        assert!(idle.begin_arm_mode(owner("page-control")).is_ok());
    }
    #[test]
    fn controller_reservation_conflicts_with_motion_and_migration_and_unknown_stays_owned() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        assert!(tasks.begin_controller(owner("page-handeye")).is_err());
        let moving=tasks.migration("page-motion").unwrap();
        assert!(tasks.begin_controller(owner("page-motion")).is_err());drop(moving);
        let id=tasks.begin_controller(owner("page-motion")).unwrap();
        for op in ["position_move","visual_pick_start","trajectory_command"] {
            assert!(tasks.admit(owner("page-status"),&json!({"op":op,"command_id":"x"}),now).is_err());
        }
        assert!(tasks.migration("page-motion").is_err());
        tasks.controller_sent(id).unwrap();
        assert!(tasks.controller_sent(id).is_err());
        let command_id=tasks.snapshot().unwrap().command_id;
        tasks.controller_finish(id,false,"SSH result unknown");
        tasks.lost(None,"disconnected");
        assert_eq!(tasks.snapshot().unwrap().message,"SSH result unknown");
        tasks.observe(1,&json!({"op":"position_motion","command_id":command_id,"motion_phase":"succeeded"}));
        assert!(tasks.poll(2,now+Duration::from_secs(30)).is_none());
        assert!(!tasks.recover(id,2,&json!({"command_id":command_id,"terminal":true})));
        assert!(tasks.snapshot().is_some());
        tasks.controller_finish(id+1,true,"");assert!(tasks.snapshot().is_some());
        tasks.controller_finish(id,true,"");assert!(tasks.snapshot().is_none());
        let next=tasks.begin_controller(owner("page-status")).unwrap();
        tasks.controller_finish(id,false,"old");assert_eq!(tasks.snapshot().unwrap().id,next);
        tasks.controller_finish(next,false,"preflight rejected");assert!(tasks.snapshot().is_none());
        let motion=start(&tasks,"position_move",now);
        assert!(tasks.begin_controller(owner("page-motion")).is_err());
        drop(motion);
    }
    #[test]
    fn arm_operation_owns_global_control_and_survives_page_loss_until_proven() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let moving = tasks.migration("page-status").unwrap();
        assert!(tasks.begin_arm_mode(owner("page-status")).is_err()); drop(moving);
        let id = tasks.begin_arm_mode(owner("page-status")).unwrap();
        assert_eq!(tasks.snapshot().unwrap().kind, Kind::ArmMode);
        assert!(tasks.snapshot().unwrap().command_id.starts_with("arm-mode-"));
        assert!(tasks.begin_controller(owner("page-motion")).is_err());
        assert!(tasks.begin_arm_mode(owner("page-status")).is_err());
        assert!(tasks.migration("page-status").is_err());
        for op in ["position_move", "visual_pick_start", "gravity_id_send_goal", "trajectory_command"] {
            assert!(tasks.admit(owner("page-motion"), &json!({"op":op,"command_id":"conflict"}), now).is_err());
        }
        tasks.controller_sent(id).unwrap();
        tasks.lost(Some(&owner("page-status")), "page exited");
        assert_eq!(tasks.snapshot().unwrap().id, id);
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Uncertain);
        assert!(!tasks.controller_finish(id, false, "unknown"));
        tasks.controller_remote_completed(id);
        assert!(tasks.controller_finish(id, true, "verified"));
        assert!(tasks.migration("page-status").is_ok());
        assert!(tasks.begin_arm_mode(owner("page-handeye")).is_err());
    }

    #[test]
    fn explicit_arm_exit_is_bound_to_owner_and_requires_new_shutdown_feedback() {
        let tasks=Arc::new(Tasks::default()); let now=Instant::now();
        let profile=json!({"host":"original","commandTopic":"/cmd","statusTopic":"/status"});
        tasks.configure_motor(1,&profile);
        let status=|seq,stamp| json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":seq,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        tasks.observe(1,&status(1,1));
        let id=tasks.begin_arm_mode(owner("page-control")).unwrap();
        assert!(tasks.request_finished_arm_exit(id,&profile).is_err()); // not sent
        tasks.controller_sent(id).unwrap();
        assert!(tasks.request_finished_arm_exit(id+1,&profile).is_err());
        assert!(tasks.request_finished_arm_exit(id,&json!({"host":"other"})).is_err());
        assert!(tasks.poll(1,now).is_none()); // rejected calls cannot request DISABLE
        tasks.request_finished_arm_exit(id,&profile).unwrap();
        assert!(!tasks.controller_finish(id,true,"late ready"));
        assert!(tasks.begin_arm_mode(owner("page-control")).is_err());
        let action=tasks.poll(1,now).unwrap(); assert!((action.permit)());
        tasks.disable_reply(id,action.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})));
        tasks.observe(1,&status(9,2)); assert!(tasks.snapshot().is_some());
        tasks.observe(1,&status(10,3)); assert!(tasks.snapshot().is_none());
        let next=tasks.begin_arm_mode(owner("page-control")).unwrap(); tasks.controller_sent(next).unwrap();
        assert!(tasks.request_finished_arm_exit(id,&profile).is_err());
        assert!(tasks.poll(1,now).is_none()); // old recovery cannot stop new owner
    }

    #[test]
    fn controller_disable_requires_reassertion_after_remote_completion_and_fresh_output_proof() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        tasks.configure_motor(1,&json!({"host":"original","commandTopic":"/cmd","statusTopic":"/status"}));
        let status=|seq,stamp| json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":seq,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        tasks.observe(1,&status(1,1));
        let id=tasks.begin_controller(owner("page-motion")).unwrap();
        let outcome=tasks.controller_outcome(id).unwrap();tasks.controller_sent(id).unwrap();
        let disabled=tasks.admit(owner("page-motor"),&json!({"op":"joint_command","mode":3}),now).unwrap();
        assert!((disabled.permit.unwrap())()); // User stop always remains sendable.
        let early=tasks.poll(1,now).unwrap();assert!((early.permit)());
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})));
        tasks.observe(1,&status(10,2));assert!(tasks.snapshot().is_some());
        tasks.controller_remote_completed(id);
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})));
        tasks.observe(1,&status(10,3));assert!(tasks.snapshot().is_some());
        assert!(!tasks.controller_finish(id,true,"")); // Target state verification cannot clear a requested stop.
        tasks.finish_action(id,early.action);
        let after=tasks.poll(1,Instant::now()).unwrap();assert!(after.action>early.action);
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":20})));
        tasks.observe(1,&status(20,4));assert!(tasks.snapshot().is_some()); // wrong action number
        tasks.disable_reply(id,after.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":30})));
        tasks.observe(1,&status(29,5));assert!(tasks.snapshot().is_some());
        tasks.observe(1,&status(30,6));assert!(tasks.snapshot().is_none());
        assert_eq!(*outcome.borrow(),super::super::controller_stop::Outcome::Disabled);
        let next=tasks.begin_controller(owner("page-status")).unwrap();
        tasks.disable_reply(id,after.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":40})));
        assert_eq!(tasks.snapshot().unwrap().id,next);
    }
    #[test]
    fn arm_mode_disable_requires_reassertion_after_remote_completion_and_fresh_output_proof() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        tasks.configure_motor(1,&json!({"host":"original","commandTopic":"/cmd","statusTopic":"/status"}));
        let status=|seq,stamp| json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":seq,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        tasks.observe(1,&status(1,1));
        let id=tasks.begin_arm_mode(owner("page-motion")).unwrap();
        let outcome=tasks.controller_outcome(id).unwrap();tasks.controller_sent(id).unwrap();
        let disabled=tasks.admit(owner("page-motor"),&json!({"op":"joint_command","mode":3}),now).unwrap();
        assert!((disabled.permit.unwrap())()); // User stop always remains sendable.
        let early=tasks.poll(1,now).unwrap();assert!((early.permit)());
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})));
        tasks.observe(1,&status(10,2));assert!(tasks.snapshot().is_some());
        tasks.controller_remote_completed(id);
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})));
        tasks.observe(1,&status(10,3));assert!(tasks.snapshot().is_some());
        assert!(!tasks.controller_finish(id,true,"")); // Target state verification cannot clear a requested stop.
        tasks.finish_action(id,early.action);
        let after=tasks.poll(1,Instant::now()).unwrap();assert!(after.action>early.action);
        tasks.disable_reply(id,early.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":20})));
        tasks.observe(1,&status(20,4));assert!(tasks.snapshot().is_some()); // wrong action number
        tasks.disable_reply(id,after.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":30})));
        tasks.observe(1,&status(29,5));assert!(tasks.snapshot().is_some());
        tasks.observe(1,&status(30,6));assert!(tasks.snapshot().is_none());
        assert_eq!(*outcome.borrow(),super::super::controller_stop::Outcome::Disabled);
        let next=tasks.begin_arm_mode(owner("page-status")).unwrap();
        tasks.disable_reply(id,after.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":40})));
        assert_eq!(tasks.snapshot().unwrap().id,next);
    }
    #[test]
    fn supported_disable_stop_is_scoped_to_the_original_robot() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        let profile=json!({"host":"original","commandTopic":"/cmd","statusTopic":"/status"});
        tasks.configure_motor(1,&profile);
        let id=tasks.begin_controller(owner("page-status")).unwrap();tasks.controller_sent(id).unwrap();
        let mut other=profile.clone();other["host"]=json!("other");
        assert!(!tasks.request_controller_disable(&other));assert!(tasks.poll(1,now).is_none());
        assert!(tasks.request_controller_disable(&profile));assert!(tasks.poll(1,now).is_some());
        assert!(!tasks.controller_finish(id,true,""));
    }

    #[test]
    fn controller_stop_before_submission_cancels_switch_but_not_disable_send_permission() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        let id=tasks.begin_controller(owner("page-motion")).unwrap();
        let outcome=tasks.controller_outcome(id).unwrap();
        let stop=tasks.admit(owner("main"),&json!({"op":"joint_command","mode":3}),now).unwrap();
        assert!(tasks.controller_sent(id).is_err());
        assert!(tasks.poll(1,now).is_none());
        assert!(tasks.snapshot().is_none());assert!((stop.permit.unwrap())());
        assert_eq!(*outcome.borrow(),super::super::controller_stop::Outcome::Finished);
    }

    #[test]
    fn controller_and_page_migration_race_has_exactly_one_winner() {
        for _ in 0..32 {
            let tasks=Arc::new(Tasks::default());
            let barrier=Arc::new(std::sync::Barrier::new(2));
            let moving=tasks.clone();let start=barrier.clone();
            let thread=std::thread::spawn(move || {start.wait();moving.migration("page-motion")});
            barrier.wait();let operation=tasks.begin_controller(owner("page-motion"));
            let migration=thread.join().unwrap();
            assert_ne!(operation.is_ok(),migration.is_ok());
        }
    }
    #[test]
    fn controller_lost_before_send_cannot_later_execute() {
        let tasks=Arc::new(Tasks::default());let owner=owner("page-motion");
        let id=tasks.begin_controller(owner.clone()).unwrap();
        tasks.lost(Some(&owner),"window lost");
        assert!(tasks.controller_sent(id).is_err());assert!(tasks.snapshot().is_none());
    }

    #[test]
    fn submitting_tasks_are_exclusive_and_migration_is_atomic_in_both_directions() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let migration = tasks.migration("page-motion").unwrap();
        assert!(tasks
            .admit(
                owner("page-motion"),
                &json!({"op":"position_move","command_id":"x"}),
                now
            )
            .is_err());
        drop(migration);
        let admission = start(&tasks, "position_move", now);
        assert!(tasks.migration("page-motion").is_err());
        assert!(tasks.migration("page-handeye").is_ok());
        for op in [
            "position_move",
            "position_group_start",
            "visual_pick_start",
            "trajectory_command",
            "gravity_id_send_goal",
            "joint_command",
        ] {
            assert!(tasks
                .admit(
                    owner("page-motor"),
                    &json!({"op":op,"mode":1,"command_id":"other"}),
                    now
                )
                .is_err());
        }
        tasks.reply(
            admission.ticket,
            1,
            &json!({"op":"position_move"}),
            Ok(&json!({"op":"position_move_ack","command_id":"command-1","accepted":false})),
        );
        assert!(tasks.snapshot().is_none());
        assert!(!admission.permit.unwrap()());
    }
    #[test]
    fn uncertain_admission_cancels_once_and_only_matching_terminal_releases() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "position_move", now);
        assert!(admission.permit.as_ref().unwrap()());
        tasks.reply(
            admission.ticket,
            1,
            &json!({"op":"position_move"}),
            Err("timeout"),
        );
        assert!(!admission.permit.unwrap()());
        let stop = tasks.poll(1, now).unwrap();
        assert_eq!(
            stop.message,
            json!({"op":"position_cancel","command_id":"command-1"})
        );
        assert!(tasks.poll(1, now).is_none());
        tasks.observe(1, &json!({"op":"position_cancel_ack"}));
        tasks.observe(
            1,
            &json!({"op":"position_motion","command_id":"other","motion_phase":"canceled"}),
        );
        tasks.observe(
            1,
            &json!({"op":"position_motion","command_id":"command-1","motion_phase":"stop_failed"}),
        );
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Uncertain);
        tasks.reply(
            admission.ticket,
            1,
            &json!({"op":"position_move"}),
            Ok(&json!({"op":"position_move_ack","accepted":true,"command_id":"command-1"})),
        );
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Uncertain);
        tasks.observe(
            1,
            &json!({"op":"position_motion","command_id":"command-1","motion_phase":"canceled"}),
        );
        assert!(tasks.snapshot().is_none());
        assert!(!(stop.permit)());
    }
    #[test]
    fn other_windows_cannot_renew_a_task_even_with_a_query_prepared_before_admission() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let other = tasks
            .admit(owner("main"), &json!({"op":"position_motion_info"}), now)
            .unwrap();
        let admission = start(&tasks, "position_group_start", now);
        assert!(admission.permit.unwrap()());
        assert!(!other.permit.unwrap()());
        let own = tasks
            .admit(
                owner("page-motion"),
                &json!({"op":"position_motion_info"}),
                now,
            )
            .unwrap();
        assert!(own.permit.as_ref().unwrap()());
        tasks.touch(&owner("main"), now + Duration::from_secs(4));
        assert!(tasks.poll(1, now + Duration::from_secs(5)).is_some());
        assert!(!own.permit.unwrap()());
    }
    #[test]
    fn stale_pick_cancel_cannot_stop_a_successor_or_escape_the_writer_fence() {
        let tasks=Arc::new(Tasks::default()); let now=Instant::now();
        let first=start(&tasks,"visual_pick_start",now); assert!(first.permit.unwrap()());
        let old=tasks.admit(owner("main"),&json!({"op":"visual_pick_cancel","command_id":"command-1"}),now).unwrap();
        tasks.observe(1,&json!({"op":"visual_pick_state","command_id":"command-1","pick_phase":"canceled","busy":false}));
        let next=tasks.admit(owner("page-motion"),&json!({"op":"visual_pick_start","command_id":"next-pick"}),now).unwrap();
        assert!(next.permit.unwrap()()); assert!(!old.permit.unwrap()());
        for request in [json!({"op":"visual_pick_cancel"}),json!({"op":"visual_pick_cancel","command_id":"command-1"})] {
            assert!(tasks.admit(owner("main"),&request,now).is_err());
            assert_eq!(tasks.snapshot().unwrap().phase,Phase::Submitting);
        }
        tasks.lost(Some(&owner("page-motion")),"page gone");
        let cancel=tasks.poll(1,now).unwrap(); assert_eq!(cancel.message,json!({"op":"visual_pick_cancel","command_id":"next-pick"}));
    }

    #[test]
    fn pick_child_motion_and_false_idle_do_not_release_pick_or_unknown_stop() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "visual_pick_start", now);
        assert!(admission.permit.unwrap()());
        tasks.observe(1, &json!({"op":"position_motion","command_id":"command-1-vp-1","motion_phase":"succeeded"}));
        tasks.observe(1, &json!({"op":"visual_pick_state","command_id":"command-1","pick_phase":"holding","busy":true}));
        assert!(tasks.snapshot().is_some());
        let cancel = tasks
            .admit(owner("main"), &json!({"op":"visual_pick_cancel","command_id":"command-1"}), now)
            .unwrap();
        assert!(cancel.permit.unwrap()());
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Stopping);
        tasks.observe(1, &json!({"op":"visual_pick_state","command_id":"command-1","pick_phase":"canceled","busy":false}));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn owner_incarnation_and_epoch_are_fenced_and_idle_alone_cannot_prove_old_motion_stopped() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "position_move", now);
        assert!(admission.permit.unwrap()());
        let mut reopened = owner("page-motion");
        reopened.window.incarnation += 1;
        let heartbeat = tasks
            .admit(reopened, &json!({"op":"position_motion_info"}), now)
            .unwrap();
        assert!(!heartbeat.permit.unwrap()());
        tasks.lost(None, "disconnected");
        tasks.configure_motor(2, &json!({"host":"fixture"}));
        let probe = tasks.poll(2, now).unwrap();
        assert!(probe.recovery);
        for (epoch, value) in [
            (0, json!({"op":"position_motion_info","busy":false})),
            (2, json!({"op":"position_motion_info","busy":true})),
            (2, json!({"op":"position_motion_info"})),
            (2, json!({"op":"visual_pick_state","busy":false})),
        ] {
            tasks.recover(admission.ticket.unwrap(), epoch, &value);
            assert!(tasks.snapshot().is_some());
        }
        tasks.recover(
            admission.ticket.unwrap(),
            2,
            &json!({"op":"position_motion_info","busy":false}),
        );
        assert!(tasks.snapshot().is_some());
    }
    #[test]
    fn reconnect_pick_requires_the_same_command_and_a_confirmed_terminal() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "visual_pick_start", now);
        assert!(admission.permit.unwrap()());
        tasks.lost(None, "disconnected");
        tasks.configure_motor(2, &json!({"host":"fixture"}));
        for value in [
            json!({"op":"visual_pick_state","command_id":"","pick_phase":"idle","busy":false}),
            json!({"op":"visual_pick_state","command_id":"other","pick_phase":"canceled","busy":false}),
            json!({"op":"visual_pick_state","command_id":"command-1","pick_phase":"stop_failed","busy":false}),
        ] {
            tasks.recover(admission.ticket.unwrap(), 2, &value);
            assert!(tasks.snapshot().is_some());
        }
        tasks.recover(admission.ticket.unwrap(), 2, &json!({"op":"visual_pick_state","command_id":"command-1","pick_phase":"canceled","busy":false}));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn unsent_admission_failure_and_lost_owner_do_not_leave_a_phantom_task() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "position_move", now);
        tasks.reply(
            admission.ticket,
            1,
            &json!({"op":"position_move"}),
            Err("queue full"),
        );
        assert!(tasks.snapshot().is_none());
        assert!(!admission.permit.unwrap()());
        let admission = start(&tasks, "position_move", now);
        tasks.lost(Some(&owner("page-motion")), "closed");
        assert!(tasks.poll(1, now).is_none());
        assert!(tasks.snapshot().is_none());
        assert!(!admission.permit.unwrap()());
    }

    #[test]
    fn user_cancel_is_typed_bound_to_its_command_and_cannot_override_a_protective_stop() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let page = owner("page-motion");
        let cancel = json!({"op":"position_cancel","command_id":"command-1","user_cancel":true});
        let admission = start(&tasks, "position_group_start", now);
        assert!(admission.permit.unwrap()());
        let original = tasks.snapshot();
        for invalid in [json!("true"), json!(1), Value::Null] {
            let mut message = cancel.clone();
            message["user_cancel"] = invalid;
            assert!(tasks.admit(page.clone(), &message, now).is_err());
        }
        let mut stale = cancel.clone();
        stale["command_id"] = json!("stale");
        assert!(tasks.admit(page.clone(), &stale, now).is_err());
        assert_eq!(tasks.snapshot(), original);
        tasks.lost(Some(&page), "owner lost");
        assert!(tasks.admit(page, &cancel, now).is_err());
        let stop = tasks.poll(1, now).unwrap();
        assert_eq!(stop.message, json!({"op":"position_cancel","command_id":"command-1"}));
        assert!((stop.permit)());
    }

    #[test]
    fn user_cancel_is_upgraded_on_owner_loss_before_write_or_after_ack() {
        for written in [false, true] {
            let tasks = Arc::new(Tasks::default());
            let now = Instant::now();
            let page = owner("page-motion");
            assert!(start(&tasks, "position_move", now).permit.unwrap()());
            let message = json!({"op":"position_cancel","command_id":"command-1","user_cancel":true});
            let permit = tasks.admit(page.clone(), &message, now).unwrap().permit.unwrap();
            if written {
                assert!(permit());
                tasks.observe(1, &json!({"op":"position_cancel_ack"}));
            }
            let query = tasks.poll(1, now).unwrap();
            assert!(query.recovery);
            tasks.lost(Some(&page), "owner lost");
            assert!(!permit(), "a queued manual cancel must not survive owner loss");
            let stop = tasks.poll(1, now).unwrap();
            assert_eq!(stop.message, json!({"op":"position_cancel","command_id":"command-1"}));
            assert!((stop.permit)());
            tasks.finish_action(query.ticket, query.action);
            tasks.lost(Some(&page), "duplicate owner loss");
            assert!(tasks.poll(1, now).is_none());
            tasks.finish_action(stop.ticket, stop.action);
            assert!(tasks.poll(1, now + Duration::from_secs(1)).unwrap().recovery);
            tasks.observe(1, &json!({"op":"position_motion","command_id":"command-1","motion_phase":"canceled"}));
            assert!(tasks.snapshot().is_none());
            assert!(!(stop.permit)());
        }
    }

    #[test]
    fn user_cancel_is_upgraded_on_owner_timeout_or_unconfirmed_stop() {
        for timeout in [false, true] {
            let tasks = Arc::new(Tasks::default());
            let now = Instant::now();
            let page = owner("page-motion");
            assert!(start(&tasks, "position_move", now).permit.unwrap()());
            let message = json!({"op":"position_cancel","command_id":"command-1","user_cancel":true});
            let permit = tasks.admit(page.clone(), &message, now).unwrap().permit.unwrap();
            assert!(permit());
            if timeout {
                tasks.touch(&owner("page-monitor"), now + Duration::from_secs(4));
            } else {
                tasks.observe(1, &json!({"op":"position_motion","command_id":"command-1","motion_phase":"stop_failed"}));
            }
            let at = if timeout { now + Duration::from_secs(5) } else { now };
            let stop = tasks.poll(1, at).unwrap();
            assert_eq!(stop.message, json!({"op":"position_cancel","command_id":"command-1"}));
            assert!(!permit());
            assert!((stop.permit)());
            assert!(tasks.admit(page, &message, at).is_err());
        }
    }

    #[test]
    fn native_heartbeats_never_count_as_owner_liveness_and_cancel_overtakes_slow_heartbeat() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "position_move", now);
        assert!(admission.permit.unwrap()());
        tasks.reply(
            admission.ticket,
            1,
            &json!({"op":"position_move"}),
            Ok(&json!({"op":"position_move_ack","accepted":true,"command_id":"command-1"})),
        );
        let heartbeat = tasks.poll(1, now).unwrap();
        assert!(heartbeat.heartbeat && (heartbeat.permit)());
        assert_eq!(heartbeat.message["op"], "position_motion_heartbeat");
        assert!(tasks.poll(1, now + Duration::from_secs(1)).is_none());
        tasks.touch(&owner("page-monitor"), now + Duration::from_secs(4));
        let cancel = tasks.poll(1, now + Duration::from_secs(5)).unwrap();
        assert_eq!(cancel.message["op"], "position_cancel");
        assert!(cancel.message.get("user_cancel").is_none());
        assert!(!cancel.heartbeat && (cancel.permit)());
        assert!(!(heartbeat.permit)());
        tasks.heartbeat_reply(heartbeat.ticket, 1,
            Ok(&json!({"op":"position_motion_heartbeat_ack","renewed":true,"command_id":"command-1"})));
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Stopping);
        tasks.finish_action(heartbeat.ticket, heartbeat.action);
        // A late heartbeat must not remove the pending cancel's in-flight gate.
        assert!(tasks.poll(1, now + Duration::from_secs(7)).is_none());
        tasks.finish_action(cancel.ticket, cancel.action);
        let recovery = tasks.poll(1, now + Duration::from_secs(7)).unwrap();
        assert!(recovery.recovery);
        assert_eq!(recovery.message["op"], "position_task_status");
        tasks.observe(
            1,
            &json!({"op":"position_motion","command_id":"command-1","motion_phase":"canceled"}),
        );
        let next = start(&tasks, "position_move", now);
        assert!(next.permit.unwrap()());
        assert!(!(recovery.permit)());
    }

    #[test]
    fn failed_renewal_requests_stop_and_late_pick_reply_cannot_release_successor() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let first = start(&tasks, "visual_pick_start", now);
        assert!(first.permit.unwrap()());
        tasks.observe(1, &json!({"op":"visual_pick_state","command_id":"command-1","busy":true,"pick_phase":"approaching"}));
        let heartbeat = tasks.poll(1, now).unwrap();
        assert_eq!(heartbeat.message["op"], "visual_pick_status");
        tasks.heartbeat_reply(heartbeat.ticket, 1, Err("timeout"));
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Stopping);
        assert_eq!(
            tasks.poll(1, now).unwrap().message["op"],
            "visual_pick_cancel"
        );
        tasks.observe(1, &json!({"op":"visual_pick_state","command_id":"command-1","busy":false,"pick_phase":"canceled"}));
        let second = start(&tasks, "visual_pick_start", now);
        assert!(second.permit.unwrap()());
        tasks.heartbeat_reply(heartbeat.ticket, 1, Ok(&json!({"op":"visual_pick_state","command_id":"command-1","busy":false,"pick_phase":"holding"})));
        assert_eq!(tasks.snapshot().unwrap().id, second.ticket.unwrap());
    }

    #[test]
    fn position_recovery_requires_matching_retained_terminal_evidence() {
        let tasks = Arc::new(Tasks::default());
        let now = Instant::now();
        let admission = start(&tasks, "position_group_start", now);
        assert!(admission.permit.unwrap()());
        tasks.lost(None, "disconnected");
        tasks.configure_motor(2, &json!({"host":"fixture"}));
        let probe = tasks.poll(2, now).unwrap();
        assert_eq!(probe.message["op"], "position_task_status");
        let proof = json!({"op":"position_task_status","command_id":"command-1","known":true,"terminal":true,"motion_phase":"canceled",
            "motion_state":{"op":"position_motion","command_id":"command-1","motion_phase":"canceled","group_phase":"canceled","group_step_index":2}});
        for (key, bad) in [
            ("known", json!(false)),
            ("terminal", json!(false)),
            ("command_id", json!("other")),
            ("motion_phase", json!("stop_failed")),
            ("motion_state", Value::Null),
            (
                "motion_state",
                json!({"op":"position_motion","command_id":"other","motion_phase":"canceled"}),
            ),
            (
                "motion_state",
                json!({"op":"position_motion","command_id":"command-1","motion_phase":"executing"}),
            ),
        ] {
            let mut invalid = proof.clone();
            invalid[key] = bad;
            tasks.recover(admission.ticket.unwrap(), 2, &invalid);
            assert!(tasks.snapshot().is_some());
        }
        tasks.recover(admission.ticket.unwrap(), 0, &proof);
        assert!(tasks.snapshot().is_some());
        tasks.recover(admission.ticket.unwrap(), 2, &proof);
        assert!(tasks.snapshot().is_none());
        let successor = start(&tasks, "position_move", now);
        assert!(successor.permit.unwrap()());
        assert!(!tasks.recover(admission.ticket.unwrap(), 2, &proof));
        assert_eq!(tasks.snapshot().unwrap().id, successor.ticket.unwrap());
    }
}

#[cfg(test)]
mod motor_tests {
    use super::*;
    fn owner(label: &str, epoch: u64) -> Owner {
        Owner {
            epoch,
            window: WindowToken {
                label: label.into(),
                incarnation: 1,
            },
        }
    }
    fn profile(host: &str) -> Value {
        json!({"host":host,"username":"bot","sshPort":22,"remotePort":8765,"rosDomainId":0,"statusTopic":"/status","commandTopic":"/command"})
    }
    fn feedback(sequence: u32, mode: u8, stamp: u64) -> Value {
        json!({"op":"topic_message","topic":"/status","data":{"mode":mode,"last_command_sequence":sequence,"header":{"stamp":{"sec":stamp,"nanosec":0}}}})
    }
    fn started() -> Arc<Tasks> {
        let tasks = Arc::new(Tasks::default());
        tasks.configure_motor(1, &profile("first"));
        tasks.observe(1, &feedback(1, 3, 1));
        let request = json!({"op":"joint_command","mode":1});
        let admission = tasks
            .admit(owner("page-motor", 1), &request, Instant::now())
            .unwrap();
        assert!(admission.permit.unwrap()());
        tasks.reply(
            admission.ticket,
            1,
            &request,
            Ok(&json!({"op":"joint_command_ack","mode":1,"sequence":2})),
        );
        tasks
    }
    #[test]
    fn v2_configuration_is_owned_before_publish_and_stop_revokes_queued_work() {
        use super::super::motor_v2_task::tests::{caps,acquire};
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        tasks.configure_motor(1,&profile("first"));tasks.observe(1,&feedback(1,3,1));
        tasks.observe(1,&json!({"op":"motor_capabilities","motor_control":caps()}));
        let request=acquire();
        assert!(tasks.admit(owner("page-motion",1),&request,now).is_err());
        let admission=tasks.admit(owner("page-motor",1),&request,now).unwrap();
        assert!(tasks.migration("page-motor").is_err());
        assert!(tasks.admit(owner("page-motion",1),&json!({"op":"position_move","command_id":"conflict"}),now).is_err());
        let stop=tasks.admit(owner("page-status",1),&json!({"op":"joint_command","mode":3}),now).unwrap();
        assert!((stop.permit.unwrap())());assert!(!(admission.permit.unwrap())());
        tasks.reply(stop.ticket,1,&json!({"op":"joint_command","mode":3}),Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        tasks.observe(1,&feedback(5,3,2));assert!(tasks.snapshot().is_some()); // V1 proof is insufficient for V2
        let mut proof=caps();proof["stamp_ns"]=json!("101");proof["last_command_sequence"]=json!(5);
        tasks.observe(1,&json!({"op":"motor_control_status","motor_control":proof}));assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn managed_drive_preflight_accepts_pos_vel_but_keeps_freshness_and_fault_gates() {
        use super::super::motor_v2_task::tests::caps;
        for (key, value, allowed) in [("protocol_version",json!(4),true), ("protocol_version",json!(3),false),
            ("fault_code",json!(11),false), ("switching",json!(true),false), ("operation_state",json!(1),false),
            ("mode",json!(2),false), ("fresh",json!(false),false), ("age_ms",json!(1000),false)] {
            let tasks = Arc::new(Tasks::default());
            tasks.configure_motor(1, &profile("first"));
            tasks.observe(1, &feedback(1, 3, 1));
            let mut status = caps(); status["protocol_version"] = json!(4); status[key] = value;
            tasks.observe(1, &json!({"op":"motor_control_status","motor_control":status}));
            assert_eq!(tasks.trajectory_activation_ready().is_ok(), allowed, "{key}");
            assert!(tasks.manager_activation_ready().is_err());
        }
    }

    #[test]
    fn controller_activation_rejects_retained_owner_even_with_zero_lease() {
        use super::super::motor_v2_task::tests::caps;
        let tasks = Arc::new(Tasks::default());
        tasks.configure_motor(1, &profile("first"));
        tasks.observe(1, &feedback(1, 3, 1));
        let mut status = caps();
        status["control_modes"] = json!(["MIT", "MIT", "MIT", "MIT", "MIT", "MIT", "MIT"]);
        status["verified_joint_mask"] = json!(127);
        status["lease_id"] = json!(0);
        status["owner_source_id"] = json!("123");
        tasks.observe(1, &json!({"op":"motor_control_status", "motor_control":status}));
        assert!(tasks.manager_activation_ready().unwrap_err().contains("V2 控制权"));
        status["owner_source_id"] = json!("0");
        status["stamp_ns"] = json!("101");
        tasks.observe(1, &json!({"op":"motor_control_status", "motor_control":status}));
        assert!(tasks.manager_activation_ready().is_ok());
    }

    fn v2_started() -> (Arc<Tasks>, Value, Value, u64) {
        use super::super::motor_v2_task::tests::{caps,acquire};
        let tasks = Arc::new(Tasks::default()); tasks.configure_motor(1, &profile("first"));
        tasks.observe(1, &feedback(1,3,1)); tasks.observe(1, &json!({"motor_control":caps()}));
        let request = acquire(); let admission = tasks.admit(owner("page-motor",1), &request, Instant::now()).unwrap();
        assert!(admission.permit.unwrap()());
        let mut leased = caps(); leased["stamp_ns"] = json!("101"); leased["lease_id"] = json!(12);
        let reply = json!({"op":"motor_control_lease_ack","motor_control":leased});
        tasks.reply(admission.ticket,1,&request,Ok(&reply)); tasks.observe(1,&reply);
        let frame = json!({"op":"motor_command_v2","boot_id":"99","control_epoch":7,"active_joint_mask":1,"control_mode":"POS_VEL","lease_id":12,"mode":1,"confirmation":"ARMED"});
        (tasks, frame, leased, admission.ticket.unwrap())
    }
    #[test]
    fn expired_lease_hold_fences_targets_retains_occupancy_and_requires_explicit_disable() {
        let (tasks, frame, mut held, _) = v2_started(); let now = Instant::now();
        let first = tasks.admit(owner("page-motor",1), &frame, now).unwrap();
        assert!(first.permit.unwrap()());
        held["stamp_ns"]=json!("102"); held["lease_id"]=json!(0); held["mode"]=json!(0);
        held["enabled_joint_mask"]=json!(1); held["disabled_verified"]=json!(false);
        tasks.observe(1,&json!({"motor_control":held}));
        assert!(tasks.snapshot().unwrap().message.contains("HOLD"));
        assert!(tasks.admit(owner("page-motor",1),&frame,now).is_err());
        tasks.lost(None,"late stream error / window loss");
        assert!(tasks.poll(1,now+Duration::from_secs(30)).is_none());
        assert!(tasks.migration("page-motor").is_err());
        held["stamp_ns"]=json!("103");held["fault_code"]=json!(11);
        tasks.observe(1,&json!({"motor_control":held}));
        assert!(tasks.poll(1,now+Duration::from_secs(60)).is_none());
        let command=json!({"op":"joint_command","mode":3});
        let stop=tasks.admit(owner("page-motor",1),&command,Instant::now()).unwrap();
        assert!(stop.permit.unwrap()());
        tasks.reply(stop.ticket,1,&command,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        held["stamp_ns"]=json!("104");held["mode"]=json!(3);held["enabled_joint_mask"]=json!(0);
        held["disabled_verified"]=json!(true);held["last_command_sequence"]=json!(5);
        tasks.observe(1,&json!({"motor_control":held}));
        tasks.observe(1,&feedback(5,3,2));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn late_command_error_carries_hold_before_the_periodic_status_push() {
        let (tasks, frame, mut held, id) = v2_started(); let now = Instant::now();
        assert!(tasks.admit(owner("page-motor",1),&frame,now).unwrap().permit.unwrap()());
        held["stamp_ns"]=json!("102");held["lease_id"]=json!(0);held["mode"]=json!(0);
        held["enabled_joint_mask"]=json!(1);held["disabled_verified"]=json!(false);
        tasks.reply(Some(id),1,&frame,Ok(&json!({"op":"error","message":"lease revoked","motor_control":held})));
        assert!(tasks.snapshot().unwrap().message.contains("HOLD"));
        assert!(tasks.poll(1,now+Duration::from_secs(3)).is_none());
        assert!(tasks.admit(owner("page-motor",1),&frame,now).is_err());
    }
    #[test]
    fn fresh_hold_fences_queued_automatic_disable_but_never_cancels_explicit_stop() {
        for explicit in [false, true] {
            let (tasks,frame,mut held,_)=v2_started();let now=Instant::now();
            assert!(tasks.admit(owner("page-motor",1),&frame,now).unwrap().permit.unwrap()());
            let permit = if explicit {
                tasks.admit(owner("page-motor",1),&json!({"op":"joint_command","mode":3}),now).unwrap().permit.unwrap()
            } else {
                tasks.poll(1,now+Duration::from_millis(300)).unwrap().permit
            };
            held["stamp_ns"]=json!("102");held["lease_id"]=json!(0);held["mode"]=json!(0);
            held["enabled_joint_mask"]=json!(1);held["disabled_verified"]=json!(false);
            tasks.observe(1,&json!({"motor_control":held}));
            assert_eq!(permit(),explicit);
            assert_eq!(tasks.inner.lock().unwrap().task.as_ref().unwrap().motor.as_ref().unwrap().lease_hold,!explicit);
        }
    }
    #[test]
    fn expired_lease_alone_wrong_identity_or_drive_fault_does_not_prove_hold() {
        for (key,value) in [("mode",json!(1)),("boot_id",json!("100")),("control_epoch",json!(8)),
            ("owner_source_id",json!("43")),("selected_joint_mask",json!(2)),("enabled_joint_mask",json!(0)),
            ("fault_code",json!(7)),("fresh",json!(false))] {
            let (tasks,frame,mut held,_)=v2_started();let now=Instant::now();
            assert!(tasks.admit(owner("page-motor",1),&frame,now).unwrap().permit.unwrap()());
            held["stamp_ns"]=json!("102");held["lease_id"]=json!(0);held["mode"]=json!(0);
            held["enabled_joint_mask"]=json!(1);held["disabled_verified"]=json!(false);held[key]=value;
            tasks.observe(1,&json!({"motor_control":held}));
            assert!(!tasks.inner.lock().unwrap().task.as_ref().unwrap().motor.as_ref().unwrap().lease_hold,"{key}");
        }
    }
    #[test]
    fn fault_recovery_replaces_only_owned_stopped_motor_and_retains_lock_until_proof() {
        use super::super::motor_v2_task::tests::{fault_caps,recovery,recovered};
        let (tasks, _, _, id)=v2_started(); let now=Instant::now();
        let mut fault=fault_caps();fault["stamp_ns"]=json!("102");
        tasks.observe(1,&json!({"motor_control":fault}));
        let stop_request=json!({"op":"joint_command","mode":3});
        let stop=tasks.admit(owner("page-motor",1),&stop_request,now).unwrap(); assert!(stop.permit.unwrap()());
        tasks.reply(stop.ticket,1,&stop_request,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        assert!(tasks.admit(owner("other",1),&recovery(),now).is_err());
        let pending_stop=tasks.poll(1,now);
        let r=tasks.admit(owner("page-motor",1),&recovery(),now).unwrap();
        assert_eq!(r.ticket,Some(id));assert!(r.permit.unwrap()());
        if let Some(old)=pending_stop {assert!(!(old.permit)());}
        assert!(tasks.migration("page-motor").is_err());
        assert!(tasks.admit(owner("page-motion",1),&json!({"op":"position_move","command_id":"new"}),now).is_err());
        assert!(tasks.poll(1,now+Duration::from_millis(300)).is_none());
        let mut reply=recovered();reply["motor_control"]["stamp_ns"]=json!("103");
        tasks.reply(Some(id),1,&recovery(),Ok(&reply));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn restored_fault_recovery_requires_original_robot_and_rebinds_only_explicit_request() {
        use super::super::motor_v2_task::tests::{fault_caps,recovery,recovered};
        let tasks=Arc::new(Tasks::default());
        let id=tasks.restore_motor("motor-faulted".into(),&profile("first"),true).unwrap();
        tasks.configure_motor(1,&profile("other"));tasks.observe(1,&feedback(1,3,1));
        tasks.observe(1,&json!({"motor_control":fault_caps()}));
        assert!(tasks.admit(owner("page-motor",1),&recovery(),Instant::now()).is_err());
        tasks.configure_motor(2,&profile("first"));tasks.observe(2,&feedback(1,3,1));
        tasks.observe(2,&json!({"motor_control":fault_caps()}));
        assert_eq!(tasks.snapshot().unwrap().epoch,0); // reconnect alone does not send clear or transfer owner
        let r=tasks.admit(owner("page-motor",2),&recovery(),Instant::now()).unwrap();
        assert_eq!(r.ticket,Some(id));assert!(r.permit.unwrap()());
        assert_eq!(tasks.snapshot().unwrap().epoch,2);
        tasks.reply(Some(id),0,&recovery(),Ok(&recovered()));assert!(tasks.motor_terminal().is_none());
        tasks.reply(Some(id),2,&recovery(),Ok(&recovered()));assert!(tasks.motor_terminal().is_some());
        assert!(tasks.migration("page-motor").is_err()); // durable cleanup still owns reservation
    }
    #[test]
    fn failed_recovery_keeps_previous_motion_reservation_and_requests_disable() {
        use super::super::motor_v2_task::tests::{fault_caps,recovery};
        let (tasks,_,_,id)=v2_started();let now=Instant::now();
        let mut fault=fault_caps();fault["stamp_ns"]=json!("102");
        tasks.observe(1,&json!({"motor_control":fault}));
        tasks.admit(owner("page-motor",1),&json!({"op":"joint_command","mode":3}),now).unwrap();
        let r=tasks.admit(owner("page-motor",1),&recovery(),now).unwrap();assert!(r.permit.unwrap()());
        tasks.reply(Some(id),1,&recovery(),Err("timeout"));
        assert!(tasks.snapshot().is_some());assert!(tasks.migration("page-motor").is_err());
        let stop=tasks.poll(1,now).unwrap();assert_eq!(stop.message["mode"],3);assert!((stop.permit)());
    }
    #[test]
    fn recovery_stop_fences_queued_request_and_late_success() {
        use super::super::motor_v2_task::tests::{fault_caps,recovery,recovered};
        let tasks=Arc::new(Tasks::default());tasks.configure_motor(1,&profile("first"));
        tasks.observe(1,&feedback(1,3,1));tasks.observe(1,&json!({"motor_control":fault_caps()}));
        let r=tasks.admit(owner("page-motor",1),&recovery(),Instant::now()).unwrap();
        let stop=tasks.admit(owner("page-status",1),&json!({"op":"joint_command","mode":3}),Instant::now()).unwrap();
        assert!(stop.permit.unwrap()());assert!(!r.permit.unwrap()());
        tasks.reply(r.ticket,1,&recovery(),Ok(&recovered()));
        assert!(tasks.snapshot().is_some());
    }
    #[test]
    fn late_ack_does_not_renew_transport_deadline_or_revive_stopped_v2_stream() {
        let (tasks, frame, _, id) = v2_started();
        let first=tasks.admit(owner("page-motor",1),&frame,Instant::now()).unwrap(); assert!(first.permit.unwrap()());
        let written = Instant::now() - Duration::from_millis(260);
        tasks.inner.lock().unwrap().task.as_mut().unwrap().motor.as_mut().unwrap().last_command = written;
        let ack = json!({"op":"motor_command_v2_ack","boot_id":"99","control_epoch":7,"lease_id":12,"mode":1,"sequence":5});
        tasks.reply(Some(id),1,&frame,Ok(&ack));
        assert_eq!(tasks.inner.lock().unwrap().task.as_ref().unwrap().motor.as_ref().unwrap().last_command, written);
        let admission = tasks.admit(owner("page-motor",1),&frame,Instant::now()).unwrap();
        assert!(!admission.permit.unwrap()()); assert_eq!(tasks.snapshot().unwrap().phase,Phase::Stopping);
        tasks.reply(Some(id),1,&frame,Ok(&ack)); assert_eq!(tasks.snapshot().unwrap().phase,Phase::Stopping);
    }
    #[test]
    fn stopped_motor_renewal_reports_original_stop_cause_instead_of_self_conflict() {
        let (tasks, frame, _, _) = v2_started();
        let first=tasks.admit(owner("page-motor",1),&frame,Instant::now()).unwrap(); assert!(first.permit.unwrap()());
        tasks.lost(None,"Motor 页面续期超时：302 ms ≥ 250 ms");
        // An in-flight publication ACK can arrive after the watchdog stops the stream.
        let id = tasks.snapshot().unwrap().id;
        let ack = json!({"op":"motor_command_v2_ack","boot_id":"99","control_epoch":7,"lease_id":12,"mode":1,"sequence":5});
        tasks.reply(Some(id),1,&frame,Ok(&ack));
        let error=tasks.admit(owner("page-motor",1),&frame,Instant::now()).err().unwrap();
        assert!(error.contains("页面续期超时：302 ms"));
        assert!(!error.contains("持有运动任务"));
        let stop=tasks.admit(owner("page-motor",1),&json!({"op":"joint_command","mode":3}),Instant::now()).unwrap();
        assert!(stop.permit.unwrap()());
    }
    #[test]
    fn acquired_lease_gets_one_500ms_first_write_window_then_250ms_stream_deadline() {
        let (tasks, frame, _, _) = v2_started();
        tasks.inner.lock().unwrap().task.as_mut().unwrap().motor.as_mut().unwrap().last_command = Instant::now()-Duration::from_millis(300);
        let first=tasks.admit(owner("page-motor",1),&frame,Instant::now()).unwrap(); assert!(first.permit.unwrap()());
        assert_eq!(tasks.inner.lock().unwrap().task.as_ref().unwrap().motor.as_ref().unwrap().timeout(),Duration::from_millis(250));
        let (expired, frame, _, _) = v2_started();
        expired.inner.lock().unwrap().task.as_mut().unwrap().motor.as_mut().unwrap().last_command=Instant::now()-Duration::from_millis(501);
        let first=expired.admit(owner("page-motor",1),&frame,Instant::now()).unwrap(); assert!(!first.permit.unwrap()());
    }
    #[test]
    fn stop_fences_late_lease_grant_and_an_old_automatic_stop_ack() {
        use super::super::motor_v2_task::tests::{caps,acquire};
        let tasks=Arc::new(Tasks::default()); tasks.configure_motor(1,&profile("first"));
        tasks.observe(1,&feedback(1,3,1)); tasks.observe(1,&json!({"motor_control":caps()}));
        let request=acquire(); let admission=tasks.admit(owner("page-motor",1),&request,Instant::now()).unwrap(); assert!(admission.permit.unwrap()());
        tasks.lost(None,"owner closed"); let automatic=tasks.poll(1,Instant::now()).unwrap(); assert!((automatic.permit)());
        let explicit=tasks.admit(owner("page-status",1),&json!({"op":"joint_command","mode":3}),Instant::now()).unwrap(); assert!(explicit.permit.unwrap()());
        tasks.disable_reply(automatic.ticket,automatic.action,1,Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        let mut granted=caps(); granted["stamp_ns"]=json!("101"); granted["lease_id"]=json!(12);
        tasks.reply(admission.ticket,1,&request,Ok(&json!({"op":"motor_control_lease_ack","motor_control":granted})));
        assert_eq!(tasks.snapshot().unwrap().phase,Phase::Stopping);
        let frame=json!({"op":"motor_command_v2","boot_id":"99","control_epoch":7,"lease_id":12,"active_joint_mask":1,"control_mode":"POS_VEL","mode":1,"confirmation":"ARMED"});
        assert!(tasks.admit(owner("page-motor",1),&frame,Instant::now()).is_err());
        let mut proof=caps(); proof["stamp_ns"]=json!("102"); proof["last_command_sequence"]=json!(5);
        tasks.observe(1,&json!({"motor_control":proof})); tasks.observe(1,&feedback(5,3,2));
        assert!(tasks.snapshot().is_some(),"old automatic ACK cannot acknowledge the newer explicit stop");
        tasks.reply(explicit.ticket,1,&json!({"op":"joint_command","mode":3}),Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        assert!(tasks.snapshot().is_none());
    }
    #[test]
    fn queued_v2_frame_rechecks_firmware_boot_epoch_and_lease_at_transport_write() {
        for (key, value) in [("boot_id",json!("100")),("control_epoch",json!(8)),("lease_id",json!(0)),("disabled_verified",json!(true))] {
            let (tasks, frame, mut leased, _) = v2_started();
            let admission = tasks.admit(owner("page-motor",1),&frame,Instant::now()).unwrap();
            leased[key]=value; leased["stamp_ns"]=json!("102");
            if key=="disabled_verified" { leased["fresh"]=json!(false); }
            tasks.observe(1,&json!({"motor_control":leased}));
            assert!(!admission.permit.unwrap()(), "{key}");
        }
    }
    #[test]
    fn configuration_has_20s_deadline_and_service_ack_cannot_release_or_extend_it() {
        use super::super::motor_v2_task::tests::{caps,acquire};
        let tasks=Arc::new(Tasks::default()); let now=Instant::now();
        tasks.configure_motor(1,&profile("first")); tasks.observe(1,&feedback(1,3,1)); tasks.observe(1,&json!({"motor_control":caps()}));
        let mut request=acquire(); request["op"]=json!("motor_set_control_mode"); request["support_confirmation"]=json!("SUPPORTED");
        let admission=tasks.admit(owner("page-motor",1),&request,now).unwrap(); assert!(admission.permit.unwrap()());
        assert!(tasks.poll(1,now+Duration::from_secs(19)).is_none());
        assert!(tasks.poll(1,now+Duration::from_secs(21)).is_some());
        tasks.reply(admission.ticket,1,&request,Ok(&json!({"op":"motor_set_control_mode_result","accepted":true,"terminal":false})));
        assert!(tasks.snapshot().is_some()); assert!(tasks.motor_terminal().is_none());
        assert_eq!(tasks.snapshot().unwrap().phase,Phase::Stopping);
    }
    #[test]
    fn restored_v2_task_keeps_lock_without_motor_control_readback() {
        let tasks=Arc::new(Tasks::default());
        tasks.restore_motor("motor-recovered-v2".into(),&profile("first"),true).unwrap();
        tasks.configure_motor(1,&profile("first"));tasks.observe(1,&feedback(1,3,1));
        let stop=tasks.admit(owner("page-status",1),&json!({"op":"joint_command","mode":3}),Instant::now()).unwrap();
        assert!((stop.permit.unwrap())());
        tasks.reply(stop.ticket,1,&json!({"op":"joint_command","mode":3}),Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})));
        tasks.observe(1,&feedback(5,3,2));assert!(tasks.snapshot().is_some());assert!(tasks.motor_terminal().is_none());
    }
    #[test]
    fn motor_preflight_rejection_releases_but_unknown_publish_keeps_task_locked() {
        let tasks = Arc::new(Tasks::default());
        tasks.configure_motor(1, &profile("first"));
        let request = json!({"op":"joint_command","mode":1});
        assert!(tasks
            .admit(owner("page-motor", 1), &request, Instant::now())
            .is_err());
        tasks.observe(1, &feedback(1, 3, 1));
        let first = tasks
            .admit(owner("page-motor", 1), &request, Instant::now())
            .unwrap();
        assert!(first.permit.unwrap()());
        assert!(tasks
            .admit(owner("page-motor", 1), &request, Instant::now())
            .is_err());
        tasks.reply(
            first.ticket,
            1,
            &request,
            Ok(&json!({"op":"error","message":"not armed"})),
        );
        assert!(tasks.snapshot().is_none());
        let next = tasks
            .admit(owner("page-motor", 1), &request, Instant::now())
            .unwrap();
        assert!(next.permit.unwrap()());
        tasks.reply(next.ticket, 1, &request, Err("timeout"));
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Stopping);
        tasks.reply(
            first.ticket,
            1,
            &request,
            Ok(&json!({"op":"error","message":"old reply"})),
        );
        assert_eq!(tasks.snapshot().unwrap().id, next.ticket.unwrap());
        assert_eq!(tasks.poll(1, Instant::now()).unwrap().message["mode"], 3);
    }
    #[test]
    fn motor_owns_global_motion_and_disable_ack_does_not_unlock() {
        let tasks = started();
        assert!(tasks.migration("page-motor").is_err());
        assert!(tasks
            .admit(
                owner("page-motion", 1),
                &json!({"op":"position_move","command_id":"p"}),
                Instant::now()
            )
            .is_err());
        assert!(tasks
            .admit(
                owner("page-main", 1),
                &json!({"op":"joint_command","mode":1}),
                Instant::now()
            )
            .is_err());
        let next = tasks
            .admit(
                owner("page-motor", 1),
                &json!({"op":"joint_command","mode":1}),
                Instant::now(),
            )
            .unwrap();
        let disable = json!({"op":"joint_command","mode":3});
        let stop = tasks
            .admit(owner("page-status", 1), &disable, Instant::now())
            .unwrap();
        assert!(stop.permit.unwrap()());
        assert!(!next.permit.unwrap()());
        tasks.reply(
            stop.ticket,
            1,
            &disable,
            Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})),
        );
        assert!(tasks.snapshot().is_some());
        assert!(tasks.migration("page-motor").is_err());
        tasks.observe(1, &feedback(4, 3, 2));
        assert!(tasks.snapshot().is_some());
        tasks.observe(1, &feedback(5, 3, 3));
        assert!(tasks.snapshot().is_none());
        assert!(tasks.migration("page-motor").is_ok());
    }
    #[test]
    fn live_page_cannot_keep_a_dead_command_stream_running_and_stale_stop_cannot_hit_successor() {
        let tasks = started();
        let future = Instant::now() + Duration::from_secs(1);
        tasks.touch(&owner("page-motor", 1), future);
        let stop = tasks.poll(1, future).unwrap();
        assert_eq!(stop.message, json!({"op":"joint_command","mode":3}));
        assert!((stop.permit)());
        tasks.reply(
            Some(stop.ticket),
            1,
            &stop.message,
            Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":5})),
        );
        // Simulated poll time is future, so use a real-time stop admission for feedback receipt.
        let manual = tasks
            .admit(owner("page-motor", 1), &stop.message, Instant::now())
            .unwrap();
        tasks.reply(
            manual.ticket,
            1,
            &stop.message,
            Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":8})),
        );
        tasks.observe(1, &feedback(8, 3, 3));
        assert!(tasks.snapshot().is_none());
        let successor = tasks
            .admit(
                owner("page-motor", 1),
                &json!({"op":"joint_command","mode":1}),
                Instant::now(),
            )
            .unwrap();
        assert!(successor.permit.unwrap()());
        assert!(!(stop.permit)());
    }
    #[test]
    fn reconnect_to_other_robot_never_automatically_disables_it_and_same_robot_can_confirm() {
        let tasks = started();
        tasks.lost(None, "lost");
        tasks.configure_motor(2, &profile("other"));
        assert!(tasks.poll(2, Instant::now()).is_none());
        assert_eq!(tasks.snapshot().unwrap().phase, Phase::Uncertain);
        tasks.observe(2, &feedback(100, 3, 4));
        assert!(tasks.snapshot().is_some());
        tasks.configure_motor(3, &profile("first"));
        tasks.observe(3, &feedback(7, 1, 1));
        let stop = tasks.poll(3, Instant::now()).unwrap();
        assert!((stop.permit)());
        tasks.reply(
            Some(stop.ticket),
            3,
            &stop.message,
            Ok(&json!({"op":"joint_command_ack","mode":3,"sequence":10})),
        );
        tasks.observe(3, &feedback(10, 3, 2));
        assert!(tasks.snapshot().is_none());
    }
}

#[cfg(test)]
mod leased_identity_tests {
    use super::*;

    fn owner(op: &str, epoch: u64) -> Owner {
        Owner { epoch, window: WindowToken {
            label: if op == "gravity_id_send_goal" { "page-gravity" } else { "page-motion" }.into(),
            incarnation: epoch,
        } }
    }
    fn cases() -> Vec<(&'static str, Value)> {
        vec![
            ("position_move", json!({"op":"position_task_status","command_id":"same-id","known":true,"terminal":true,
                "motion_phase":"canceled","motion_state":{"op":"position_motion","command_id":"same-id","motion_phase":"canceled"}})),
            ("visual_pick_start", json!({"op":"visual_pick_state","command_id":"same-id","busy":false,"pick_phase":"canceled"})),
            ("gravity_id_send_goal", json!({"op":"gravity_id_task_status","command_id":"same-id","known":true,"terminal":true,"status":"canceled",
                "result":{"op":"gravity_id_result","command_id":"same-id","terminal":true,"task_phase":"canceled"}})),
        ]
    }

    #[test]
    fn leased_recovery_only_queries_and_accepts_evidence_from_original_robot_configuration() {
        let original = json!({"host":"original","remotePort":8765,"rosDomainId":225,"commandTopic":"/cmd","statusTopic":"/status"});
        for (op, proof) in cases() {
            for field in ["host", "sshPort", "username", "identityFile", "remotePort", "rosDomainId", "rosSetupScript", "commandTopic", "statusTopic", "jointStateTopic"] {
                let tasks = Arc::new(Tasks::default());
                let now = Instant::now();
                tasks.configure_motor(1, &original);
                let admission = tasks.admit(owner(op, 1), &json!({"op":op,"command_id":"same-id"}), now).unwrap();
                let ticket = admission.ticket.unwrap();
                assert!((admission.permit.unwrap())());
                tasks.lost(None, "disconnected");
                let mut other = original.clone();
                other[field] = json!("different");
                tasks.configure_motor(2, &other);
                assert!(tasks.poll(2, now).is_none(), "{op}: {field}");
                assert!(!tasks.recover(ticket, 2, &proof), "same command ID on another robot is not proof");
                assert!(tasks.migration(&owner(op, 1).window.label).is_err());
                let disable = tasks.admit(owner(op, 2), &json!({"op":"joint_command","mode":3}), now).unwrap();
                assert!((disable.permit.unwrap())(), "explicit DISABLE must remain available");
                let mut reconnected = original.clone();
                reconnected["localPort"] = json!(19999);
                tasks.configure_motor(3, &reconnected);
                let query = tasks.poll(3, now).unwrap();
                assert!(query.recovery && !query.heartbeat);
                assert!((query.permit)());
                tasks.configure_motor(4, &other);
                assert!(!(query.permit)(), "queued query must be fenced again at send time");
                assert!(!tasks.recover(ticket, 3, &proof), "late original-session proof cannot release a newer connection");
                tasks.configure_motor(5, &reconnected);
                assert!(tasks.recover(ticket, 5, &proof));
                assert!(tasks.snapshot().is_none());
            }
        }
    }

    #[test]
    fn leased_submission_needs_current_identity_and_writer_rechecks_it() {
        for (op, _) in cases() {
            let tasks = Arc::new(Tasks::default());
            let now = Instant::now();
            let request = json!({"op":op,"command_id":"same-id"});
            assert!(tasks.admit(owner(op, 1), &request, now).is_err());
            tasks.configure_motor(0, &json!({"host":"original"}));
            assert!(tasks.admit(owner(op, 1), &request, now).is_err());
            tasks.configure_motor(1, &json!({"host":"original"}));
            let admission = tasks.admit(owner(op, 1), &request, now).unwrap();
            tasks.configure_motor(2, &json!({"host":"other"}));
            assert!(!(admission.permit.unwrap())());
            tasks.lost(None, "unsent");
            assert!(tasks.snapshot().is_none());
        }
    }
}

#[cfg(test)]
mod gravity_tests {
    use super::*;
    fn owner() -> Owner { Owner { epoch: 1, window: WindowToken { label:"page-gravity".into(),incarnation:1 } } }
    #[test]
    fn gravity_requires_owner_and_correlated_terminal_not_cancel_ack_or_feedback() {
        let tasks=Arc::new(Tasks::default()); let now=Instant::now();
        tasks.configure_motor(1, &json!({"host":"fixture"}));
        let request=json!({"op":"gravity_id_send_goal","command_id":"gravity-1"});
        let mut wrong=owner();wrong.window.label="main".into();
        assert!(tasks.admit(wrong,&request,now).is_err());
        let admitted=tasks.admit(owner(),&request,now).unwrap();
        assert!(tasks.migration("page-gravity").is_err()); assert!(admitted.permit.unwrap()());
        tasks.reply(admitted.ticket,1,&request,Ok(&json!({"op":"gravity_id_send_goal_ack","accepted":true,"command_id":"gravity-1"})));
        let heartbeat=tasks.poll(1,now).unwrap();
        assert_eq!(heartbeat.message["op"],"gravity_id_heartbeat");
        tasks.finish_action(heartbeat.ticket,heartbeat.action);
        tasks.lost(Some(&owner()),"closed");
        assert!(!(heartbeat.permit)());
        let cancel=tasks.poll(1,now).unwrap();assert_eq!(cancel.message["command_id"],"gravity-1");
        assert_eq!(cancel.message["op"],"gravity_id_cancel");
        for event in [
            json!({"op":"gravity_id_cancel_ack","accepted":true,"command_id":"gravity-1"}),
            json!({"op":"gravity_id_status","status":"idle","command_id":"gravity-1"}),
            json!({"op":"gravity_id_feedback","phase":8,"command_id":"gravity-1"}),
            json!({"op":"gravity_id_result","terminal":false,"task_phase":"succeeded","command_id":"gravity-1"}),
            json!({"op":"gravity_id_result","terminal":true,"task_phase":"succeeded","command_id":"old"}),
        ] {tasks.observe(1,&event); assert!(tasks.snapshot().is_some());}
        tasks.observe(1,&json!({"op":"gravity_id_result","terminal":true,"task_phase":"canceled","command_id":"gravity-1"}));
        assert!(tasks.snapshot().is_none());assert!(tasks.migration("page-gravity").is_ok());
    }
    #[test]
    fn gravity_recovery_requires_full_retained_matching_terminal() {
        let tasks=Arc::new(Tasks::default());let now=Instant::now();
        tasks.configure_motor(1, &json!({"host":"fixture"}));
        let a=tasks.admit(owner(),&json!({"op":"gravity_id_send_goal","command_id":"g"}),now).unwrap();
        assert!(a.permit.unwrap()());tasks.lost(None,"disconnected");
        tasks.configure_motor(2, &json!({"host":"fixture"}));
        let probe=tasks.poll(2,now).unwrap();assert_eq!(probe.message["op"],"gravity_id_task_status");
        let proof=json!({"op":"gravity_id_task_status","command_id":"g","known":true,"terminal":true,"status":"failed",
            "result":{"op":"gravity_id_result","command_id":"g","terminal":true,"task_phase":"failed"}});
        for key in ["command_id","known","terminal","result"] {let mut bad=proof.clone();bad[key]=Value::Null;assert!(!tasks.recover(a.ticket.unwrap(),2,&bad));}
        assert!(tasks.recover(a.ticket.unwrap(),2,&proof));
        assert!(!(probe.permit)());assert!(tasks.snapshot().is_none());
    }
}

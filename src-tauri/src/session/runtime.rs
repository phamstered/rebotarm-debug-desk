use super::{
    delivery::{Frame, Limits, Mailbox},
    subscriptions::{Consumer, SubscriptionRegistry, Transition},
    tasks::{Owner, Tasks},
    transport::Transport,
    windows::{WindowRegistry, WindowToken},
    wire::WireFrame,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex as AsyncMutex, Notify};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Attachment {
    pub epoch: u64,
    pub window: WindowToken,
}

impl Attachment {
    fn owner(&self) -> Owner {
        Owner {
            epoch: self.epoch,
            window: self.window.clone(),
        }
    }
}

struct Client {
    mailbox: Mailbox,
    notify: Arc<Notify>,
    pulling: Arc<AtomicBool>,
    error: Option<String>,
}

#[derive(Default)]
struct PageLoad {
    generation: u64,
    retiring: Option<(u64, watch::Receiver<bool>)>,
}

pub(crate) struct RetiringPage {
    attachment: Attachment,
    generation: u64,
    done: watch::Sender<bool>,
}

struct Core {
    epoch: u64,
    windows: WindowRegistry,
    clients: BTreeMap<WindowToken, Client>,
    subscriptions: SubscriptionRegistry,
    transport: Option<Arc<Transport>>,
    probe_ssh: Option<Arc<crate::ReadOnlySsh>>,
    rgbd_owner: Option<WindowToken>,
    error: Option<String>,
    latest_topics: BTreeMap<String, (WireFrame, u64)>,
    preview_status: Option<(WireFrame, u64)>,
    cached_bytes: usize,
    profile: Value,
    profile_revision: u64,
    monitor: super::monitor::History,
}

// Only for local admission failures and an explicitly refused send permit.
// A missing reply cannot prove that the command was not sent.
fn reject_before_dispatch(message: &Value, reason: String) -> Result<WireFrame, String> {
    let Some(op @ ("position_move" | "position_group_start" | "gravity_id_send_goal" | "trajectory_command")) = message["op"].as_str() else {
        return Err(reason);
    };
    if op == "trajectory_command" && message.get("friction_joint").is_none() {
        return Err(reason);
    };
    let Some(id) = message["command_id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128) else {
        return Err(reason);
    };
    let mut reply = json!({
        "op": format!("{op}_ack"), "command_id": id, "accepted": false,
        "message": format!("本次运动未下发，桌面端拦截原因：{reason}。请确认条件满足后手动重试"),
    });
    if op == "trajectory_command" { reply["evidence"] = json!("not_published"); }
    WireFrame::parse(serde_json::to_vec(&reply).map_err(|e| e.to_string())?.into(), false)
}

fn annotate_motor_error(tasks: &Tasks, ticket: Option<u64>, result: Result<WireFrame,String>) -> Result<WireFrame,String> {
    result.map_err(|error| {
        if let Some(task)=tasks.snapshot().filter(|t|Some(t.id)==ticket && t.kind==super::tasks::Kind::Motor && t.phase==super::tasks::Phase::Stopping) {
            format!("{error}；{}",task.message)
        } else {error}
    })
}

fn validate_profile(profile: &Value) -> Result<(), String> {
    if serde_json::to_vec(profile).map_err(|e| e.to_string())?.len() > 16 * 1024 {
        return Err("Profile 超出大小限制".into());
    }
    serde_json::from_value::<crate::ConnectionProfile>(profile.clone())
        .map_err(|_| "Profile 格式无效".to_string())?;
    Ok(())
}

impl Core {
    fn gateway(&self) -> bool {
        self.transport.as_ref().is_some_and(|t| t.hello.metadata["runtime_gateway"] == true)
    }
    fn validate(&self, native_label: &str, attachment: &Attachment) -> Result<(), String> {
        if self.epoch != attachment.epoch {
            return Err("Bridge 连接代次已失效".into());
        }
        self.windows
            .validate(native_label, &attachment.window)
            .map_err(String::from)?;
        let client = self
            .clients
            .get(&attachment.window)
            .ok_or("窗口会话已关闭")?;
        if let Some(error) = &client.error {
            return Err(error.clone());
        }
        if let Some(error) = &self.error {
            return Err(error.clone());
        }
        Ok(())
    }
}

/// Application lifetime, independent of all visible WebViews. It is deliberately
/// not a static JS singleton (each WebView has a different JS heap).
pub struct Runtime {
    pub controller_observer: Arc<crate::controller_manager::observer::Observer>,
    pub tasks: Arc<Tasks>,
    pub leased_recovery: Arc<super::leased_recovery::Recovery>,
    pub motor_recovery: Arc<super::motor_recovery::Recovery>,
    pub finite_recovery: Arc<super::finite_recovery::Recovery>,
    pub local_tasks: Arc<super::local_tasks::LocalTasks>,
    pub bag_operations: Arc<super::bag_operation::Operations>,
    pub collection_operations: Arc<super::collection_operation::Operations>,
    pub observations: Arc<super::observations::Observations>,
    resources: Arc<super::resources::Resources>,
    motor_stream: Arc<super::motor_stream::Stream>,
    pub motion_logs: Arc<super::motion_observations::MotionLogs>,
    core: Arc<Mutex<Core>>,
    connect_gate: AsyncMutex<()>,
    subscriptions_gate: AsyncMutex<()>,
    page_loads: Mutex<BTreeMap<String, PageLoad>>,
    origin: Instant,
    changed: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    task_changed: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
}

impl Default for Runtime {
    fn default() -> Self {
        let observations = Arc::new(super::observations::Observations::default());
        let tasks = Arc::new(Tasks::default());
        tasks.bind_observations(&observations);
        Self {
            controller_observer: Arc::new(Default::default()),
            tasks,
            leased_recovery: Arc::new(super::leased_recovery::Recovery::default()),
            motor_recovery: Arc::new(super::motor_recovery::Recovery::default()),
            finite_recovery: Arc::new(super::finite_recovery::Recovery::default()),
            local_tasks: Arc::new(super::local_tasks::LocalTasks::default()),
            bag_operations: Arc::new(super::bag_operation::Operations::default()),
            collection_operations: Arc::new(super::collection_operation::Operations::default()),
            observations,
            resources: Arc::new(super::resources::Resources::default()),
            motor_stream: Arc::new(super::motor_stream::Stream::default()),
            motion_logs: Arc::new(super::motion_observations::MotionLogs::default()),
            core: Arc::new(Mutex::new(Core {
                epoch: 0,
                windows: WindowRegistry::default(),
                clients: BTreeMap::new(),
                subscriptions: SubscriptionRegistry::new(0, 256),
                transport: None,
                probe_ssh: None,
                rgbd_owner: None,
                error: Some("Bridge 尚未连接".into()),
                latest_topics: BTreeMap::new(),
                preview_status: None,
                cached_bytes: 0,
                profile: Value::Null,
                profile_revision: 0,
                monitor: super::monitor::History::default(),
            })),
            connect_gate: AsyncMutex::new(()),
            subscriptions_gate: AsyncMutex::new(()),
            page_loads: Mutex::new(BTreeMap::new()),
            origin: Instant::now(),
            changed: Arc::new(Mutex::new(None)),
            task_changed: Arc::new(Mutex::new(None)),
        }
    }
}

impl Runtime {
    pub fn set_observation_changed(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        let observations = Arc::downgrade(&self.observations);
        let core = Arc::downgrade(&self.core);
        let previous = Mutex::new([0_u64; 2]);
        let origin = self.origin;
        self.observations.set_changed(Arc::new(move || {
            if let (Some(observations), Some(core)) = (observations.upgrade(), core.upgrade()) {
                let (epoch, versions) = observations.versions();
                let mut core = core.lock().unwrap();
                if core.epoch == epoch && core.error.is_none() {
                    let mut previous = previous.lock().unwrap();
                    for (index, (source, op)) in [
                        (
                            super::observations::Source::Motion,
                            "native_position_info_changed",
                        ),
                        (
                            super::observations::Source::Pick,
                            "native_visual_pick_changed",
                        ),
                    ]
                    .into_iter()
                    .enumerate()
                    {
                        if let Some(sequence) = versions
                            .get(&source)
                            .filter(|sequence| **sequence > previous[index])
                        {
                            previous[index] = *sequence;
                            let frame = WireFrame::parse(
                                serde_json::to_vec(&json!({"op":op})).unwrap().into(),
                                false,
                            )
                            .unwrap();
                            route(&mut core, frame, origin.elapsed().as_millis() as u64);
                        }
                    }
                }
            }
            callback();
        }));
    }
    pub fn set_task_changed(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        *self.task_changed.lock().unwrap() = Some(callback);
    }
    pub fn cancel_trajectory(&self, id: u64, command_id: &str) -> Result<(), String> {
        self.tasks.cancel_trajectory(id, command_id)?;
        // Offline tasks have no live network watchdog to emit a change. Notify
        // all windows immediately, outside both state/callback locks.
        let changed = self.task_changed.lock().unwrap().clone();
        if let Some(changed) = changed { changed(); }
        Ok(())
    }
    pub fn set_changed(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        *self.changed.lock().unwrap() = Some(callback);
    }
    #[cfg(test)]
    pub fn set_profile(&self, profile: Value) {
        self.core.lock().unwrap().profile = profile;
    }

    pub async fn select_offline_profile(&self, label: &str, profile: Value) -> Result<Value, String> {
        if label != "main" { return Err("只有主窗口可以切换离线配置".into()); }
        validate_profile(&profile)?;
        let _gate = self.connect_gate.lock().await;
        {
            let mut core = self.core.lock().unwrap();
            if core.transport.is_some() || core.error.is_none() {
                return Err("请先断开共享连接，再切换离线配置".into());
            }
            if core.profile != profile {
                self.tasks.with_idle_context(|| {
                    core.profile_revision = core.profile_revision.checked_add(1).ok_or("配置版本已耗尽")?;
                    core.profile = profile;
                    Ok(())
                })?;
            }
        }
        // Synchronous listeners may read context; never notify under Core.
        let changed = self.changed.lock().unwrap().clone();
        if let Some(changed) = changed { changed(); }
        Ok(self.context())
    }
    pub fn handeye_attachment(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<Attachment, String> {
        if label != "page-handeye" { return Err("只有手眼页面可自动标定".into()); }
        let core = self.core.lock().unwrap();
        if core.gateway() { return Err("请在 Jetson Runtime 管理自动标定".into()); }
        if core.error.is_some() || core.transport.is_none() || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
            return Err("标定请求与当前连接不一致或已断开".into());
        }
        let window = core.clients.iter().find(|(t,c)| t.label == label && c.error.is_none()).map(|(t,_)|t.clone()).ok_or("手眼页面未附着当前连接")?;
        Ok(Attachment { epoch: core.epoch, window })
    }
    pub fn collection_owner(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<Owner, String> {
        if label != "page-collection" { return Err("只有数据采集页面可操作 Episode".into()); }
        let core = self.core.lock().unwrap();
        if core.error.is_some() || core.transport.is_none() || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
            return Err("采集请求与当前共享连接不一致或已断开".into());
        }
        let window = core.clients.iter().find(|(token, client)| token.label == label && client.error.is_none())
            .map(|(token, _)| token.clone()).ok_or("数据采集页面尚未附着当前连接")?;
        Ok(Owner { epoch: core.epoch, window })
    }
    pub fn send_collection(&self, owner: &Owner, id: u64, profile: &crate::ConnectionProfile) -> Result<(), String> {
        // Operation locks can be held by durable journal writes. Acquire them
        // first; Core must stay available for DISABLE and incoming feedback.
        self.collection_operations.sending_validated(id, owner, || {
            let core = self.core.lock().unwrap();
            if core.error.is_some() || core.transport.is_none() || core.epoch != owner.epoch
                || !core.clients.get(&owner.window).is_some_and(|client| client.error.is_none())
                || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
                return Err("采集提交前页面或连接已失效".into());
            }
            Ok(core)
        })
    }
    pub fn finish_collection(&self, id: u64, profile: &crate::ConnectionProfile, epoch: u64, recording: bool) -> bool {
        self.collection_operations.finish_validated(id, recording, || {
            let core = self.core.lock().unwrap();
            if core.error.is_some() || core.transport.is_none() || core.epoch != epoch
                || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).unwrap_or(Value::Null)) { return None; }
            Some(core)
        })
    }
    pub fn begin_bag(&self,label:&str,profile:&crate::ConnectionProfile,kind:super::bag_operation::Kind,starting:bool)->Result<(u64,Owner),String> {
        if starting && kind == super::bag_operation::Kind::Play && self.core.lock().unwrap().gateway() {
            return Err("Runtime 运行环境禁止回放，避免覆盖本机反馈".into());
        }
        let mut origin = None;
        let id = self.bag_operations.begin_validated(&self.tasks, kind, starting,
            serde_json::to_value(profile).map_err(|e| e.to_string())?, || {
                let core = self.core.lock().unwrap();
                if core.error.is_some() || core.transport.is_none() || !super::controller_task::same_profile(&core.profile,&serde_json::to_value(profile).map_err(|e|e.to_string())?) {return Err("rosbag 请求与当前共享连接不一致或已断开".into());}
                let window=core.clients.iter().find(|(token,client)|token.label==label && client.error.is_none()).map(|(token,_)|token.clone()).ok_or("功能页面尚未附着当前连接")?;
                let owner=Owner{epoch:core.epoch,window};
                origin = Some(owner.clone());
                Ok((owner, core))
            })?;
        Ok((id, origin.unwrap()))
    }
    pub fn send_bag(&self,owner:&Owner,id:u64,profile:&crate::ConnectionProfile,kind:super::bag_operation::Kind)->Result<(),String> {
        self.bag_operations.sending_validated(kind, id, owner, || {
            let core=self.core.lock().unwrap();
            if core.error.is_some() || core.transport.is_none() || core.epoch!=owner.epoch || !core.clients.get(&owner.window).is_some_and(|client|client.error.is_none()) || !super::controller_task::same_profile(&core.profile,&serde_json::to_value(profile).map_err(|e|e.to_string())?) {return Err("rosbag 提交前连接或页面已失效".into());}
            Ok(core)
        })
    }
    #[cfg(test)]
    pub fn prepare_joint4(&self, label: &str, profile: &crate::ConnectionProfile, action: &str,
        confirmation: Option<&str>) -> Result<super::joint4_task::Prepared, String> {
        use super::joint4_task::{Job, Prepared};
        let core = self.core.lock().unwrap();
        if core.error.is_some() || !super::controller_task::same_profile(&core.profile,
            &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
            return Err("Joint4 请求与当前共享连接不一致或已断开".into());
        }
        let transport = core.transport.clone().ok_or("Bridge 尚未连接")?;
        let token = core.clients.iter().find(|(t,c)| t.label == label && c.error.is_none())
            .map(|(t,_)| t.clone()).ok_or("功能页面尚未附着当前连接")?;
        let attachment = Attachment { epoch: core.epoch, window: token };
        core.validate(label, &attachment)?;
        let id = format!("joint4-{}", super::controller_journal::new_id()?);
        let mut message = json!({"op":"joint4_start", "action":action,"command_id":id,"confirmation":confirmation});
        if action == "capture_pose" { message["op"] = "joint4_capture".into(); message["operation_id"] = id.clone().into(); }
        super::joint4_task::validate(label, &message)?;
        if transport.hello.metadata["joint4_task_supported"] != true {
            return Err("请更新 Bridge：Joint4 需要姿态租约、采样去重和释放确认；不会退回 SSH 直接调用".into());
        }
        if matches!(action, "capture_pose" | "release_pose") {
            if let Some(command) = self.tasks.joint4_command(&attachment.owner(), action == "release_pose")? {
                if action == "release_pose" {
                    drop(core);
                    let changed = self.task_changed.lock().unwrap().clone();
                    if let Some(changed) = changed { changed(); }
                    return Ok(Prepared::Release(json!({"success":true,"pending":true,"command_id":command,
                        "message":"已登记释放姿态请求，等待 Bridge 核验；重力前馈不会因此关闭"})));
                }
                message["command_id"] = command.into();
            } else if action == "capture_pose" { return Err("没有本页面已受理的 Joint4 姿态任务".into()); }
        }
        let admission = self.tasks.admit(attachment.owner(), &message, Instant::now())?;
        Ok(Prepared::Job(Job { attachment, transport, message, admission, profile:core.profile.clone() }))
    }

    pub async fn prepare_leased_record(&self, ticket: Option<u64>, profile: Value) -> Result<(), String> {
        if let Some(id) = ticket.filter(|id| self.tasks.leased_needs_prepare(*id)) {
            let recovery=self.leased_recovery.clone(); let tasks=self.tasks.clone();
            tokio::task::spawn_blocking(move || recovery.prepare(&tasks,id,profile)).await
                .map_err(|e|e.to_string())??;
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn finish_joint4(&self, attachment: &Attachment, ticket: Option<u64>, request: &Value, result: Result<&Value, &str>) {
        let core = self.core.lock().unwrap();
        if core.epoch == attachment.epoch {
            self.tasks.reply(ticket, attachment.epoch, request, result);
            if let Ok(value) = result { self.tasks.observe(attachment.epoch, value); }
        }
        drop(core);
        let changed = self.task_changed.lock().unwrap().clone();
        if let Some(changed) = changed { changed(); }
    }

    pub fn begin_controller(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<u64, String> {
        let core = self.core.lock().unwrap();
        if core.gateway() { return Err("Jetson Runtime 已接管，禁止从旧入口切换 Controller".into()); }
        if core.error.is_some() || core.transport.is_none() { return Err("Bridge 尚未连接".into()); }
        if !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
            return Err("Controller 请求配置与当前共享连接不一致".into());
        }
        let token = core.clients.iter().find(|(token, client)| token.label == label && client.error.is_none())
            .map(|(token, _)| token.clone()).ok_or("功能页面尚未附着当前连接")?;
        self.tasks.begin_controller(Owner { epoch: core.epoch, window: token })
    }

    pub fn begin_d435i(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<super::tasks::LocalOperation, String> {
        self.with_mode_owner(label, profile, |owner| self.tasks.camera_operation(&owner.window.label))
    }

    pub(super) fn require_identification_modes(&self, mode: &str) -> Result<(), String> {
        let core = self.core.lock().unwrap();
        let transport = core.transport.as_ref().ok_or("Bridge 尚未连接")?;
        if mode != "friction-id" && transport.hello.metadata["gravity_table_supported"] != true {
            return Err("重力辨识需要桌面净空检查 V2，请更新 Bridge 和控制栈，未切换驱动".into());
        }
        if mode == "gravity-pos-vel-id" && transport.hello.metadata["gravity_profiles_supported"] != true {
            return Err("POS_VEL 重力辨识需要配套 Bridge 和控制栈，未切换驱动".into());
        }
        if transport.hello.metadata["managed_gravity_supported"] != true {
            return Err("当前 Bridge 不支持受管辨识模式，请先更新 Bridge 和控制栈".into());
        }
        Ok(())
    }

    pub fn begin_arm_mode(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<u64, String> {
        self.with_mode_owner(label, profile, |owner| self.tasks.begin_arm_mode(owner))
    }

    pub(super) fn with_mode_owner<T>(&self, label: &str, profile: &crate::ConnectionProfile,
                          reserve: impl FnOnce(Owner) -> Result<T, String>) -> Result<T, String> {
        let core = self.core.lock().unwrap();
        if core.gateway() { return Err("Jetson Runtime 已接管，禁止从旧入口切换模式".into()); }
        if core.error.is_some() || core.transport.is_none() { return Err("Bridge 尚未连接".into()); }
        if !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?) {
            return Err("Controller 请求配置与当前共享连接不一致".into());
        }
        let token = core.clients.iter().find(|(token, client)| token.label == label && client.error.is_none())
            .map(|(token, _)| token.clone()).ok_or("功能页面尚未附着当前连接")?;
        reserve(Owner { epoch: core.epoch, window: token })
    }

    pub async fn disable_finite_terminal(&self, label: &str, profile: &crate::ConnectionProfile) -> Result<bool, String> {
        let attachment = {
            let core = self.core.lock().unwrap();
            if self.tasks.finite_terminal().is_none() { return Ok(false); }
            if !matches!(label, "page-status" | "page-control" | "page-motion") || core.error.is_some() || core.transport.is_none()
                || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e|e.to_string())?) {
                return Err("DISABLE 请求与当前共享连接不一致".into());
            }
            let window = core.clients.iter().find(|(token, client)| token.label == label && client.error.is_none())
                .map(|(token, _)| token.clone()).ok_or("功能页面尚未附着当前连接")?;
            Attachment {epoch:core.epoch, window}
        };
        // The old control operation is already terminal; only its disk cleanup
        // is pending. An explicit safety request must not wait behind that I/O.
        let reply = self.request(label, &attachment, "finite-terminal-disable", json!({"op":"joint_command","mode":3}), Duration::from_secs(3)).await?;
        super::finite_recovery::disable_ack(&reply.metadata)?;
        Ok(true)
    }

    /// This is the last step of the existing arm exit. Treating it as a new
    /// page request would cancel the very job that must verify the receipt.
    pub(super) async fn send_arm_exit_disable(
        &self, epoch: u64, profile: &Value, permit: super::command_queue::SendPermit,
    ) -> Result<Value, String> {
        let transport = {
            let core = self.core.lock().unwrap();
            if core.epoch != epoch || core.gateway() || core.error.is_some()
                || !super::controller_task::same_profile(&core.profile, profile)
            {
                return Err("原控制连接已改变，不能补发 DISABLE".into());
            }
            core.transport.clone().ok_or("Bridge 尚未连接")?
        };
        let ack = transport.request_guarded(
            json!({"op":"joint_command","mode":3}), Duration::from_secs(2), Some(permit),
        ).await?;
        Ok(ack.metadata)
    }

    pub fn send_controller(&self, label: &str, epoch: u64, id: u64, profile: &crate::ConnectionProfile) -> Result<(), String> {
        let core = self.core.lock().unwrap();
        if core.epoch != epoch || core.error.is_some() || core.transport.is_none()
            || !super::controller_task::same_profile(&core.profile, &serde_json::to_value(profile).map_err(|e| e.to_string())?)
            || !core.clients.iter().any(|(token, client)| token.label == label && client.error.is_none()) {
            return Err("Controller 提交前连接或页面已失效".into());
        }
        self.tasks.controller_sent(id)
    }

    pub fn context(&self) -> Value {
        let core = self.core.lock().unwrap();
        json!({ "epoch":core.epoch, "connected":core.transport.is_some() && core.error.is_none(), "profile":core.profile, "profile_revision":core.profile_revision, "error":core.error })
    }
    pub fn probe_ssh(&self, epoch: u64) -> Option<Arc<crate::ReadOnlySsh>> {
        let core = self.core.lock().unwrap();
        if core.epoch != epoch || core.error.is_some() { return None; }
        core.probe_ssh.clone()
    }
    pub fn close(&self) {
        self.close_matching(None);
    }
    fn close_matching(&self, expected_epoch: Option<u64>) {
        let (transport, epoch) = {
            let mut core = self.core.lock().unwrap();
            if expected_epoch.is_some_and(|epoch| core.epoch != epoch) {
                return;
            }
            self.controller_observer.reset();
            self.motor_stream.clear();
            self.tasks
                .lost(None, "连接已断开；重连后需核验 Bridge 任务已停止");
            core.epoch += 1;
            self.motion_logs.reset(core.epoch);
            self.resources.reset(core.epoch);
            core.error = Some("Bridge 会话已关闭".into());
            core.subscriptions = SubscriptionRegistry::new(core.epoch, 256);
            core.rgbd_owner = None;
            core.latest_topics.clear();
            core.preview_status = None;
            core.cached_bytes = 0;
            core.monitor = super::monitor::History::default();
            for client in core.clients.values() {
                client.notify.notify_one();
            }
            core.clients.clear();
            core.windows = WindowRegistry::default();
            if let Some(ssh) = core.probe_ssh.take() { ssh.close(); }
            (core.transport.take(), core.epoch)
        };
        // Observations notify listeners synchronously; those listeners read Core.
        // Stop after releasing Core, with an epoch fence against a newer session.
        self.observations.stop(epoch);
        if let Some(transport) = transport {
            transport.close();
        }
        if let Some(changed) = self.changed.lock().unwrap().clone() {
            changed();
        }
        if let Some(changed) = self.task_changed.lock().unwrap().clone() {
            changed();
        }
    }

    /// Only the main window can initiate a connection. The port must come from
    /// the already established SSH tunnel, validated at the native IPC boundary.
    #[cfg(test)]
    pub async fn connect(&self, port: u16) -> Result<(), String> {
        let _gate = self.connect_gate.lock().await;
        self.connect_locked(port).await
    }

    pub async fn connect_profile(&self, port: u16, profile: Value) -> Result<(), String> {
        validate_profile(&profile)?;
        let _gate = self.connect_gate.lock().await;
        {
            let mut core = self.core.lock().unwrap();
            if core.transport.is_some() {
                if core.profile != profile { return Err("共享连接仍在使用另一配置，请先断开".into()); }
                return Ok(());
            }
            if core.profile != profile {
                core.profile_revision = core.profile_revision.checked_add(1).ok_or("配置版本已耗尽")?;
                core.profile = profile;
            }
        }
        self.connect_locked(port).await
    }

    async fn connect_locked(&self, port: u16) -> Result<(), String> {
        if self.core.lock().unwrap().transport.is_some() {
            return Ok(());
        }
        self.close();
        let epoch = {
            let mut core = self.core.lock().unwrap();
            core.error = None;
            self.tasks.configure_motor(core.epoch, &core.profile);
            core.epoch
        };
        let events_core = self.core.clone();
        let errors_core = self.core.clone();
        let errors_changed = self.changed.clone();
        let controller_observer = self.controller_observer.clone();
        let observations = self.observations.clone();
        let resources = self.resources.clone();
        let event_tasks = self.tasks.clone();
        let error_tasks = self.tasks.clone();
        let error_task_changed = self.task_changed.clone();
        let origin = self.origin;
        let preview_options = super::preview::Options::from_profile(&self.core.lock().unwrap().profile);
        let transport = Transport::connect_with_preview(
            port,
            epoch,
            preview_options,
            Arc::new(move |frame| {
                let mut core = events_core.lock().unwrap();
                if core.epoch != epoch || core.error.is_some() {
                    return;
                }
                route_event(&mut core, &event_tasks, frame, origin.elapsed().as_millis() as u64);
            }),
            Arc::new(move |error| {
                let mut core = errors_core.lock().unwrap();
                if core.epoch != epoch {
                    return;
                }
                controller_observer.reset();
                core.error = Some(error);
                error_tasks.lost(None, "Bridge 连接中断；停止结果尚未确认");
                core.transport = None;
                if let Some(ssh) = core.probe_ssh.take() { ssh.close(); }
                core.monitor = super::monitor::History::default();
                resources.reset(epoch);
                for client in core.clients.values() {
                    client.notify.notify_one();
                }
                drop(core);
                observations.stop(epoch);
                if let Some(changed) = errors_changed.lock().unwrap().clone() {
                    changed();
                }
                if let Some(changed) = error_task_changed.lock().unwrap().clone() {
                    changed();
                }
            }),
        )
        .await;
        let transport = match transport {
            Ok(transport) => transport,
            Err(error) => {
                let mut core = self.core.lock().unwrap();
                if core.epoch == epoch {
                    core.error = Some(error.clone());
                }
                return Err(error);
            }
        };
        {
            let mut core = self.core.lock().unwrap();
            if core.epoch != epoch {
                transport.close();
                return Err("连接已被取消".into());
            }
            if let Some(error) = &core.error {
                transport.close();
                return Err(error.clone());
            }
            let transport = Arc::new(transport);
            core.subscriptions = SubscriptionRegistry::new(epoch, 256)
                .with_topic_unsubscribe(transport.hello.metadata["topic_unsubscribe_supported"] == true);
            core.transport = Some(transport.clone());
            core.probe_ssh = serde_json::from_value(core.profile.clone()).ok()
                .map(crate::ReadOnlySsh::shared).map(Arc::new);
            self.observations.start(
                epoch,
                super::motion_observations::reader(
                    super::observations::reader(transport.clone(), core.probe_ssh.clone()),
                    transport,
                    self.motion_logs.clone(),
                    epoch,
                ),
            );
        }
        // Firmware stop confirmation must survive the last observing WebView.
        // This native consumer is released with the connection, not with a page.
        let subscription_result = async {
            let _gate = self.subscriptions_gate.lock().await;
            let (transport, changes) = {
                let mut core = self.core.lock().unwrap();
                let context = super::motor_task::Context::new(epoch, &core.profile);
                let changes = if let Some(context) = context {
                    core.subscriptions
                        .acquire(
                            &context.topic,
                            "microros_stm32h723_bridge/msg/HardwareStatus",
                            Consumer {
                                window: WindowToken {
                                    label: "native-motor-feedback".into(),
                                    incarnation: epoch,
                                },
                                name: "firmware-stop".into(),
                            },
                        )
                        .map_err(String::from)?
                } else {
                    Vec::new()
                };
                (core.transport.clone().ok_or("Bridge 尚未连接")?, changes)
            };
            self.apply_transitions(&transport, changes).await
        }
        .await;
        if let Err(error) = subscription_result {
            self.close_matching(Some(epoch));
            return Err(format!("Motor 硬件反馈订阅失败：{error}"));
        }
        self.watch_tasks(epoch);
        if let Some(changed) = self.changed.lock().unwrap().clone() {
            changed();
        }
        Ok(())
    }

    fn watch_tasks(&self, epoch: u64) {
        let stream = self.motor_stream.clone();
        let core = Arc::downgrade(&self.core);
        let tasks = self.tasks.clone();
        let changed = self.task_changed.clone();
        let origin = self.origin;
        // UI notification callbacks may block on WebKit. Coalesce them on a
        // separate worker; they must never stall the 20 ms control watchdog.
        let (notifications, mut notices) = tokio::sync::watch::channel(());
        let notification_core = core.clone();
        tokio::spawn(async move {
            while notices.changed().await.is_ok() {
                let Some(core) = notification_core.upgrade() else { break; };
                if core.lock().unwrap().epoch != epoch { break; }
                let callback = changed.lock().unwrap().clone();
                if let Some(callback) = callback {
                    let _ = tokio::task::spawn_blocking(move || callback()).await;
                }
            }
        });
        tokio::spawn(async move {
            let mut previous = None;
            loop {
                let Some(core) = core.upgrade() else {
                    break;
                };
                let transport = {
                    let core = core.lock().unwrap();
                    if core.epoch != epoch {
                        break;
                    }
                    if let Some(task) = tasks.snapshot().filter(|task| task.epoch == epoch) {
                        if !core.clients.iter().any(|(token, client)| {
                            token.label == task.window && client.error.is_none()
                        }) {
                            tasks.lost(None, "任务所属窗口已关闭或数据队列失效，已请求取消");
                        }
                    }
                    core.transport.clone()
                };
                let snapshot = tasks.snapshot();
                if snapshot != previous {
                    previous = snapshot;
                    notifications.send_replace(());
                }
                let Some(transport) = transport else {
                    break;
                };
                let stream_action = {
                    let guard = core.lock().unwrap();
                    if guard.epoch != epoch { break; }
                    let action = stream.poll(tasks.snapshot().as_ref(), Instant::now());
                    if let super::motor_stream::Poll::Expired(owner, age) = &action {
                        tasks.lost(Some(owner), &format!("Motor 页面续期超时：{age} ms ≥ 250 ms，已停止原生续发并请求 DISABLE"));
                    }
                    action
                };
                match stream_action {
                    super::motor_stream::Poll::Idle => {},
                    super::motor_stream::Poll::Expired(..) => {},
                    super::motor_stream::Poll::Send(frame) => {
                        let tasks=tasks.clone();let stream=stream.clone();let transport=transport.clone();
                        let core=Arc::downgrade(&core);
                        tokio::spawn(async move {
                            let admission = {
                                let Some(core) = core.upgrade() else { return; };
                                let guard = core.lock().unwrap();
                                if guard.epoch != epoch || !stream.current(&frame, Instant::now()) { stream.complete(&frame); return; }
                                tasks.admit(frame.owner.clone(), &frame.payload, Instant::now())
                            };
                            let result=match admission {
                                Ok(admission) => {
                                    let guard_stream=stream.clone();let guard_frame=frame.clone();
                                    let permit: super::command_queue::SendPermit=Arc::new(move || {
                                        guard_stream.current(&guard_frame,Instant::now())
                                            && admission.permit.as_ref().is_none_or(|p|p())
                                    });
                                    transport.request_guarded(frame.payload.clone(), Duration::from_secs(1), Some(permit)).await
                                },
                                Err(error)=>Err(error),
                            };
                            // A retarget/STOP may supersede this queued frame or ACK.
                            let Some(core)=core.upgrade() else{return};let mut core=core.lock().unwrap();
                            if core.epoch != epoch || !stream.complete(&frame) {return;}
                            let result=annotate_motor_error(&tasks,Some(frame.ticket),result);
                            tasks.reply(Some(frame.ticket),epoch,&frame.payload,result.as_ref().map(|f|&f.metadata).map_err(String::as_str));
                            let failure=match &result {Err(e)=>Some(e.as_str()),Ok(f) if f.op()=="error"=>Some(f.metadata["message"].as_str().unwrap_or("Bridge 拒绝续发")),_=>None};
                            if let Some(error)=failure {
                                stream.clear();
                                let event=WireFrame::parse(serde_json::to_vec(&json!({"op":"error","message":format!("Motor 原生续发失败：{error}"),
                                    "motor_control":result.as_ref().ok().and_then(|f|f.metadata.get("motor_control"))})).unwrap().into(),false).unwrap();
                                route(&mut core,event,origin.elapsed().as_millis() as u64);
                            }
                        });
                    },
                }
                if let Some(action) = tasks.poll(epoch, Instant::now()) {
                    let core = Arc::downgrade(&core);
                    let tasks = tasks.clone();
                    tokio::spawn(async move {
                        let result = transport
                            .request_guarded(
                                action.message.clone(),
                                Duration::from_secs(3),
                                Some(action.permit),
                            )
                            .await;
                        let Some(core) = core.upgrade() else {
                            tasks.finish_action(action.ticket, action.action);
                            return;
                        };
                        let mut core = core.lock().unwrap();
                        if core.epoch != epoch {
                            tasks.finish_action(action.ticket, action.action);
                            return;
                        }
                        if action.message["op"] == "joint_command" && action.message["mode"] == 3 {
                            tasks.disable_reply(
                                action.ticket,
                                action.action,
                                epoch,
                                result
                                    .as_ref()
                                    .map(|frame| &frame.metadata)
                                    .map_err(String::as_str),
                            );
                        }
                        if action.heartbeat {
                            tasks.heartbeat_reply(
                                action.ticket,
                                epoch,
                                result
                                    .as_ref()
                                    .map(|frame| &frame.metadata)
                                    .map_err(String::as_str),
                            );
                        } else if action.recovery {
                            let recovered = result.as_ref().is_ok_and(|frame| {
                                tasks.recover(action.ticket, epoch, &frame.metadata)
                            });
                            if recovered {
                                if let Ok(frame) = &result {
                                    let state = if frame.op() == "position_task_status" {
                                        &frame.metadata["motion_state"]
                                    } else if matches!(frame.op(), "gravity_id_task_status" | "trajectory_task_status" | "joint4_task_status") {
                                        &frame.metadata["result"]
                                    } else {
                                        &frame.metadata
                                    };
                                    if state.is_object() {
                                        if let Ok(event) = WireFrame::parse(
                                            serde_json::to_vec(state).unwrap().into(),
                                            false,
                                        ) {
                                            route(
                                                &mut core,
                                                event,
                                                origin.elapsed().as_millis() as u64,
                                            );
                                        }
                                    }
                                }
                            }
                        } else {
                            match &result {
                                Ok(frame) if frame.op() != "error" => {
                                    tasks.observe(epoch, &frame.metadata)
                                }
                                Ok(frame) => tasks.stop_error(
                                    action.ticket,
                                    frame.metadata["message"].as_str().unwrap_or("取消被拒绝"),
                                ),
                                Err(error) => tasks.stop_error(action.ticket, error),
                            }
                        }
                        tasks.finish_action(action.ticket, action.action);
                    });
                }
                tokio::time::sleep(super::motor_stream::PERIOD).await;
            }
        });
    }

    /// Called only by a native navigation/renderer event, never by an IPC
    /// request claiming that a different window has closed. Fence old requests
    /// immediately; keep registration until serialized subscription cleanup ends.
    pub(crate) fn page_loading(&self, native_label: &str) -> Result<Option<RetiringPage>, String> {
        if native_label != "main" && super::windows::Page::from_label(native_label).is_none() {
            return Err("未授权的功能窗口".into());
        }
        let retirement = {
            let mut loads = self.page_loads.lock().unwrap();
            let load = loads.entry(native_label.into()).or_default();
            load.generation = load.generation.checked_add(1).ok_or("页面加载代次耗尽")?;
            if load.retiring.is_some() {
                return Ok(None);
            }
            let mut core = self.core.lock().unwrap();
            let epoch = core.epoch;
            core.clients.iter_mut().find(|(token, _)| token.label == native_label).map(|(token, client)| {
                let attachment = Attachment { epoch, window: token.clone() };
                client.error = Some("页面已重新加载，旧窗口身份失效".into());
                client.notify.notify_one();
                self.tasks.lost(Some(&attachment.owner()), "页面已重新加载或异常退出，等待原任务停止确认");
                let (done, receiver) = watch::channel(false);
                load.retiring = Some((load.generation, receiver));
                RetiringPage { attachment, generation: load.generation, done }
            })
        };
        // Offline subprocesses have no Bridge attachment, but still belong to
        // the vanished document. Their native reservation lasts until work exits.
        self.local_tasks.owner_lost(native_label);
        Ok(retirement)
    }

    pub(crate) async fn retire_page(&self, retirement: RetiringPage) {
        let label = &retirement.attachment.window.label;
        if let Err(error) = self.detach(label, &retirement.attachment).await {
            eprintln!("清理重新加载页面 {label} 的订阅失败：{error}");
        }
        {
            let mut loads = self.page_loads.lock().unwrap();
            if let Some(load) = loads.get_mut(label) {
                if load.retiring.as_ref().is_some_and(|(id, _)| *id == retirement.generation) {
                    load.retiring = None;
                }
            }
        }
        let _ = retirement.done.send(true);
    }

    pub async fn attach_page(&self, native_label: &str) -> Result<(Attachment, Value), String> {
        let (generation, pending, epoch) = {
            let loads = self.page_loads.lock().unwrap();
            let load = loads.get(native_label);
            (load.map_or(0, |l| l.generation), load.and_then(|l| l.retiring.as_ref().map(|(_, r)| r.clone())), self.core.lock().unwrap().epoch)
        };
        if let Some(mut pending) = pending {
            pending.wait_for(|done| *done).await.map_err(|_| "页面恢复清理中断，请重新打开页面")?;
        }
        // Keep the navigation fence locked through registration, so a second
        // navigation cannot let an earlier pending attach claim its incarnation.
        let loads = self.page_loads.lock().unwrap();
        if loads.get(native_label).map_or(0, |l| l.generation) != generation {
            return Err("页面已再次加载，本次窗口注册失效".into());
        }
        let mut core = self.core.lock().unwrap();
        if core.epoch != epoch { return Err("Bridge 连接代次已失效".into()); }
        Self::attach_core(&mut core, native_label)
    }

    #[cfg(test)]
    pub fn attach(&self, native_label: &str) -> Result<(Attachment, Value), String> {
        Self::attach_core(&mut self.core.lock().unwrap(), native_label)
    }

    fn attach_core(core: &mut Core, native_label: &str) -> Result<(Attachment, Value), String> {
        if let Some(error) = &core.error {
            return Err(error.clone());
        }
        let hello = core
            .transport
            .as_ref()
            .ok_or("Bridge 尚未连接")?
            .hello
            .metadata
            .clone();
        let token = core.windows.register(native_label).map_err(String::from)?;
        let epoch = core.epoch;
        core.clients.insert(
            token.clone(),
            Client {
                mailbox: Mailbox::new(epoch, Limits::default()),
                notify: Arc::new(Notify::new()),
                pulling: Arc::new(AtomicBool::new(false)),
                error: None,
            },
        );
        // Fast local handshakes can complete before the main WebView attaches.
        if native_label == "main" {
            if let Some((status, at)) = core.preview_status.clone() {
                enqueue(core.clients.get_mut(&token).unwrap(), epoch, status, at, false);
            }
        }
        Ok((
            Attachment {
                epoch,
                window: token,
            },
            hello,
        ))
    }

    pub async fn detach(&self, native_label: &str, attachment: &Attachment) -> Result<(), String> {
        let _gate = self.subscriptions_gate.lock().await;
        let (transitions, transport, rgbd) = {
            let mut core = self.core.lock().unwrap();
            // Cleanup remains possible even after a stream error.
            if core.epoch != attachment.epoch {
                return Ok(());
            }
            core.windows
                .validate(native_label, &attachment.window)
                .map_err(String::from)?;
            self.tasks
                .lost(Some(&attachment.owner()), "任务所属窗口已关闭，已请求取消");
            if let Some(client) = core.clients.remove(&attachment.window) {
                client.notify.notify_one();
            }
            core.windows.remove(&attachment.window);
            let transitions = core.subscriptions.release_window(&attachment.window);
            let rgbd = core.rgbd_owner.as_ref() == Some(&attachment.window);
            if rgbd {
                core.rgbd_owner = None;
            }
            (transitions, core.transport.clone(), rgbd)
        };
        if let Some(transport) = transport {
            self.apply_transitions(&transport, transitions).await?;
            if rgbd {
                transport
                    .request(json!({"op":"unsubscribe_rgbd"}), Duration::from_secs(5))
                    .await?;
            }
        }
        Ok(())
    }

    async fn apply_transitions(
        &self,
        transport: &Transport,
        mut changes: Vec<Transition>,
    ) -> Result<(), String> {
        let mut errors = Vec::new();
        while let Some(change) = changes.pop() {
            let reply = transport
                .request(
                    json!({"op":if change.subscribe {"subscribe"} else {"unsubscribe"},
                "topic": change.topic, "type":change.message_type}),
                    Duration::from_secs(5),
                )
                .await;
            let reply = match reply {
                Ok(reply) => reply,
                Err(error) => {
                    // A timed-out unsubscribe may already have executed. Do not
                    // grant future consumers a guessed upstream subscription.
                    self.close_matching(Some(change.epoch));
                    return Err(format!("订阅状态未确认，会话已失效：{error}"));
                }
            };
            let result: Result<(), String> = (|| {
                let expected = if change.subscribe {
                    "subscribed"
                } else {
                    "unsubscribed"
                };
                if reply.op() != expected {
                    return Err(reply.metadata["message"]
                        .as_str()
                        .unwrap_or("订阅响应无效")
                        .into());
                }
                Ok(())
            })();
            let mut core = self.core.lock().unwrap();
            changes.extend(
                core.subscriptions
                    .acknowledge(&change, result.is_ok())
                    .map_err(String::from)?,
            );
            if !change.subscribe && result.is_ok() {
                // A later subscription may represent a different model or message type.
                if let Some((old, _)) = core.latest_topics.remove(&change.topic) {
                    core.cached_bytes -= old.bytes.len();
                }
            }
            if let Err(error) = result {
                errors.push(format!(
                    "{}: {}",
                    change.topic,
                    error.chars().take(512).collect::<String>()
                ));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("；"))
        }
    }

    pub async fn monitor_configure(
        &self,
        native_label: &str,
        attachment: &Attachment,
        config: super::monitor::Config,
    ) -> Result<(), String> {
        if native_label != "page-monitor" {
            return Err("只有 Monitor 页面可以配置历史采集".into());
        }
        config.validate()?;
        let _gate = self.subscriptions_gate.lock().await;
        let (transport, changes) = {
            let mut core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            let transport = core.transport.clone().ok_or("Bridge 尚未连接")?;
            let consumer = Consumer {
                window: WindowToken {
                    label: "native-monitor-history".into(),
                    incarnation: core.epoch,
                },
                name: "history".into(),
            };
            // Validate the whole replacement before changing capture or ownership.
            let mut registry = core.subscriptions.clone();
            let mut changes = Vec::new();
            for topic in core
                .monitor
                .config()
                .topics
                .keys()
                .filter(|topic| !config.topics.contains_key(*topic))
            {
                changes.extend(registry.release(topic, &consumer));
            }
            for (topic, kind) in &config.topics {
                changes.extend(
                    registry
                        .acquire(topic, kind, consumer.clone())
                        .map_err(String::from)?,
                );
            }
            core.subscriptions = registry;
            core.monitor.configure(config);
            (transport, changes)
        };
        self.apply_transitions(&transport, changes).await?;
        self.core.lock().unwrap().validate(native_label, attachment)
    }

    pub fn monitor_history(
        &self,
        native_label: &str,
        attachment: &Attachment,
        after: u64,
    ) -> Result<super::monitor::Page, String> {
        if native_label != "page-monitor" {
            return Err("此页面不能读取 Monitor 历史".into());
        }
        let core = self.core.lock().unwrap();
        core.validate(native_label, attachment)?;
        core.monitor
            .page(core.epoch, after, self.origin.elapsed().as_millis() as u64)
    }

    pub async fn request(
        &self,
        native_label: &str,
        attachment: &Attachment,
        consumer: &str,
        message: Value,
        timeout: Duration,
    ) -> Result<WireFrame, String> {
        let transport = {
            let core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            self.tasks.touch(&attachment.owner(), Instant::now());
            core.transport.clone().ok_or("Bridge 尚未连接")?
        };
        let op = message["op"].as_str().ok_or("请求缺少 op")?;
        if transport.hello.metadata["runtime_gateway"] == true && super::tasks::actuation(op, &message) {
            return reject_before_dispatch(&message, "Jetson Runtime 已接管，禁止从旧入口提交运动".into());
        }
        if op == "runtime_task" {
            if transport.hello.metadata["runtime_gateway"] != true {
                return Err("未连接 Robot Runtime Gateway".into());
            }
            if message["operation"] != "observe" && native_label != "page-control" {
                return Err("仅控制模式页面可操作 Runtime 监督任务".into());
            }
            if matches!(message["operation"].as_str(), Some("submit" | "resume")) {
                if message["operation"] == "submit" && !matches!(message["kind"].as_str(), Some("inspect" | "group")) {
                    return Err("此页面仅支持观测和已安装的动作组".into());
                }
                let ready = self.tasks.with_idle_context(|| Ok(())).and_then(|_| {
                    if message["operation"] == "submit" && message["kind"] == "inspect" {
                        Ok(())
                    } else {
                        self.tasks.check_activity(super::activity::Check::Motion)
                    }
                });
                if let Err(reason) = ready {
                    if message["operation"] == "submit" {
                        return WireFrame::parse(serde_json::to_vec(&json!({
                            "op":"runtime_rejected","command_id":message["command_id"],"message":reason
                        })).unwrap().into(), false);
                    }
                    return Err(reason);
                }
            }
        }
        if matches!(op, "position_motion_heartbeat" | "gravity_id_heartbeat" | "trajectory_heartbeat" | "joint4_heartbeat") {
            return Err("任务续租由原生会话管理，页面不能直接调用".into());
        }
        if matches!(op, "joint4_start" | "joint4_capture" | "joint4_cancel") {
            return Err("Joint4 Calibration 功能已移除；旧任务仅由原生会话核验和停止".into());
        }
        if op == "trajectory_cancel" {
            return Err("直接轨迹取消须通过原生任务入口登记，页面不能向当前连接直接发送".into());
        }
        if matches!(op, "visual_pick_start" | "visual_pick_cancel") && transport.hello.metadata["visual_pick_cancel_id_supported"] != true {
            return Err("请更新 Bridge：视觉抓取需要按原任务编号取消，避免迟到请求影响新任务".into());
        }
        if super::identification::triple(&message)
            && (transport.hello.metadata["friction_triple_supported"] != true
                || transport.hello.metadata["trajectory_action_supported"] != true)
        {
            return reject_before_dispatch(&message, "三档摩擦往返需要新版 Bridge、JTC 动作回执和控制栈".into());
        }
        if super::identification::directional(&message) && transport.hello.metadata["friction_direction_supported"] != true {
            return reject_before_dispatch(&message, "单侧摩擦往返需要新版 Bridge 和控制栈".into());
        }
        if super::identification::new_profile(&message) && transport.hello.metadata["gravity_profiles_supported"] != true {
            return reject_before_dispatch(&message, "该重力任务需要配套 Bridge 和控制栈".into());
        }
        if super::identification::managed(&message) && transport.hello.metadata["managed_gravity_supported"] != true {
            return reject_before_dispatch(&message, "受管重力辨识需要新版 Bridge 和控制栈".into());
        }
        if super::identification::needs_upgraded_stack(&message) && transport.hello.metadata["wide_identification_supported"] != true {
            return reject_before_dispatch(&message, "大行程或超过 10 N·m 的重力任务需要新版 Bridge 和控制栈".into());
        }
        if op == "trajectory_command" && message.get("friction_joint").is_some()
            && (transport.hello.metadata["friction_sweep_supported"] != true || transport.hello.metadata["trajectory_task_supported"] != true)
        {
            return reject_before_dispatch(&message, "请更新 ROS 2 控制栈和 Bridge，自动摩擦辨识不可用".into());
        }
        if op == "trajectory_command" && transport.hello.metadata["trajectory_task_supported"] != true {
            return Err("请更新 Bridge，直接轨迹需要任务编号、租约和可核验的执行结果".into());
        }
        if op == "gravity_id_send_goal" &&
            (transport.hello.metadata["gravity_table_supported"] != true || message["gravity_table_version"] != 2)
        {
            return reject_before_dispatch(&message, "重力辨识需要桌面净空检查 V2，请更新桌面、Bridge 和控制栈".into());
        }
        if op=="gravity_id_send_goal" && transport.hello.metadata["gravity_task_supported"]!=true {
            return reject_before_dispatch(&message, "请更新 Bridge：重力辨识需要编号、租约与停止确认".into());
        }
        if matches!(
            op,
            "position_move" | "position_group_start" | "visual_pick_start"
        ) && transport.hello.metadata["motion_observation_supported"] != true
        {
            return reject_before_dispatch(&message, "请更新 Bridge：多窗口执行需要只读运动观察与任务终态查询".into());
        }
        if matches!(op, "position_motion_info" | "visual_pick_status") {
            let source = if op == "position_motion_info" {
                super::observations::Source::Motion
            } else {
                super::observations::Source::Pick
            };
            let snapshot = self.observations.read(attachment.epoch, source).await?;
            self.core
                .lock()
                .unwrap()
                .validate(native_label, attachment)?;
            let entry = snapshot.entries.get(&source).ok_or("等待共享运动观察")?;
            if let Some(error) = &entry.error {
                return Err(error.clone());
            }
            if entry.age_ms >= entry.ttl_ms {
                return Err("共享运动观察已过期".into());
            }
            let mut value = entry.value.clone().ok_or("共享运动观察无数据")?;
            if source == super::observations::Source::Motion {
                self.motion_logs
                    .page(attachment.epoch, &message, &mut value)?;
            }
            let mut frame = WireFrame::parse(
                serde_json::to_vec(&value)
                    .map_err(|e| e.to_string())?
                    .into(),
                false,
            )?;
            frame.source_age_ms = entry.age_ms;
            return Ok(frame);
        }
        if op == "resource" {
            let key = super::resources::Key::new(
                message["uri"].as_str().ok_or("资源缺少 URI")?,
                message["encoding"].as_str().unwrap_or("base64"),
            )?;
            let reply = self
                .resources
                .get(attachment.epoch, key, async move {
                    transport.request(message, timeout).await
                })
                .await?;
            self.core
                .lock()
                .unwrap()
                .validate(native_label, attachment)?;
            return Ok(reply);
        }
        if op == "topics" && self.observations.snapshot().connected {
            let snapshot = if message["refresh"] == true {
                self.observations
                    .refresh(attachment.epoch, super::observations::Source::Topics, false)
                    .await?
            } else {
                self.observations
                    .read(attachment.epoch, super::observations::Source::Topics)
                    .await?
            };
            self.core
                .lock()
                .unwrap()
                .validate(native_label, attachment)?;
            let entry = snapshot
                .entries
                .get(&super::observations::Source::Topics)
                .ok_or("Topics 查询未返回")?;
            if let Some(error) = &entry.error {
                return Err(error.clone());
            }
            return WireFrame::parse(
                serde_json::to_vec(&entry.value)
                    .map_err(|e| e.to_string())?
                    .into(),
                false,
            );
        }
        if matches!(op, "subscribe" | "unsubscribe") {
            let _gate = self.subscriptions_gate.lock().await;
            let topic = message["topic"].as_str().ok_or("订阅缺少 topic")?;
            let changes = {
                let mut core = self.core.lock().unwrap();
                core.validate(native_label, attachment)?;
                let consumer = Consumer {
                    window: attachment.window.clone(),
                    name: consumer.into(),
                };
                if op == "subscribe" {
                    core.subscriptions
                        .acquire(
                            topic,
                            message["type"].as_str().ok_or("订阅缺少 type")?,
                            consumer,
                        )
                        .map_err(String::from)?
                } else {
                    core.subscriptions.release(topic, &consumer)
                }
            };
            self.apply_transitions(&transport, changes).await?;
            {
                let mut core = self.core.lock().unwrap();
                core.validate(native_label, attachment)?;
                if op == "subscribe" {
                    let now = self.origin.elapsed().as_millis() as u64;
                    if let Some((frame, at)) = core.latest_topics.get(topic).cloned() {
                        let static_topic =
                            core.subscriptions.message_type(topic) == Some("std_msgs/msg/String");
                        if static_topic || now.saturating_sub(at) <= 500 {
                            let epoch = core.epoch;
                            let client = core.clients.get_mut(&attachment.window).unwrap();
                            enqueue(client, epoch, frame, at, static_topic);
                        }
                    }
                }
            }
            return WireFrame::parse(serde_json::to_vec(&json!({"op":if op == "subscribe" {"subscribed"} else {"unsubscribed"}, "topic":topic})).unwrap().into(), false);
        }
        if matches!(op, "subscribe_rgbd" | "unsubscribe_rgbd") {
            let _gate = self.subscriptions_gate.lock().await;
            {
                let core = self.core.lock().unwrap();
                core.validate(native_label, attachment)?;
                if core
                    .rgbd_owner
                    .as_ref()
                    .is_some_and(|owner| owner != &attachment.window)
                {
                    return Err("RGBD 已由另一功能窗口使用".into());
                }
            }
            let result = transport.request(message.clone(), timeout).await?;
            let mut core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            if result.op() == "subscribed_rgbd" {
                core.rgbd_owner = Some(attachment.window.clone());
            } else if result.op() == "unsubscribed_rgbd" {
                core.rgbd_owner = None;
            }
            return Ok(result);
        }
        let (admission, profile, stream_generation, page_command_at) = {
            let core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            self.tasks.touch(&attachment.owner(), Instant::now());
            let admission = match self.tasks.admit(attachment.owner(), &message, Instant::now()) {
                Ok(admission) => admission,
                Err(reason) => return reject_before_dispatch(&message, reason),
            };
            if super::motor_command::disable(&message) { self.motor_stream.clear(); }
            if super::motor_stream::command(&message) {
              if let Some(ticket)=admission.ticket {
                match self.motor_stream.renew(&attachment.owner(),ticket,&message,Instant::now()) {
                    Ok(true)=>return WireFrame::parse(serde_json::to_vec(&json!({"op":"motor_stream_renewed"})).unwrap().into(),false),
                    Err(error)=>{self.tasks.lost(Some(&attachment.owner()),&error);return Err(error);},
                    Ok(false)=>{},
                }
              }
            }
            (admission, core.profile.clone(), self.motor_stream.generation(), Instant::now())
        };
        let is_stream = super::motor_stream::command(&message);
        if super::motor_command::mutation(&message) {
            if let Some(id) = admission.ticket.filter(|id| self.tasks.motor_needs_prepare(*id)) {
                let recovery = self.motor_recovery.clone(); let tasks = self.tasks.clone(); let profile = profile.clone();
                let prepared = tokio::task::spawn_blocking(move || recovery.prepare(&tasks, id, profile)).await
                    .map_err(|e| e.to_string()).and_then(|result| result);
                if let Err(error) = prepared {
                    self.tasks.reply(Some(id), attachment.epoch, &message, Err(&error));
                    return Err(error);
                }
            }
        }
        if let Err(error) = self.prepare_leased_record(admission.ticket, profile).await {
            self.tasks.reply(admission.ticket, attachment.epoch, &message, Err(&error));
            return reject_before_dispatch(&message, error);
        }
        let existing_stream = {
            let core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            let existing = is_stream && admission.ticket.is_some_and(|id|self.motor_stream.has(&attachment.owner(),id));
            if existing {
                self.motor_stream.replace(attachment.owner(),admission.ticket.unwrap(),message.clone(),page_command_at);
            }
            existing
        };
        // Negotiate on this connection only, after admission of the unmodified page request.
        let mut outgoing = message.clone();
        if op == "trajectory_command" && transport.hello.metadata["trajectory_action_supported"] == true {
            outgoing["result_protocol"] = json!("jtc_action_v1");
        }
        let result = transport
            .request_guarded(outgoing, timeout, admission.permit)
            .await;
        let result = annotate_motor_error(&self.tasks, admission.ticket, result);
        {
            let core = self.core.lock().unwrap();
            if core.epoch == attachment.epoch {
                self.tasks.reply(
                    admission.ticket,
                    attachment.epoch,
                    &message,
                    result
                        .as_ref()
                        .map(|frame| &frame.metadata)
                        .map_err(String::as_str),
                );
                if let Ok(reply) = &result {
                    self.tasks.observe(attachment.epoch, &reply.metadata);
                    // First frame is installed only after its real ACK and current task admission.
                    if is_stream && !existing_stream && self.motor_stream.generation()==stream_generation
                        && self.tasks.snapshot().is_some_and(|t|Some(t.id)==admission.ticket && t.phase==super::tasks::Phase::Running) {
                        self.motor_stream.replace(attachment.owner(),admission.ticket.unwrap(),message.clone(),page_command_at);
                    }
                }
            }
        }
        let reply = match result {
            Err(error) if error == super::transport::EXPIRED_UNSENT => {
                return reject_before_dispatch(&message, error);
            }
            other => other?,
        };
        self.core
            .lock()
            .unwrap()
            .validate(native_label, attachment)?;
        Ok(reply)
    }

    /// One outstanding pull per WebView. No push into an unbounded Tauri Channel.
    /// The response contains one frame; the caller drains again after decoding.
    pub async fn next(
        &self,
        native_label: &str,
        attachment: &Attachment,
    ) -> Result<Vec<u8>, String> {
        let (notify, pulling) = {
            let core = self.core.lock().unwrap();
            core.validate(native_label, attachment)?;
            self.tasks.touch(&attachment.owner(), Instant::now());
            let client = &core.clients[&attachment.window];
            (client.notify.clone(), client.pulling.clone())
        };
        if pulling.swap(true, Ordering::AcqRel) {
            return Err("窗口已有在途数据拉取".into());
        }
        struct PullGuard(Arc<AtomicBool>);
        impl Drop for PullGuard {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        let _guard = PullGuard(pulling);
        let started = Instant::now();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        loop {
            let notified = notify.notified();
            {
                let mut core = self.core.lock().unwrap();
                core.validate(native_label, attachment)?;
                let now = self.origin.elapsed().as_millis() as u64;
                if let Some(frame) = core
                    .clients
                    .get_mut(&attachment.window)
                    .unwrap()
                    .mailbox
                    .pop(now, 500)
                {
                    return Ok(pack(
                        frame.binary,
                        now.saturating_sub(frame.received_ms),
                        started.elapsed().as_millis() as u64,
                        &frame.bytes,
                    ));
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Ok(Vec::new());
            }
        }
    }
}

pub fn pack(binary: bool, age_ms: u64, elapsed_ms: u64, bytes: &[u8]) -> Vec<u8> {
    let mut result = Vec::with_capacity(17 + bytes.len());
    result.push(u8::from(binary));
    result.extend(age_ms.to_le_bytes());
    result.extend(elapsed_ms.to_le_bytes());
    result.extend(bytes);
    result
}

fn route_event(core: &mut Core, tasks: &Tasks, frame: WireFrame, at: u64) {
    // RCI1 is a display envelope. It cannot supply status or change the
    // subscription type, even if its topic or metadata claims otherwise.
    if frame.binary && frame.op() == "topic_message" {
        let topic = frame.metadata["topic"].as_str().unwrap_or("");
        if core.subscriptions.message_type(topic) != Some("sensor_msgs/msg/Image") {
            return;
        }
    }
    if !frame.binary && !matches!(frame.op(), "rgbd_frame" | "visual_target_frame" | "preview_link") {
        tasks.observe(core.epoch, &frame.metadata);
    }
    route(core, frame, at);
}

fn route(core: &mut Core, frame: WireFrame, at: u64) {
    core.monitor.accept(&frame, at);
    let topic = frame.metadata["topic"].as_str();
    let static_topic = frame.op() == "topic_message"
        && core.subscriptions.message_type(topic.unwrap_or("")) == Some("std_msgs/msg/String");
    // Transient-local URDF can arrive before subscribe ACK. Retain it, and retain
    // bounded latest non-image feedback for windows joining an existing stream.
    if frame.op() == "topic_message" && !frame.binary && frame.bytes.len() <= 16 * 1024 * 1024 {
        let key = topic.unwrap_or("").to_string();
        if let Some((old, _)) = core.latest_topics.remove(&key) {
            core.cached_bytes -= old.bytes.len();
        }
        while core.cached_bytes + frame.bytes.len() > 16 * 1024 * 1024
            || core.latest_topics.len() >= 256
        {
            let oldest = core
                .latest_topics
                .iter()
                .min_by_key(|(_, (_, at))| *at)
                .map(|(key, _)| key.clone());
            let Some(oldest) = oldest else {
                break;
            };
            if let Some((old, _)) = core.latest_topics.remove(&oldest) {
                core.cached_bytes -= old.bytes.len();
            }
        }
        core.cached_bytes += frame.bytes.len();
        core.latest_topics.insert(key, (frame.clone(), at));
    }
    let recipients = if frame.op() == "topic_message" {
        core.subscriptions.recipients(topic.unwrap_or(""))
    } else if frame.op() == "preview_link" {
        if frame.bytes.len() <= 2048 {
            core.preview_status = Some((frame.clone(), at));
        }
        core.clients.keys().filter(|window| window.label == "main").cloned().collect()
    } else if matches!(frame.op(), "rgbd_frame" | "visual_target_frame") {
        core.rgbd_owner.iter().cloned().collect()
    } else {
        core.clients.keys().cloned().collect()
    };
    for token in recipients {
        if let Some(client) = core.clients.get_mut(&token) {
            enqueue(client, core.epoch, frame.clone(), at, static_topic);
        }
    }
}

fn enqueue(client: &mut Client, epoch: u64, frame: WireFrame, at: u64, static_topic: bool) {
    let latest = match frame.op() {
        "topic_message" if !static_topic => Some(format!(
            "topic:{}",
            frame.metadata["topic"].as_str().unwrap_or("")
        )),
        "rgbd_frame"
        | "motor_control_status"
        | "visual_target_frame"
        | "preview_link"
        | "native_position_info_changed"
        | "native_visual_pick_changed" => Some(frame.op().to_string()),
        _ => None,
    };
    if client.error.is_some() {
        return;
    }
    let data = Frame {
        epoch,
        // QUIC preview includes transport, parity recovery and decompression
        // in its freshness budget. All other events keep the receive instant.
        received_ms: if frame.op() == "rgbd_frame" {
            at.saturating_sub(frame.source_age_ms)
        } else {
            at
        },
        binary: frame.binary,
        bytes: frame.bytes.clone(),
    };
    let result = if let Some(key) = &latest {
        client.mailbox.latest(key.clone(), data)
    } else {
        client.mailbox.reliable(data)
    };
    if let Err(error) = result {
        client.error = Some(format!("窗口数据队列失效：{error:?}"));
    }
    client.notify.notify_one();
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    // These loopback tests simulate ROS/SSH activity too: a fake Bridge alone
    // cannot prove that remote bag playback is idle.
    async fn seed_idle_activity(hub: &Runtime) {
        use super::super::{activity::tests::idle_value, observations::Source};
        let (epoch, transport, ssh) = {
            let core = hub.core.lock().unwrap();
            (core.epoch, core.transport.clone().unwrap(), core.probe_ssh.clone())
        };
        let reader = super::super::motion_observations::reader(
            super::super::observations::reader(transport.clone(), ssh), transport,
            hub.motion_logs.clone(), epoch);
        hub.observations.start(epoch, Arc::new(move |source, force| {
            if matches!(source, Source::BagRecord | Source::BagPlay | Source::Collection) {
                Box::pin(async move { Ok(idle_value(source)) })
            } else { reader(source, force) }
        }));
        for source in [Source::BagRecord, Source::BagPlay, Source::Collection] {
            hub.observations.read(epoch, source).await.unwrap();
        }
    }

    fn offline_profile(host: &str) -> Value {
        json!({"host":host,"sshPort":1,"username":"fixture","identityFile":"", "localPort":18765,
            "remotePort":8765,"rosDomainId":220,"rosSetupScript":"test/install/setup.bash",
            "commandTopic":"/cmd","statusTopic":"/status","jointStateTopic":"/joints",
            "rgbdRgbTopic":"/fixture/rgb", "rgbdMaxFps":30})
    }

    #[test]
    fn identification_local_rejections_are_correlated_before_transport_only() {
        let gravity = json!({"op":"gravity_id_send_goal", "command_id":"g"});
        let sweep = json!({"op":"trajectory_command", "command_id":"f", "friction_joint":"joint1"});
        let reply = reject_before_dispatch(&sweep,"busy".into()).unwrap();
        assert_eq!(reply.metadata["evidence"],"not_published");
        assert_not_submitted(reply,"trajectory_command","f");
        assert_not_submitted(reject_before_dispatch(&gravity,"busy".into()).unwrap(),"gravity_id_send_goal","g");
    }

    fn assert_not_submitted(reply: WireFrame, op: &str, command: &str) {
        assert_eq!(reply.op(), format!("{op}_ack"));
        assert_eq!(reply.metadata["command_id"], command);
        assert_eq!(reply.metadata["accepted"], false);
        assert!(reply.metadata["message"].as_str().unwrap().contains("未下发"));
    }

    #[tokio::test]
    async fn automatic_gravity_requires_two_sided_clearance_support() {
        for (hello, version) in [(false, 2), (true, 1), (true, 0)] {
            let (port, _events, seen, server) = fake_bridge_mode(true, true, true,
                json!({"gravity_table_supported":hello,"managed_gravity_supported":true})).await;
            let hub = Runtime::default();
            hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
            seed_idle_activity(&hub).await;
            let (page, _) = hub.attach("page-gravity").unwrap();
            let mut msg = json!({"op":"gravity_id_send_goal","command_id":"old","confirmation":"ARMED"});
            if version > 0 { msg["gravity_table_version"] = json!(version); }
            let reply = hub.request("page-gravity", &page, "test", msg, Duration::from_secs(2)).await.unwrap();
            assert_not_submitted(reply, "gravity_id_send_goal", "old");
            assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "gravity_id_send_goal"));
            assert_eq!(hub.require_identification_modes("gravity-id").is_ok(), hello);
            assert!(hub.require_identification_modes("friction-id").is_ok());
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn identification_never_sends_an_upgraded_request_to_a_legacy_bridge() {
        let (port, _events, seen, server) = fake_bridge_with_trajectory(true).await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (page, _) = hub.attach("page-gravity").unwrap();
        for msg in [
            json!({"op":"trajectory_command","command_id":"side","confirmation":"ARMED",
                "friction_direction":"negative","friction_start_urad":-10000,"friction_joint":"joint2"}),
            json!({"op":"trajectory_command","command_id":"sweep","confirmation":"ARMED",
                "range_confirmation":"URDF_90","range_preview":"-1000000:1000000","friction_joint":"joint1"}),
            json!({"op":"gravity_id_send_goal","command_id":"wide","confirmation":"ARMED","mode":0,
                "joint_mask":30,"write_yaml":false,"hot_reload":false,"max_velocity_rad_s":0.15,
                "range_confirmation":"URDF_90","range_preview":"-1:1,-2:0,-3:5,-4:6,-5:7,-6:9"}),
            json!({"op":"gravity_id_send_goal","command_id":"managed","mode":0,"confirmation":"ARMED",
                "gravity_route":"managed_mit_v1","managed_start_urad":"-11023,2,3,4,5,6","joint_mask":30,"lock_gripper":true,
                "capture_window_s":0.2,"settle_time_s":0.3,"command_timeout_ms":100,
                "max_velocity_rad_s":0.15,"max_effort_nm":10,"hot_reload":false,"write_yaml":false}),
            json!({"op":"gravity_id_send_goal","command_id":"effort","confirmation":"ARMED","max_effort_nm":28}),
        ] {
            let reply = hub.request("page-gravity", &page, "test", msg.clone(), Duration::from_secs(2)).await.unwrap();
            assert!(reply.metadata["message"].as_str().unwrap().contains("新版 Bridge"));
            assert_not_submitted(reply, msg["op"].as_str().unwrap(), msg["command_id"].as_str().unwrap());
            if msg["command_id"] == "managed" {
                for (route, identity) in [("managed_mit_measured_v1", "42:2:43:0"),
                                          ("managed_pos_vel_v1", "42:2:43:4")] {
                    let mut upgrade = msg.clone();
                    upgrade["command_id"] = json!(route);
                    upgrade["gravity_route"] = json!(route);
                    upgrade["gravity_drive_identity"] = json!(identity);
                    let rejected = hub.request("page-gravity", &page, "test", upgrade, Duration::from_secs(2)).await.unwrap();
                    assert!(rejected.metadata["message"].as_str().unwrap().contains("配套 Bridge"));
                    assert_not_submitted(rejected, "gravity_id_send_goal", route);
                }
            }
        }
        assert!(hub.tasks.snapshot().is_none());
        assert!(!seen.lock().unwrap().iter().any(|m|
            matches!(m["op"].as_str(), Some("trajectory_command" | "gravity_id_send_goal"))));
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn position_rejected_while_previous_terminal_is_on_disk_never_reaches_bridge() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        let path = std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("leased.json");
        hub.leased_recovery.restore(&hub.tasks, Ok(path.clone()));
        hub.connect_profile(port, offline_profile("fixture.invalid")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (page, _) = hub.attach("page-motion").unwrap();
        let timeout = Duration::from_secs(2);
        let submit = |op: &str, id: &str| hub.request("page-motion", &page, "test",
            json!({"op":op,"command_id":id}), timeout);
        let terminal = |id: &str| json!({"op":"position_motion","command_id":id,"motion_phase":"succeeded"});
        assert_eq!(submit("position_move", "first").await.unwrap().metadata["accepted"], true);
        events.send(terminal("first")).unwrap();
        tokio::time::timeout(timeout, async {
            while hub.tasks.leased_terminal().is_none() { tokio::task::yield_now().await; }
        }).await.unwrap();
        let original = hub.tasks.snapshot().unwrap();
        assert_eq!(original.command_id, "first");
        let record = std::fs::read(&path).unwrap();
        for (op, id) in [("position_move", "second"), ("position_group_start", "group")] {
            let reply = submit(op, id).await.unwrap();
            assert!(reply.metadata["message"].as_str().unwrap().contains("first"));
            assert_not_submitted(reply, op, id);
            assert_eq!(hub.tasks.snapshot().as_ref(), Some(&original));
            assert_eq!(std::fs::read(&path).unwrap(), record);
        }
        assert!(hub.leased_recovery.cleanup(&hub.tasks).unwrap());
        assert!(hub.tasks.snapshot().is_none());
        assert_eq!(submit("position_move", "manual-retry").await.unwrap().metadata["accepted"], true);
        let sent: Vec<_> = seen.lock().unwrap().iter()
            .filter(|m| matches!(m["op"].as_str(), Some("position_move" | "position_group_start" | "position_cancel")))
            .map(|m| m["command_id"].clone()).collect();
        assert_eq!(sent, vec![json!("first"), json!("manual-retry")]);
        hub.tasks.observe(page.epoch, &terminal("manual-retry"));
        assert!(hub.leased_recovery.cleanup(&hub.tasks).unwrap());
        hub.close();
        server.abort();
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn external_playback_blocks_loopback_publication_and_migration_without_a_local_bag_task() {
        use super::super::{activity::tests::{active, idle_value}, observations::Source};
        use std::sync::atomic::{AtomicBool, Ordering};
        let (port, _events, seen, server) = fake_bridge().await;
        let hub=Runtime::default(); hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        let (motion,_)=hub.attach("page-motion").unwrap();
        let request=json!({"op":"position_move","command_id":"external-conflict"});
        let timeout=Duration::from_secs(1);
        // A new connection needs actual idle evidence before motion.
        assert_not_submitted(hub.request("page-motion",&motion,"test",request.clone(),timeout).await.unwrap(),
            "position_move", "external-conflict");
        let playing=Arc::new(AtomicBool::new(true)); let remote=playing.clone();
        hub.observations.start(motion.epoch,Arc::new(move |source,_| {
            let value=if source==Source::BagPlay && remote.load(Ordering::Acquire) {active(source)} else {idle_value(source)};
            Box::pin(async move {Ok(value)})
        }));
        hub.observations.read(motion.epoch,Source::BagPlay).await.unwrap();
        assert!(hub.bag_operations.snapshot().is_empty(),"this activity was not launched here");
        assert_not_submitted(hub.request("page-motion",&motion,"test",request.clone(),timeout).await.unwrap(),
            "position_move", "external-conflict");
        assert!(hub.tasks.migration("page-monitor").is_err());
        assert!(seen.lock().unwrap().iter().all(|m|m["op"]!="position_move"));
        hub.request("page-motion",&motion,"test",json!({"op":"joint_command","mode":3}),timeout).await.unwrap();
        assert!(seen.lock().unwrap().iter().any(|m|m["op"]=="joint_command" && m["mode"]==3));
        playing.store(false,Ordering::Release);
        hub.observations.refresh(motion.epoch,Source::BagPlay,true).await.unwrap();
        assert!(hub.tasks.migration("page-monitor").is_ok());
        hub.request("page-motion",&motion,"test",request,timeout).await.unwrap();
        assert_eq!(seen.lock().unwrap().iter().filter(|m|m["op"]=="position_move").count(),1);
        hub.close(); server.abort();
    }

    #[tokio::test]
    async fn external_activity_is_reobserved_per_connection_without_adoption_or_stale_release() {
        use super::super::{activity::tests::{active, idle_value}, observations::Source};
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::Notify;
        let sources = [Source::BagRecord, Source::BagPlay, Source::Collection];
        let pages = ["page-motion", "page-monitor", "page-collection"];
        let (port_a, _events_a, seen_a, server_a) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        hub.connect_profile(port_a, offline_profile("robot-a.invalid")).await.unwrap();
        let (old_page, _) = hub.attach("page-motion").unwrap();
        let delay = Arc::new(AtomicBool::new(false));
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let (pending, started, finish) = (delay.clone(), entered.clone(), release.clone());
        hub.observations.start(old_page.epoch, Arc::new(move |source, _| {
            let wait = source == Source::BagPlay && pending.load(Ordering::Acquire);
            let (started, finish) = (started.clone(), finish.clone());
            Box::pin(async move {
                if wait {
                    started.notify_one();
                    finish.notified().await;
                    return Ok(idle_value(source));
                }
                Ok(active(source))
            })
        }));
        for source in sources { hub.observations.read(old_page.epoch, source).await.unwrap(); }
        for page in pages { assert!(hub.tasks.migration(page).is_err()); }
        assert!(hub.bag_operations.snapshot().is_empty());
        assert!(hub.collection_operations.snapshot().is_none());
        delay.store(true, Ordering::Release);
        let old_hub = hub.clone();
        let old_epoch = old_page.epoch;
        let old_reply = tokio::spawn(async move { old_hub.observations.refresh(old_epoch, Source::BagPlay, true).await });
        tokio::time::timeout(Duration::from_secs(1), entered.notified()).await.unwrap();
        hub.close();
        assert!(hub.observations.activity_snapshot().entries.is_empty());
        assert!(hub.tasks.local_operation("page-handeye").is_ok());
        server_a.await.unwrap();

        let (port_b, _events_b, seen_b, server_b) = fake_bridge().await;
        hub.connect_profile(port_b, offline_profile("robot-b.invalid")).await.unwrap();
        let (new_page, _) = hub.attach("page-motion").unwrap();
        assert_ne!(new_page.epoch, old_epoch);
        for page in pages { assert!(hub.tasks.migration(page).is_err(), "new source needs its own evidence"); }
        let running = Arc::new(AtomicBool::new(true));
        let state = running.clone();
        hub.observations.start(new_page.epoch, Arc::new(move |source, _| {
            let value = if state.load(Ordering::Acquire) { active(source) } else { idle_value(source) };
            Box::pin(async move { Ok(value) })
        }));
        for source in sources { hub.observations.read(new_page.epoch, source).await.unwrap(); }
        release.notify_one();
        assert!(old_reply.await.unwrap().is_err());
        hub.observations.stop(old_epoch);
        for page in pages { assert!(hub.tasks.migration(page).is_err(), "old idle/failure cannot release B"); }
        let disable = json!({"op":"joint_command","mode":3});
        assert!(hub.request("page-motion", &old_page, "stale", disable.clone(), Duration::from_secs(1)).await.is_err());
        hub.request("page-motion", &new_page, "stop", disable, Duration::from_secs(1)).await.unwrap();
        running.store(false, Ordering::Release);
        for source in sources { hub.observations.refresh(new_page.epoch, source, true).await.unwrap(); }
        for page in pages { assert!(hub.tasks.migration(page).is_ok()); }
        assert!(hub.bag_operations.snapshot().is_empty());
        assert!(hub.collection_operations.snapshot().is_none());
        assert!(hub.tasks.snapshot().is_none());
        hub.close();
        server_b.await.unwrap();
        for seen in [seen_a, seen_b] {
            assert!(!seen.lock().unwrap().iter().any(|m| matches!(m["op"].as_str(),
                Some("position_move" | "visual_pick_start" | "visual_pick_cancel" | "trajectory_command" | "gravity_id_start"))));
        }
    }

    #[tokio::test]
    async fn offline_profile_is_shared_versioned_and_never_connects_or_notifies_under_core_lock() {
        let hub = Arc::new(Runtime::default());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let weak = Arc::downgrade(&hub); let out = seen.clone();
        hub.set_changed(Arc::new(move || { out.lock().unwrap().push(weak.upgrade().unwrap().context()); }));
        let a = offline_profile("fixture-a.invalid");
        let first = hub.select_offline_profile("main", a.clone()).await.unwrap();
        assert_eq!(first["profile"], a);
        assert_eq!(first["profile_revision"], 1);
        assert_eq!(first["connected"], false);
        assert_eq!(first["epoch"], 0);
        assert_eq!(hub.select_offline_profile("main", a).await.unwrap()["profile_revision"], 1);
        let b = offline_profile("fixture-b.invalid");
        assert_eq!(hub.select_offline_profile("main", b.clone()).await.unwrap()["profile_revision"], 2);
        assert_eq!(seen.lock().unwrap().last().unwrap()["profile"], b);
        assert!(hub.core.lock().unwrap().transport.is_none());
        assert!(hub.tasks.snapshot().is_none());
        for label in ["page-motion", "page-handeye", "unknown"] {
            assert!(hub.select_offline_profile(label, b.clone()).await.is_err());
        }
        assert!(hub.select_offline_profile("main", json!({"host":"invalid"})).await.is_err());
        let mut oversized = b.clone(); oversized["extra"] = json!("x".repeat(16*1024));
        assert!(hub.select_offline_profile("main", oversized).await.is_err());
        assert_eq!(hub.context()["profile"], b);
        assert_eq!(hub.context()["profile_revision"], 2);
    }

    #[tokio::test]
    async fn offline_profile_change_rejects_local_operations_migration_and_uncertain_control_tasks() {
        let hub = Runtime::default();
        let a = offline_profile("fixture-a.invalid"); let b = offline_profile("fixture-b.invalid");
        hub.select_offline_profile("main", a.clone()).await.unwrap();
        let local = hub.tasks.local_operation("page-handeye").unwrap();
        assert!(hub.select_offline_profile("main", b.clone()).await.is_err());
        drop(local);
        let movement = hub.tasks.migration("page-motion").unwrap();
        assert!(hub.select_offline_profile("main", b.clone()).await.is_err());
        drop(movement);
        let owner = Owner {epoch:0, window:WindowToken {label:"page-motion".into(), incarnation:1}};
        let id = hub.tasks.begin_controller(owner).unwrap();
        hub.tasks.stop_error(id, "fixture unknown outcome");
        assert!(hub.select_offline_profile("main", b).await.is_err());
        assert_eq!(hub.context()["profile"], a);
        assert_eq!(hub.context()["profile_revision"], 1);
        assert!(hub.tasks.snapshot().is_some());
    }

    #[tokio::test]
    async fn connected_profile_cannot_be_overwritten_by_an_offline_request_or_second_attach() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        let a = offline_profile("127.0.0.1"); let b = offline_profile("fixture-b.invalid");
        hub.connect_profile(port, a.clone()).await.unwrap(); seed_idle_activity(&hub).await;
        hub.attach("page-motion").unwrap(); hub.attach("page-handeye").unwrap();
        assert!(hub.select_offline_profile("main", b.clone()).await.is_err());
        assert!(hub.connect_profile(port, b.clone()).await.is_err());
        assert_eq!(hub.context()["profile"], a);
        assert_eq!(hub.context()["profile_revision"], 1);
        assert_eq!(hub.context()["connected"], true);
        hub.close();
        assert_eq!(hub.select_offline_profile("main", b.clone()).await.unwrap()["profile"], b);
        assert_eq!(hub.context()["connected"], false);
        server.abort();
    }

    #[tokio::test]
    async fn lan_preview_image_envelope_is_never_motor_evidence() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        let (main, _) = hub.attach("main").unwrap();
        for (topic, ty) in [
            ("/status", "microros_stm32h723_bridge/msg/HardwareStatus"),
            ("/rgb", "sensor_msgs/msg/Image"),
        ] {
            hub.request("main", &main, "preview", json!({"op":"subscribe","topic":topic,"type":ty}),
                Duration::from_secs(1)).await.unwrap();
        }
        {
            let mut core = hub.core.lock().unwrap();
            for topic in ["/status", "/rgb"] {
                let meta = serde_json::to_vec(&json!({"op":"topic_message","topic":topic,
                    "data":{"data_length":0},"motor_control":{"supported":true}})).unwrap();
                let mut bytes = b"RCI1".to_vec();
                bytes.extend_from_slice(&(meta.len() as u32).to_be_bytes());
                bytes.extend_from_slice(&meta);
                let frame = WireFrame::parse(bytes.into(), true).unwrap();
                route_event(&mut core, &hub.tasks, frame, 10);
            }
            assert!(!hub.tasks.manager_v2_seen());
            let mailbox = &mut core.clients.get_mut(&main.window).unwrap().mailbox;
            let data = mailbox.pop(11, 500).unwrap();
            assert_eq!(WireFrame::parse(data.bytes, true).unwrap().metadata["topic"], "/rgb");
            assert!(mailbox.pop(11, 500).is_none());
        }
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn quic_link_result_reaches_late_main_attachment_and_expires_on_close() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap();
        let frame = WireFrame::parse(
            json!({"op":"preview_link","ready":true,"transport":"quic"})
                .to_string().into_bytes().into(), false,
        ).unwrap();
        route(&mut hub.core.lock().unwrap(), frame, 0);
        let (main, _) = hub.attach("main").unwrap();
        let bytes = hub.next("main", &main).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes[17..]).unwrap();
        assert_eq!(body["transport"], "quic");
        hub.close();
        assert!(hub.core.lock().unwrap().preview_status.is_none());
        server.abort();
    }

    async fn fake_bridge() -> (
        u16,
        mpsc::UnboundedSender<Value>,
        Arc<Mutex<Vec<Value>>>,
        tokio::task::JoinHandle<()>,
    ) {
        fake_bridge_with_trajectory(false).await
    }

    async fn fake_bridge_with_trajectory(trajectory: bool) -> (
        u16,
        mpsc::UnboundedSender<Value>,
        Arc<Mutex<Vec<Value>>>,
        tokio::task::JoinHandle<()>,
    ) {
        fake_bridge_capabilities(trajectory, false).await
    }

    async fn fake_bridge_capabilities(trajectory: bool, joint4: bool) -> (
        u16, mpsc::UnboundedSender<Value>, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>,
    ) {
        fake_bridge_flags(trajectory,joint4,true).await
    }

    async fn fake_bridge_flags(trajectory: bool, joint4: bool, pick_cancel: bool) -> (
        u16, mpsc::UnboundedSender<Value>, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>,
    ) {
        fake_bridge_mode(trajectory, joint4, pick_cancel, json!({})).await
    }

    #[tokio::test]
    async fn runtime_gateway_admits_only_supervised_control_and_preserves_disable() {
        let (port, _events, seen, server) = fake_bridge_mode(false, false, false, json!({"runtime_gateway":true})).await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap();
        seed_idle_activity(&hub).await;
        let (control, hello) = hub.attach("page-control").unwrap();
        assert_eq!(hello["runtime_gateway"], true);
        let (motion, _) = hub.attach("page-motion").unwrap();
        let limit = Duration::from_secs(2);
        let submit = json!({"op":"runtime_task","operation":"submit","kind":"inspect","command_id":"probe"});
        assert!(hub.request("page-motion",&motion,"x",submit.clone(),limit).await.is_err());
        for op in ["position_move", "motor_control_lease", "trajectory_command", "visual_pick_start"] {
            assert!(hub.request("page-motion",&motion,"x",json!({"op":op}),limit).await.is_err());
        }
        let busy = hub.tasks.local_operation("page-other").unwrap();
        let denied = hub.request("page-control",&control,"x",submit.clone(),limit).await.unwrap();
        assert_eq!(denied.op(), "runtime_rejected");
        assert_eq!(denied.metadata["command_id"], "probe");
        drop(busy);
        let reply = hub.request("page-control",&control,"x",submit,limit).await.unwrap();
        assert_eq!(reply.op(), "runtime_state");
        hub.request("page-control",&control,"x",json!({"op":"joint_command","mode":3}),limit).await.unwrap();
        assert_eq!(seen.lock().unwrap().iter().filter(|m|m["op"]=="runtime_task").count(),1);
        hub.close();
        server.abort();
    }

    async fn fake_bridge_mode(trajectory: bool, joint4: bool, pick_cancel: bool, extra_hello: Value) -> (
        u16, mpsc::UnboundedSender<Value>, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let received = Arc::new(Mutex::new(Vec::new()));
        let seen = received.clone();
        let task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(tcp).await.unwrap();
            loop {
                let reply = tokio::select! {
                    message = socket.next() => {
                        let Some(Ok(Message::Text(text))) = message else { break; };
                        let message: Value = serde_json::from_str(&text).unwrap();
                        seen.lock().unwrap().push(message.clone());
                        if message["op"] == "subscribe" && message["type"] == "std_msgs/msg/String" {
                            // Model a transient-local URDF callback preceding ACK.
                            socket.send(Message::Text(json!({"op":"topic_message", "topic":message["topic"], "data":"<robot name='fixture'/>"}).to_string().into())).await.unwrap();
                        }
                        match message["op"].as_str().unwrap() {
                            "hello" => {
                                let mut hello = json!({"op":"hello", "runtime_gateway":false, "topic_unsubscribe_supported":true, "motion_observation_supported":true, "gravity_task_supported":true, "gravity_table_supported":true, "trajectory_task_supported":trajectory, "joint4_task_supported":joint4, "visual_pick_cancel_id_supported":pick_cancel});
                                hello.as_object_mut().unwrap().extend(extra_hello.as_object().unwrap().clone());
                                hello
                            },
                            "runtime_task" => json!({"op":"runtime_state","request_id":message["request_id"]}),
                            "topics" => json!({"op":"topics", "topics":[], "request_id":message["request_id"]}),
                            "resource" => {
                                let metadata = serde_json::to_vec(&json!({"op":"resource", "uri":message["uri"], "request_id":message["request_id"], "data_length":3})).unwrap();
                                let mut binary = b"RCR1".to_vec(); binary.extend((metadata.len() as u32).to_be_bytes()); binary.extend(metadata); binary.extend([7, 8, 9]);
                                socket.send(Message::Binary(binary.into())).await.unwrap();
                                continue;
                            },
                            "subscribe" if message["topic"] == "/z_rejected" => json!({"op":"error", "message":"fixture subscription rejected", "request_id":message["request_id"]}),
                            "subscribe" => json!({"op":"subscribed", "topic":message["topic"], "request_id":message["request_id"]}),
                            "unsubscribe" => json!({"op":"unsubscribed", "topic":message["topic"], "request_id":message["request_id"]}),
                            "position_move" | "position_group_start" | "gravity_id_send_goal" => json!({"op":format!("{}_ack", message["op"].as_str().unwrap()), "accepted":true, "command_id":message["command_id"], "request_id":message["request_id"]}),
                            "joint4_start" => json!({"op":"joint4_start_ack","accepted":true,"success":true,"message":"holding","action":message["action"],"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "joint4_capture" => json!({"op":"joint4_capture_ack","success":true,"message":"sample 1","operation_id":message["operation_id"],"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "joint4_heartbeat" => json!({"op":"joint4_heartbeat_ack","renewed":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "joint4_cancel" => json!({"op":"joint4_cancel_ack","accepted":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "joint4_task_status" => json!({"op":"joint4_task_status","known":false,"terminal":false,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "trajectory_command" => json!({"op":"trajectory_command_ack", "accepted":true, "command_id":message["command_id"], "request_id":message["request_id"]}),
                            "trajectory_heartbeat" => json!({"op":"trajectory_heartbeat_ack","renewed":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "trajectory_cancel" => json!({"op":"trajectory_cancel_ack","accepted":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "trajectory_task_status" => json!({"op":"trajectory_task_status","command_id":message["command_id"],"known":false,"terminal":false,"busy":false,"task_phase":"unknown","request_id":message["request_id"]}),
                            "motor_control_lease" => {
                                let mut caps=super::super::motor_v2_task::tests::caps(); caps["stamp_ns"]=json!("101"); caps["lease_id"]=json!(9);
                                json!({"op":"motor_control_lease_ack","motor_control":caps,"request_id":message["request_id"]})
                            },
                            "motor_command_v2" => json!({"op":"motor_command_v2_ack","mode":message["mode"],"boot_id":message["boot_id"],"control_epoch":message["control_epoch"],"lease_id":message["lease_id"],"sequence":124,"request_id":message["request_id"]}),
                            "joint_command" => json!({"op":"joint_command_ack", "mode":message["mode"], "sequence":123, "request_id":message["request_id"]}),
                            "gravity_id_heartbeat" => json!({"op":"gravity_id_heartbeat_ack","renewed":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "gravity_id_cancel" => json!({"op":"gravity_id_cancel_ack","accepted":true,"command_id":message["command_id"],"request_id":message["request_id"]}),
                            "position_cancel" => json!({"op":"position_cancel_ack", "request_id":message["request_id"]}),
                            "position_motion_info" => json!({"op":"position_motion_info", "busy":false, "request_id":message["request_id"]}),
                            "position_motion_observe" => json!({"op":"position_motion_info", "busy":false, "motion_log_session":"fixture", "motion_log_cursor":0, "motion_logs":[], "request_id":message["request_id"]}),
                            "visual_pick_observe" => json!({"op":"visual_pick_state", "command_id":"", "pick_phase":"idle", "busy":false, "request_id":message["request_id"]}),
                            "position_motion_heartbeat" => json!({"op":"position_motion_heartbeat_ack", "command_id":message["command_id"], "renewed":true, "request_id":message["request_id"]}),
                            "position_task_status" if message["command_id"] == "retained-motion" => json!({"op":"position_task_status", "command_id":message["command_id"], "known":true, "terminal":true, "motion_phase":"canceled", "request_id":message["request_id"],
                                "motion_state":{"op":"position_motion","command_id":message["command_id"],"motion_phase":"canceled","group_id":"retained-group","group_index":1,"group_count":2,"group_phase":"holding","group_elapsed_s":3.5}}),
                            "position_task_status" => json!({"op":"position_task_status", "command_id":message["command_id"], "known":false, "terminal":false, "motion_phase":"unknown", "request_id":message["request_id"]}),
                            _ => json!({"op":"error", "request_id":message["request_id"], "message":"isolated bridge: unsupported"}),
                        }
                    },
                    event = rx.recv() => { let Some(event) = event else { break; }; event },
                };
                if socket
                    .send(Message::Text(reply.to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        (port, tx, received, task)
    }

    #[tokio::test]
    async fn reloaded_page_gets_a_new_incarnation_without_restarting_shared_transport() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (old, _) = hub.attach_page("page-dashboard").await.unwrap();
        let (other, _) = hub.attach_page("page-handeye").await.unwrap();
        let subscribe = json!({"op":"subscribe","topic":"/rgb","type":"sensor_msgs/msg/Image"});
        for (label, attachment) in [("page-dashboard", &old), ("page-handeye", &other)] {
            hub.request(label, attachment, "preview", subscribe.clone(), Duration::from_secs(1)).await.unwrap();
        }
        let retirement = hub.page_loading("page-dashboard").unwrap().unwrap();
        assert!(hub.next("page-dashboard", &old).await.is_err());
        let mut attaching = Box::pin(hub.attach_page("page-dashboard"));
        assert!(tokio::time::timeout(Duration::from_millis(20), attaching.as_mut()).await.is_err());
        hub.retire_page(retirement).await;
        let (new, _) = attaching.await.unwrap();
        assert_eq!(new.epoch, old.epoch);
        assert!(new.window.incarnation > old.window.incarnation);
        assert!(hub.detach("page-dashboard", &old).await.is_err());
        hub.request("page-dashboard", &new, "preview", subscribe, Duration::from_secs(1)).await.unwrap();
        assert_eq!(seen.lock().unwrap().iter().filter(|m| m["op"] == "subscribe" && m["topic"] == "/rgb").count(), 1);
        assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "unsubscribe" && m["topic"] == "/rgb"));
        events.send(json!({"op":"topic_message","topic":"/rgb","data":{"frame":"new"}})).unwrap();
        for (label, attachment) in [("page-dashboard", &new), ("page-handeye", &other)] {
            let packed = hub.next(label, attachment).await.unwrap();
            assert_eq!(WireFrame::parse(Arc::from(&packed[17..]), false).unwrap().metadata["data"]["frame"], "new");
        }
        hub.close(); server.await.unwrap();
    }

    #[tokio::test]
    async fn repeated_navigation_and_disconnect_fence_pending_page_registration() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap();
        hub.attach_page("page-dashboard").await.unwrap();
        let retirement = hub.page_loading("page-dashboard").unwrap().unwrap();
        let mut old_attach = Box::pin(hub.attach_page("page-dashboard"));
        assert!(tokio::time::timeout(Duration::from_millis(20), old_attach.as_mut()).await.is_err());
        assert!(hub.page_loading("page-dashboard").unwrap().is_none());
        hub.retire_page(retirement).await;
        assert!(old_attach.await.unwrap_err().contains("再次加载"));
        let (new, _) = hub.attach_page("page-dashboard").await.unwrap();
        let retirement = hub.page_loading("page-dashboard").unwrap().unwrap();
        let mut disconnected_attach = Box::pin(hub.attach_page("page-dashboard"));
        assert!(tokio::time::timeout(Duration::from_millis(20), disconnected_attach.as_mut()).await.is_err());
        hub.close();
        hub.retire_page(retirement).await;
        assert!(disconnected_attach.await.unwrap_err().contains("连接代次"));
        assert!(hub.page_loading("untrusted-window").is_err());
        assert!(hub.next("page-dashboard", &new).await.is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn user_cancel_round_trip_requires_the_motion_owner_and_a_matching_terminal_before_replan() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let (other, _) = hub.attach("main").unwrap();
        let timeout = Duration::from_secs(2);
        let submit = |id: &str| hub.request("page-motion", &motion, "test",
            json!({"op":"position_move","command_id":id}), timeout);
        assert_eq!(submit("first").await.unwrap().metadata["accepted"], true);
        let cancel = json!({"op":"position_cancel","command_id":"first","user_cancel":true});
        assert!(hub.request("main", &other, "test", cancel.clone(), timeout).await.is_err());
        let reply = hub.request("page-motion", &motion, "test", cancel, timeout).await.unwrap();
        assert_eq!(reply.op(), "position_cancel_ack");
        {
            let sent = seen.lock().unwrap();
            let cancels: Vec<_> = sent.iter().filter(|m| m["op"] == "position_cancel").collect();
            assert_eq!(cancels.len(), 1);
            assert_eq!(cancels[0]["user_cancel"], true);
            assert_eq!(cancels[0]["command_id"], "first");
        }
        assert_not_submitted(submit("too-early").await.unwrap(), "position_move", "too-early");
        events.send(json!({"op":"position_motion","command_id":"first","motion_phase":"canceled"})).unwrap();
        tokio::time::timeout(timeout, async {
            while hub.tasks.snapshot().is_some() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert_eq!(submit("second").await.unwrap().metadata["accepted"], true);
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn page_reload_cancels_old_motion_without_transferring_its_lease_to_the_new_document() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap(); seed_idle_activity(&hub).await;
        let (old, _) = hub.attach_page("page-motion").await.unwrap();
        hub.request("page-motion", &old, "test", json!({"op":"position_move","command_id":"reload-motion"}), Duration::from_secs(1)).await.unwrap();
        let retirement = hub.page_loading("page-motion").unwrap().unwrap();
        let old_owner = hub.tasks.snapshot().unwrap();
        assert!(matches!(old_owner.phase, super::super::tasks::Phase::Stopping | super::super::tasks::Phase::Uncertain));
        hub.retire_page(retirement).await;
        let (new, _) = hub.attach_page("page-motion").await.unwrap();
        assert!(new.window.incarnation > old.window.incarnation);
        assert!(hub.tasks.migration("page-motion").is_err());
        assert_not_submitted(hub.request("page-motion", &new, "test", json!({"op":"position_move","command_id":"must-not-restart"}), Duration::from_secs(1)).await.unwrap(),
            "position_move", "must-not-restart");
        tokio::time::timeout(Duration::from_secs(2), async {
            while !seen.lock().unwrap().iter().any(|m| m["op"] == "position_cancel" && m["command_id"] == "reload-motion") {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        assert!(seen.lock().unwrap().iter().filter(|m| m["op"] == "position_cancel")
            .all(|m| m.get("user_cancel").is_none()));
        assert_eq!(hub.tasks.snapshot().unwrap().id, old_owner.id, "cancel ACK is not terminal proof");
        events.send(json!({"op":"position_motion","command_id":"reload-motion","motion_phase":"canceled"})).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while hub.tasks.snapshot().is_some() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(hub.tasks.migration("page-motion").is_ok());
        assert!(!seen.lock().unwrap().iter().any(|m| m["command_id"] == "must-not-restart"));
        hub.close(); server.await.unwrap();
    }

    #[tokio::test]
    async fn monitor_history_survives_slow_and_absent_windows_without_reusing_telemetry_queue() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (monitor, _) = hub.attach("page-monitor").unwrap();
        let (main, _) = hub.attach("main").unwrap();
        let cfg = super::super::monitor::Config {
            topics: BTreeMap::from([("/joints".into(), "sensor_msgs/msg/JointState".into())]),
            ..Default::default()
        };
        assert!(hub
            .monitor_configure("main", &main, cfg.clone())
            .await
            .is_err());
        hub.monitor_configure("page-monitor", &monitor, cfg.clone())
            .await
            .unwrap();
        hub.request(
            "page-monitor",
            &monitor,
            "preview",
            json!({"op":"subscribe","topic":"/joints","type":"sensor_msgs/msg/JointState"}),
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        for n in 0..600 {
            events
                .send(json!({"op":"topic_message","topic":"/joints","data":{"position":[n]}}))
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while hub
                .monitor_history("page-monitor", &monitor, 0)
                .unwrap()
                .tail
                < 600
            {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        let first = hub.monitor_history("page-monitor", &monitor, 0).unwrap();
        let second = hub
            .monitor_history("page-monitor", &monitor, first.cursor)
            .unwrap();
        let last = hub
            .monitor_history("page-monitor", &monitor, second.cursor)
            .unwrap();
        assert_eq!(first.rows.len() + second.rows.len() + last.rows.len(), 600);
        assert_eq!(first.rows[0].data["position"][0], 0);
        assert_eq!(last.rows.last().unwrap().data["position"][0], 599);
        let preview = hub.next("page-monitor", &monitor).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&preview[17..]).unwrap()["data"]["position"][0],
            599
        );
        hub.detach("page-monitor", &monitor).await.unwrap();
        events
            .send(json!({"op":"topic_message","topic":"/joints","data":{"position":[600]}}))
            .unwrap();
        let (reopened, _) = hub.attach("page-monitor").unwrap();
        hub.monitor_configure("page-monitor", &reopened, cfg)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while hub
                .monitor_history("page-monitor", &reopened, 600)
                .unwrap()
                .tail
                < 601
            {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        assert!(hub.monitor_history("page-monitor", &monitor, 0).is_err());
        assert_eq!(
            hub.monitor_history("page-monitor", &reopened, 0)
                .unwrap()
                .rows[0]
                .data["position"][0],
            0
        );
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|m| m["op"] == "subscribe" && m["topic"] == "/joints")
                .count(),
            1
        );
        assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "unsubscribe" && m["topic"] == "/joints"));
        hub.monitor_configure("page-monitor", &reopened, Default::default()).await.unwrap();
        assert_eq!(seen.lock().unwrap().iter().filter(|m| m["op"] == "unsubscribe" && m["topic"] == "/joints").count(), 1);
        assert!(!hub.core.lock().unwrap().latest_topics.contains_key("/joints"));
        let old_epoch = reopened.epoch;
        hub.close();
        server.abort();
        let (port, _next_events, _next_seen, next_server) = fake_bridge().await;
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (fresh, _) = hub.attach("page-monitor").unwrap();
        hub.close_matching(Some(old_epoch));
        assert!(hub
            .monitor_history("page-monitor", &fresh, 0)
            .unwrap()
            .rows
            .is_empty());
        assert!(hub.monitor_history("page-monitor", &reopened, 0).is_err());
        hub.close();
        next_server.abort();
    }

    #[tokio::test]
    async fn monitor_batch_subscription_failure_settles_other_topics_and_can_retry() {
        let (port, _events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (monitor, _) = hub.attach("page-monitor").unwrap();
        let mut cfg = super::super::monitor::Config {
            topics: BTreeMap::from([
                ("/a_good".into(), "std_msgs/msg/Float64".into()),
                ("/z_rejected".into(), "std_msgs/msg/Float64".into()),
            ]),
            ..Default::default()
        };
        assert!(hub
            .monitor_configure("page-monitor", &monitor, cfg.clone())
            .await
            .unwrap_err()
            .contains("rejected"));
        cfg.topics.remove("/z_rejected");
        hub.monitor_configure("page-monitor", &monitor, cfg)
            .await
            .unwrap();
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|m| m["op"] == "subscribe" && m["topic"] == "/a_good")
                .count(),
            1
        );
        assert!(!hub
            .core
            .lock()
            .unwrap()
            .subscriptions
            .recipients("/a_good")
            .is_empty());
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn joint4_native_entry_checks_capability_profile_and_actual_page_before_reserving() {
        let (port,_events,seen,server)=fake_bridge().await;
        let hub=Runtime::default();let profile=offline_profile("fixture.invalid");
        let request: crate::ConnectionProfile=serde_json::from_value(profile.clone()).unwrap();
        hub.set_profile(profile);hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;let (page,_)=hub.attach("page-calibration").unwrap();
        let error=hub.prepare_joint4("page-calibration",&request,"begin_pose",Some("SUPPORTED"));
        assert!(matches!(error,Err(e) if e.contains("请更新 Bridge")));
        assert!(hub.tasks.snapshot().is_none());
        for op in ["joint4_start","joint4_capture","joint4_cancel","joint4_heartbeat"] {
            assert!(hub.request("page-calibration",&page,"bypass",json!({"op":op}),Duration::from_secs(1)).await.is_err());
        }
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"].as_str().is_some_and(|op|op.starts_with("joint4_"))));
        hub.close();server.abort();
    }

    #[tokio::test]
    async fn joint4_loopback_keeps_hold_after_ack_and_releases_on_owner_loss_only_with_proof() {
        use super::super::joint4_task::Prepared;
        let (port,events,seen,server)=fake_bridge_capabilities(false,true).await;
        let hub=Runtime::default();
        let path=std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("leased.json");
        hub.leased_recovery.restore(&hub.tasks,Ok(path.clone()));
        let profile=offline_profile("fixture.invalid");
        let request: crate::ConnectionProfile=serde_json::from_value(profile.clone()).unwrap();
        hub.set_profile(profile);hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;let (page,_)=hub.attach("page-calibration").unwrap();
        let (motion,_)=hub.attach("page-motion").unwrap();
        assert!(hub.prepare_joint4("page-motion",&request,"begin_pose",Some("SUPPORTED")).is_err());
        let mut other=request.clone();other.host="other.invalid".into();
        assert!(hub.prepare_joint4("page-calibration",&other,"begin_pose",Some("SUPPORTED")).is_err());
        assert!(hub.prepare_joint4("page-calibration",&request,"begin_pose",None).is_err());
        let Prepared::Job(job)=hub.prepare_joint4("page-calibration",&request,"begin_pose",Some("SUPPORTED")).unwrap() else {panic!()};
        let command=job.message["command_id"].clone();
        assert!(hub.tasks.migration("page-calibration").is_err());
        assert_eq!(job.run(&hub).await.unwrap()["success"],true);assert!(hub.tasks.snapshot().is_some());
        let saved_record=std::fs::read(&path).unwrap();
        assert!(String::from_utf8_lossy(&saved_record).contains(command.as_str().unwrap()));
        assert_not_submitted(hub.request("page-motion",&motion,"conflict",json!({"op":"position_move","command_id":"other"}),Duration::from_secs(1)).await.unwrap(),
            "position_move", "other");
        let Prepared::Job(job)=hub.prepare_joint4("page-calibration",&request,"capture_pose",Some("HANDS_CLEAR")).unwrap() else {panic!()};
        assert_eq!(job.run(&hub).await.unwrap()["message"],"sample 1");
        assert_eq!(std::fs::read(&path).unwrap(),saved_record, "capture does not replace the pose task record");
        hub.detach("page-calibration",&page).await.unwrap();
        let timeout=Duration::from_secs(3);
        tokio::time::timeout(timeout,async {while !seen.lock().unwrap().iter().any(|m|m["op"]=="joint4_cancel" && m["command_id"]==command) {tokio::task::yield_now().await;}}).await.unwrap();
        assert!(hub.tasks.snapshot().is_some());
        events.send(json!({"op":"joint4_task_state","command_id":command,"action":"begin_pose","terminal":true,"task_phase":"canceled","evidence":"pose_released"})).unwrap();
        tokio::time::timeout(timeout,async {while hub.tasks.leased_terminal().is_none(){tokio::task::yield_now().await;}}).await.unwrap();
        assert!(hub.tasks.migration("page-calibration").is_err());
        assert!(hub.leased_recovery.cleanup(&hub.tasks).unwrap());
        assert!(hub.tasks.migration("page-calibration").is_ok());
        hub.close();server.await.unwrap();
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn pick_requires_id_scoped_cancel_capability_before_publishing_or_reserving() {
        let (port,_events,seen,server)=fake_bridge_flags(false,false,false).await;
        let hub=Runtime::default();hub.connect_profile(port,offline_profile("fixture.invalid")).await.unwrap();seed_idle_activity(&hub).await;
        let (page,_)=hub.attach("page-motion").unwrap();
        for op in ["visual_pick_start","visual_pick_cancel"] {
            let error=hub.request("page-motion",&page,"pick",json!({"op":op,"command_id":"old"}),Duration::from_secs(1)).await.unwrap_err();
            assert!(error.contains("请更新 Bridge")); assert!(hub.tasks.snapshot().is_none());
        }
        assert!(!seen.lock().unwrap().iter().any(|m|matches!(m["op"].as_str(),Some("visual_pick_start"|"visual_pick_cancel"))));
        hub.close();server.await.unwrap();
    }

    #[tokio::test]
    async fn direct_trajectory_requires_capability_before_any_publication_or_reservation() {
        let (port, _events, seen, server)=fake_bridge().await;
        let hub=Runtime::default();hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion,_)=hub.attach("page-motion").unwrap();
        let error=hub.request("page-motion",&motion,"direct",json!({"op":"trajectory_command","command_id":"x"}),Duration::from_secs(2)).await.unwrap_err();
        assert!(error.contains("请更新 Bridge"));assert!(hub.tasks.snapshot().is_none());
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"]=="trajectory_command"));
        hub.close();server.abort();
    }

    #[test]
    fn direct_trajectory_cancel_intent_notifies_without_a_live_socket() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hub=Runtime::default();
        hub.tasks.configure_motor(1,&json!({"host":"fixture"}));
        let owner=Owner {epoch:1,window:WindowToken {label:"page-motion".into(),incarnation:1}};
        let a=hub.tasks.admit(owner,&json!({"op":"trajectory_command","command_id":"offline"}),Instant::now()).unwrap();
        assert!(a.permit.unwrap()());
        let changes=Arc::new(AtomicUsize::new(0));let notified=changes.clone();let tasks=hub.tasks.clone();
        hub.set_task_changed(Arc::new(move || {
            assert_eq!(tasks.snapshot().unwrap().phase,super::super::tasks::Phase::Stopping);
            notified.fetch_add(1,Ordering::SeqCst);
        }));
        assert!(hub.cancel_trajectory(a.ticket.unwrap(),"other").is_err());
        assert_eq!(changes.load(Ordering::SeqCst),0);
        hub.cancel_trajectory(a.ticket.unwrap(),"offline").unwrap();
        assert_eq!(changes.load(Ordering::SeqCst),1);
        assert!(hub.core.lock().unwrap().transport.is_none());
    }

    #[tokio::test]
    async fn triple_friction_requires_explicit_support_and_jtc_action_results() {
        for (feature, action) in [(Value::Null, true), (json!(false), true), (json!("true"), true),
                                  (json!(true), false), (json!(true), true)] {
            let allowed = feature == true && action;
            let hello = json!({"friction_sweep_supported":true,"friction_direction_supported":true,
                "friction_triple_supported":feature,"trajectory_action_supported":action});
            let (port, _events, seen, server) = fake_bridge_mode(true, false, false, hello).await;
            let hub = Runtime::default();
            hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
            seed_idle_activity(&hub).await;
            let (page, _) = hub.attach("page-gravity").unwrap();
            let msg = json!({"op":"trajectory_command","command_id":"triple","confirmation":"ARMED",
                "friction_profile":"triple_both","friction_start_urad":0,"friction_joint":"joint1"});
            let ack = hub.request("page-gravity", &page, "test", msg, Duration::from_secs(3)).await.unwrap();
            if !allowed {
                assert_eq!(ack.metadata["evidence"], "not_published");
                assert_not_submitted(ack, "trajectory_command", "triple");
                assert!(hub.tasks.snapshot().is_none());
            }
            let requests = seen.lock().unwrap();
            let sent: Vec<_> = requests.iter().filter(|m| m["op"] == "trajectory_command").collect();
            assert_eq!(sent.len(), usize::from(allowed));
            if allowed {
                assert_eq!(sent[0]["result_protocol"], "jtc_action_v1");
                assert_eq!(sent[0]["friction_profile"], "triple_both");
                assert_eq!(sent[0]["friction_start_urad"], 0);
            }
            drop(requests);
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn direct_trajectory_negotiates_jtc_results_only_on_the_wire() {
        for capability in [None, Some(json!(false)), Some(json!("true")), Some(json!(true))] {
            for label in ["page-motion", "page-gravity"] {
                let mut hello = json!({"friction_sweep_supported":true});
                if let Some(flag) = &capability {
                    hello["trajectory_action_supported"] = flag.clone();
                }
                let (port, _events, seen, server) = fake_bridge_mode(true, false, false, hello).await;
                let hub = Runtime::default();
                hub.set_profile(json!({"host":"isolated-invalid","statusTopic":"/status","commandTopic":"/command"}));
                hub.connect(port).await.unwrap();
                seed_idle_activity(&hub).await;
                let (page, _) = hub.attach(label).unwrap();
                let timeout = Duration::from_secs(3);
                let mut command = json!({"op":"trajectory_command","command_id":"direct"});
                if label == "page-gravity" {
                    command["friction_joint"] = json!("joint2");
                    command["confirmation"] = json!("ARMED");
                }
                for marker in [json!("jtc_action_v1"), json!("other"), Value::Null] {
                    let mut spoof = command.clone();
                    spoof["result_protocol"] = marker;
                    let result = hub.request(label, &page, "spoof", spoof, timeout).await;
                    if label == "page-gravity" {
                        let reply = result.unwrap();
                        assert_eq!(reply.metadata["evidence"], "not_published");
                        assert_not_submitted(reply, "trajectory_command", "direct");
                    } else {
                        assert!(result.is_err());
                    }
                    assert!(hub.tasks.snapshot().is_none());
                }
                let ack = hub.request(label, &page, "direct", command, timeout).await.unwrap();
                assert_eq!(ack.op(), "trajectory_command_ack");
                let messages = seen.lock().unwrap();
                let mut direct = messages.iter().filter(|m| m["op"] == "trajectory_command");
                let sent = direct.next().unwrap();
                assert!(direct.next().is_none());
                if capability == Some(json!(true)) {
                    assert_eq!(sent["result_protocol"], "jtc_action_v1");
                } else {
                    assert!(sent.get("result_protocol").is_none());
                }
                assert!(messages.iter().all(|m| m["op"] == "trajectory_command" || m.get("result_protocol").is_none()));
                drop(messages);
                hub.close();
                server.abort();
            }
        }
    }

    #[tokio::test]
    async fn direct_trajectory_is_owned_after_ack_and_last_page_exit_cancels_until_proven_terminal() {
        let (port,events,seen,server)=fake_bridge_with_trajectory(true).await;
        let hub=Runtime::default();
        // The deliberately incomplete Profile prevents all SSH readers.
        hub.set_profile(json!({"host":"isolated-invalid", "statusTopic":"/status", "commandTopic":"/command"}));
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion,_)=hub.attach("page-motion").unwrap();
        let (monitor,_)=hub.attach("page-monitor").unwrap();
        let timeout=Duration::from_secs(3);
        let command=json!({"op":"trajectory_command","command_id":"direct-loopback"});
        assert!(hub.request("page-monitor",&monitor,"direct",command.clone(),timeout).await.is_err());
        let ack=hub.request("page-motion",&motion,"direct",command,timeout).await.unwrap();
        assert_eq!(ack.op(),"trajectory_command_ack");assert!(hub.tasks.snapshot().is_some());
        assert!(hub.tasks.migration("page-motion").is_err());
        assert!(hub.request("page-monitor",&monitor,"renew",json!({"op":"trajectory_heartbeat","command_id":"direct-loopback"}),timeout).await.is_err());
        assert!(hub.request("page-motion",&motion,"cancel",json!({"op":"trajectory_cancel","command_id":"direct-loopback"}),timeout).await.is_err());
        assert_not_submitted(hub.request("page-motion",&motion,"position",json!({"op":"position_move","command_id":"conflict"}),timeout).await.unwrap(),
            "position_move", "conflict");
        hub.detach("page-monitor",&monitor).await.unwrap();hub.detach("page-motion",&motion).await.unwrap();
        tokio::time::timeout(timeout,async {
            while !seen.lock().unwrap().iter().any(|m|m["op"]=="trajectory_cancel" && m["command_id"]=="direct-loopback") {tokio::task::yield_now().await;}
        }).await.unwrap();
        assert!(hub.tasks.snapshot().is_some());
        // Cancel ACK is already returned by the fake Bridge. Even another
        // task's valid terminal may not release this task's migration lock.
        let (observer,_)=hub.attach("page-status").unwrap();
        events.send(json!({"op":"trajectory_task_state","command_id":"other","terminal":true,"task_phase":"canceled","evidence":"output_disabled"})).unwrap();
        let bytes=tokio::time::timeout(timeout,hub.next("page-status",&observer)).await.unwrap().unwrap();assert!(!bytes.is_empty());
        assert!(hub.tasks.snapshot().is_some());
        events.send(json!({"op":"trajectory_task_state","command_id":"direct-loopback","terminal":true,"task_phase":"canceled","evidence":"output_disabled"})).unwrap();
        tokio::time::timeout(timeout,async {while hub.tasks.snapshot().is_some(){tokio::task::yield_now().await;}}).await.unwrap();
        assert!(hub.tasks.migration("page-motion").is_ok());
        assert_eq!(seen.lock().unwrap().iter().filter(|m|m["op"]=="trajectory_command").count(),1);
        hub.close();server.abort();
    }

    #[tokio::test]
    async fn gravity_window_loss_cancels_by_id_and_waits_for_verified_result() {
        let (port,events,seen,server)=fake_bridge().await;
        let hub=Runtime::default();hub.connect_profile(port, offline_profile("fixture")).await.unwrap(); seed_idle_activity(&hub).await;
        let (gravity,_)=hub.attach("page-gravity").unwrap();
        let timeout=Duration::from_secs(2);
        hub.request("page-gravity",&gravity,"task",json!({"op":"gravity_id_send_goal","command_id":"g","gravity_table_version":2}),timeout).await.unwrap();
        assert!(hub.tasks.migration("page-gravity").is_err());
        hub.detach("page-gravity",&gravity).await.unwrap();
        tokio::time::timeout(timeout,async {
            while !seen.lock().unwrap().iter().any(|m|m["op"]=="gravity_id_cancel" && m["command_id"]=="g"){tokio::task::yield_now().await;}
        }).await.unwrap();
        assert!(hub.tasks.snapshot().is_some());
        events.send(json!({"op":"gravity_id_result","command_id":"g","terminal":true,"task_phase":"canceled"})).unwrap();
        tokio::time::timeout(timeout,async {while hub.tasks.snapshot().is_some(){tokio::task::yield_now().await;}}).await.unwrap();
        assert!(hub.tasks.migration("page-gravity").is_ok());
        hub.close();server.abort();
    }

    #[tokio::test]
    async fn restored_leased_tasks_only_query_over_loopback_and_wait_for_retained_terminal_proof() {
        use super::super::{leased_recovery::Record, tasks::Kind};
        for (kind,label,query,action) in [
            (Kind::Position,"page-motion","position_task_status",None),
            (Kind::Pick,"page-motion","visual_pick_observe",None),
            (Kind::Gravity,"page-gravity","gravity_id_task_status",None),
            (Kind::Trajectory,"page-motion","trajectory_task_status",None),
            (Kind::Joint4,"page-calibration","joint4_task_status",Some("begin_pose")),
        ] {
            let (port,_events,seen,server)=fake_bridge_capabilities(true,true).await;
            let hub=Runtime::default(); let profile=offline_profile("fixture.invalid");
            let path=std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("leased.json");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let record=Record {kind,window:label.into(),command_id:"retained-motion".into(),profile:profile.clone(),joint4_action:action.map(String::from)};
            std::fs::write(&path,serde_json::to_vec(&json!({"version":1,"record":record})).unwrap()).unwrap();
            hub.leased_recovery.restore(&hub.tasks,Ok(path.clone()));
            hub.connect_profile(port,profile).await.unwrap();
            tokio::time::timeout(Duration::from_secs(2),async {
                while !seen.lock().unwrap().iter().any(|m|m["op"]==query) {tokio::task::yield_now().await;}
            }).await.unwrap();
            assert!(!seen.lock().unwrap().iter().any(|m|matches!(m["op"].as_str(),Some("position_move"|"position_group_start"|"visual_pick_start"|"gravity_id_send_goal"|"trajectory_command"|"joint4_start"|"joint4_capture"|"joint_command"|"position_motion_heartbeat"|"visual_pick_status"|"gravity_id_heartbeat"|"trajectory_heartbeat"|"joint4_heartbeat"))));
            if kind==Kind::Position {
                tokio::time::timeout(Duration::from_secs(2),async {while hub.tasks.leased_terminal().is_none(){tokio::task::yield_now().await;}}).await.unwrap();
                assert!(hub.tasks.migration(label).is_err());
                assert!(hub.leased_recovery.cleanup(&hub.tasks).unwrap()); assert!(hub.tasks.snapshot().is_none());
            } else {
                assert!(hub.tasks.snapshot().is_some()); assert!(hub.tasks.migration(label).is_err());
                assert!(!hub.leased_recovery.cleanup(&hub.tasks).unwrap());
            }
            hub.close();server.await.unwrap();std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn leased_journal_wait_cannot_block_explicit_disable_or_publish_cancelled_command() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        let path = std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("leased.json");
        hub.leased_recovery.restore(&hub.tasks, Ok(path.clone()));
        hub.connect_profile(port, offline_profile("fixture.invalid")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motor, _) = hub.attach("page-motion").unwrap(); let (main, _) = hub.attach("main").unwrap();
        events.send(json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":1,"header":{"stamp":{"sec":1,"nanosec":0}}}})).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !hub.core.lock().unwrap().latest_topics.contains_key("/status") { tokio::task::yield_now().await; }
        }).await.unwrap();
        let (locked, ready) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let recovery = hub.leased_recovery.clone();
        let disk = std::thread::spawn(move || {
            let _lock = recovery.lock_for_test(); locked.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        ready.await.unwrap();
        let worker_hub = hub.clone(); let worker_motor = motor.clone();
        let starting = tokio::spawn(async move {
            worker_hub.request("page-motion", &worker_motor, "control", json!({"op":"position_move","command_id":"blocked-position"}), Duration::from_secs(2)).await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while hub.tasks.snapshot().is_none() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(hub.leased_recovery.error_snapshot().is_none(), "UI error reads cannot wait on the disk lock");
        let disabled = tokio::time::timeout(Duration::from_secs(1), hub.request("main", &main, "control",
            json!({"op":"joint_command","mode":3}), Duration::from_secs(1))).await.unwrap().unwrap();
        assert_eq!(disabled.op(), "joint_command_ack");
        assert!(seen.lock().unwrap().iter().any(|m|m["op"] == "joint_command" && m["mode"] == 3));
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"] == "position_move"));
        hub.detach("page-motion", &motor).await.unwrap();
        release.send(()).unwrap(); disk.join().unwrap();
        assert_not_submitted(starting.await.unwrap().unwrap(), "position_move", "blocked-position");
        assert!(hub.leased_recovery.cleanup(&hub.tasks).unwrap());
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"] == "position_move"));
        hub.close(); server.await.unwrap();
        if path.parent().unwrap().exists() { std::fs::remove_dir_all(path.parent().unwrap()).unwrap(); }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn motor_journal_wait_cannot_block_explicit_disable_or_publish_cancelled_command() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        let path = std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("motor.json");
        hub.motor_recovery.restore(&hub.tasks, Ok(path.clone()));
        hub.connect_profile(port, offline_profile("fixture.invalid")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motor, _) = hub.attach("page-motor").unwrap(); let (main, _) = hub.attach("main").unwrap();
        events.send(json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":1,"header":{"stamp":{"sec":1,"nanosec":0}}}})).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !hub.core.lock().unwrap().latest_topics.contains_key("/status") { tokio::task::yield_now().await; }
        }).await.unwrap();
        let (locked, ready) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let recovery = hub.motor_recovery.clone();
        let disk = std::thread::spawn(move || {
            let _lock = recovery.lock_for_test(); locked.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(5)).unwrap();
        });
        ready.await.unwrap();
        let worker_hub = hub.clone(); let worker_motor = motor.clone();
        let starting = tokio::spawn(async move {
            worker_hub.request("page-motor", &worker_motor, "control", json!({"op":"joint_command","mode":1}), Duration::from_secs(2)).await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while hub.tasks.snapshot().is_none() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(hub.motor_recovery.error_snapshot().is_none(), "UI error reads cannot wait on the disk lock");
        let disabled = tokio::time::timeout(Duration::from_secs(1), hub.request("main", &main, "control",
            json!({"op":"joint_command","mode":3}), Duration::from_secs(1))).await.unwrap().unwrap();
        assert_eq!(disabled.op(), "joint_command_ack");
        assert!(seen.lock().unwrap().iter().any(|m|m["op"] == "joint_command" && m["mode"] == 3));
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"] == "joint_command" && m["mode"] != 3));
        hub.detach("page-motor", &motor).await.unwrap();
        release.send(()).unwrap(); disk.join().unwrap();
        assert!(starting.await.unwrap().is_err());
        assert!(hub.motor_recovery.cleanup(&hub.tasks).unwrap());
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"] == "joint_command" && m["mode"] != 3));
        hub.close(); server.await.unwrap();
        if path.parent().unwrap().exists() { std::fs::remove_dir_all(path.parent().unwrap()).unwrap(); }
    }

    #[tokio::test]
    async fn restored_v2_stops_with_no_webviews_and_waits_for_verified_broadcast_after_epoch_change() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default(); let profile = offline_profile("fixture.invalid");
        hub.connect_profile(port, profile.clone()).await.unwrap();
        let (motor, _) = hub.attach("page-motor").unwrap();
        let status = |stamp| json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":123,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        let mut caps = super::super::motor_v2_task::tests::caps();
        for stamp in 100..300 {
            caps["stamp_ns"] = json!(stamp.to_string());
            events.send(json!({"op":"motor_control_status","motor_control":caps})).unwrap();
        }
        events.send(status(1)).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !hub.core.lock().unwrap().latest_topics.contains_key("/status") { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(hub.core.lock().unwrap().clients[&motor.window].mailbox.queued_frames() <= 2,
            "periodic motor evidence must coalesce even without a frontend pull");
        hub.tasks.restore_motor("motor-recovered-configuration".into(), &profile, true).unwrap();
        hub.detach("page-motor", &motor).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !seen.lock().unwrap().iter().any(|v|v["op"]=="joint_command" && v["mode"]==3) { tokio::task::yield_now().await; }
        }).await.unwrap();
        caps["last_command_sequence"]=json!(123); caps["control_epoch"]=json!(8);
        caps["stamp_ns"]=json!("300"); caps["disabled_verified"]=json!(false);
        events.send(json!({"op":"motor_control_status","motor_control":caps})).unwrap(); events.send(status(2)).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while hub.core.lock().unwrap().latest_topics["/status"].0.metadata != status(2) { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(hub.tasks.motor_terminal().is_none(), "cached mode/mask zero is not verified output-off");
        caps["stamp_ns"]=json!("301"); caps["disabled_verified"]=json!(true);
        events.send(json!({"op":"motor_control_status","motor_control":caps})).unwrap(); events.send(status(3)).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while hub.tasks.motor_terminal().is_none() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(seen.lock().unwrap().iter().all(|v| !super::super::motor_command::mutation(v)),
            "recovery must never replay configuration, acquire a lease or stream a target");
        hub.close(); server.await.unwrap();
    }

    #[tokio::test]
    async fn native_motor_renews_over_websocket_retargets_and_expires_without_page_confirmation() {
        native_motor_stream_fixture(false).await;
        native_motor_stream_fixture(true).await;
    }
    async fn native_motor_stream_fixture(v2: bool) {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        let notifications = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = notifications.clone();
        hub.set_task_changed(Arc::new(move || {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(350));
        }));
        let path = std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("motor.json");
        hub.motor_recovery.restore(&hub.tasks, Ok(path.clone()));
        hub.connect_profile(port, offline_profile("fixture.invalid")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motor, _) = hub.attach("page-motor").unwrap();
        events.send(json!({"op":"topic_message","topic":"/status","data":{"mode":3,"last_command_sequence":1,"header":{"stamp":{"sec":1,"nanosec":0}}}})).unwrap();
        let timeout=Duration::from_secs(2);
        tokio::time::timeout(timeout,async {while !hub.core.lock().unwrap().latest_topics.contains_key("/status") {tokio::task::yield_now().await;}}).await.unwrap();
        let mut caps=super::super::motor_v2_task::tests::caps();
        if v2 {
            hub.tasks.observe(motor.epoch,&json!({"op":"motor_control_status","motor_control":caps}));
            hub.request("page-motor",&motor,"control",super::super::motor_v2_task::tests::acquire(),timeout).await.unwrap();
        }
        let op=if v2 {"motor_command_v2"} else {"joint_command"};
        let mut target=json!({"op":op,"mode":1,"position":[0.1],"boot_id":"99","control_epoch":7,"lease_id":9,"active_joint_mask":1,"control_mode":"POS_VEL","confirmation":"ARMED"});
        assert_eq!(hub.request("page-motor",&motor,"control",target.clone(),timeout).await.unwrap().op(),format!("{op}_ack"));
        // Match the page's 50 ms confirmation cadence. A 150 ms fixture pause
        // left only 100 ms for loaded CI scheduling before the real watchdog,
        // so it could stop before reaching the deliberate expiry phase below.
        for i in 0..15 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if v2 {
                caps["stamp_ns"]=json!((102+i).to_string()); caps["lease_id"]=json!(9); caps["mode"]=json!(1); caps["enabled_joint_mask"]=json!(1); caps["disabled_verified"]=json!(false);
                hub.tasks.observe(motor.epoch,&json!({"op":"motor_control_status","motor_control":caps}));
                let mut older=caps.clone(); older["stamp_ns"]=json!("101");
                hub.tasks.observe(motor.epoch,&json!({"op":"motor_capabilities","motor_control":older}));
            }
            assert_eq!(hub.request("page-motor",&motor,"control",target.clone(),timeout).await.unwrap().op(),"motor_stream_renewed");
        }
        assert!(notifications.load(std::sync::atomic::Ordering::SeqCst)>0,
            "exercise slow UI notifications while native control keeps publishing");
        let before=seen.lock().unwrap().iter().filter(|m|m["op"]==op && m["mode"]==1).count();
        assert!(before>=20,"native must publish independently of the 16 page requests: {before}");
        assert!(!seen.lock().unwrap().iter().any(|m|m["mode"]==3));
        target["position"]=json!([0.2]);
        hub.request("page-motor",&motor,"control",target.clone(),timeout).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        {
            let messages=seen.lock().unwrap(); let first=messages.iter().position(|m|m["position"]==json!([0.2])).unwrap();
            assert!(messages[first..].iter().filter(|m|m["mode"]==1).all(|m|m["position"]==json!([0.2])));
        }
        // No more page confirmations. ACKs/native sends cannot renew its 250 ms deadline.
        tokio::time::timeout(timeout,async {while !seen.lock().unwrap().iter().any(|m|m["mode"]==3) {tokio::task::yield_now().await;}}).await.unwrap();
        assert!(hub.tasks.snapshot().unwrap().message.contains("页面续期超时"), "unexpected stop state: {:?}", hub.tasks.snapshot());
        let stopped=seen.lock().unwrap().iter().filter(|m|m["mode"]==1).count();
        assert!(hub.request("page-motor",&motor,"control",target,timeout).await.is_err());
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(stopped,seen.lock().unwrap().iter().filter(|m|m["mode"]==1).count());
        hub.close(); server.abort(); std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn motor_owner_loss_disables_but_only_fresh_firmware_feedback_releases_task() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        let path = std::env::temp_dir().join(super::super::controller_journal::new_id().unwrap()).join("motor.json");
        hub.motor_recovery.restore(&hub.tasks, Ok(path.clone()));
        hub.connect_profile(port, offline_profile("127.0.0.1")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motor, _) = hub.attach("page-motor").unwrap();
        let (main, _) = hub.attach("main").unwrap();
        let timeout = Duration::from_secs(2);
        let status = |sequence, mode, stamp| {
            json!({"op":"topic_message","topic":"/status",
            "data":{"last_command_sequence":sequence,"mode":mode,"header":{"stamp":{"sec":stamp,"nanosec":0}}}})
        };
        // Observe delivery without adding a page subscription: the native owner
        // retains this source even after all pages close.
        events.send(status(1, 3, 1)).unwrap();
        tokio::time::timeout(timeout, async {
            while !hub
                .core
                .lock()
                .unwrap()
                .latest_topics
                .contains_key("/status")
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        hub.request(
            "page-motor",
            &motor,
            "control",
            json!({"op":"joint_command","mode":1}),
            timeout,
        )
        .await
        .unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("motor-"));
        assert!(hub.tasks.migration("page-motor").is_err());
        assert_not_submitted(
            hub.request("main", &main, "control", json!({"op":"position_move","command_id":"conflict"}), timeout)
                .await.unwrap(),
            "position_move", "conflict",
        );
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|m| m["op"] == "position_move"));
        hub.detach("page-motor", &motor).await.unwrap();
        hub.detach("main", &main).await.unwrap();
        tokio::time::timeout(timeout, async {
            while !seen
                .lock()
                .unwrap()
                .iter()
                .any(|m| m["op"] == "joint_command" && m["mode"] == 3)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(hub.tasks.snapshot().is_some());
        // Deliver wrong sequence/mode after the publish ACK; no WebView polling.
        for frame in [status(122, 3, 2), status(123, 1, 3)] {
            events.send(frame.clone()).unwrap();
            tokio::time::timeout(timeout, async {
                loop {
                    let delivered = hub
                        .core
                        .lock()
                        .unwrap()
                        .latest_topics
                        .get("/status")
                        .is_some_and(|(f, _)| f.metadata == frame);
                    if delivered {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(hub.tasks.snapshot().is_some());
        }
        events.send(status(123, 3, 4)).unwrap();
        tokio::time::timeout(timeout, async {
            while hub.tasks.motor_terminal().is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(hub.tasks.migration("page-motor").is_err());
        assert!(hub.motor_recovery.cleanup(&hub.tasks).unwrap());
        assert!(hub.tasks.snapshot().is_none());
        assert!(hub.tasks.migration("page-motor").is_ok());
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|m| m["op"] == "subscribe" && m["topic"] == "/status")
                .count(),
            1
        );
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|m| m["op"] == "unsubscribe" && m["topic"] == "/status"));
        hub.close();
        server.await.unwrap();
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn restored_control_never_replays_and_releases_only_after_disable_feedback_and_disk_cleanup() {
        use super::super::{controller_journal::{Job, new_id}, finite_recovery::Record};
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        let profile = offline_profile("isolated-control.invalid");
        let record = Record {window:"page-motion".into(),profile:profile.clone(),
            ticket:Job::new(new_id().unwrap(), "never replay".into()).unwrap().ticket()};
        let root = std::env::temp_dir().join(new_id().unwrap()); std::fs::create_dir_all(&root).unwrap();
        let path = root.join("finite.json");
        std::fs::write(&path, serde_json::to_vec(&json!({"version":1,"record":record})).unwrap()).unwrap();
        let (id, _) = hub.finite_recovery.restore(&hub.tasks, Ok(path.clone())).unwrap();
        // Missing localPort makes SSH readers reject before launching processes;
        // the remaining fields retain the original firmware identity.
        let mut no_ssh = profile.clone(); no_ssh.as_object_mut().unwrap().remove("localPort");
        hub.set_profile(no_ssh); hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let timeout = Duration::from_secs(3);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"]=="joint_command" || m["op"]=="position_move"));
        assert_not_submitted(hub.request("page-motion",&motion,"test",json!({"op":"position_move","command_id":"conflict"}),timeout).await.unwrap(),
            "position_move", "conflict");
        hub.tasks.controller_remote_completed(id); // Simulated bound remote completion proof.
        assert!(hub.tasks.poll(motion.epoch, Instant::now()).is_none());
        hub.request("page-motion",&motion,"test",json!({"op":"joint_command","mode":3}),timeout).await.unwrap();
        hub.detach("page-motion",&motion).await.unwrap();
        tokio::time::timeout(timeout,async {
            while seen.lock().unwrap().iter().filter(|m|m["op"]=="joint_command").count()<2 {tokio::task::yield_now().await;}
        }).await.unwrap();
        let frame = |seq,stamp| json!({"op":"topic_message","topic":"/status","data":{"last_command_sequence":seq,"mode":3,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        events.send(frame(122,1)).unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(hub.tasks.finite_terminal().is_none());
        events.send(frame(123,2)).unwrap();
        tokio::time::timeout(timeout,async {
            while hub.tasks.finite_terminal().is_none() {tokio::task::yield_now().await;}
        }).await.unwrap();
        assert!(hub.tasks.snapshot().is_some());
        assert!(hub.tasks.migration("page-motion").is_err());
        hub.set_profile(profile.clone()); hub.attach("page-motion").unwrap();
        let request: crate::ConnectionProfile = serde_json::from_value(profile).unwrap();
        let mut other = request.clone(); other.ros_domain_id += 1;
        assert!(hub.disable_finite_terminal("page-motion", &other).await.is_err());
        let before = seen.lock().unwrap().iter().filter(|m|m["op"]=="joint_command").count();
        assert!(hub.disable_finite_terminal("page-motion", &request).await.unwrap());
        assert!(seen.lock().unwrap().iter().filter(|m|m["op"]=="joint_command").count() > before);
        assert!(hub.tasks.finite_terminal().is_some(), "an ACK must not bypass journal cleanup");
        let task_hub = hub.tasks.clone(); let core = hub.core.clone();
        super::super::recovery_file::before_write_for_test(move || {
            assert!(core.try_lock().is_ok(), "cleanup must not hold shared connection");
            assert!(task_hub.snapshot().is_some(), "cleanup must not hold Tasks");
        });
        assert!(hub.finite_recovery.cleanup(&hub.tasks).unwrap());
        assert!(hub.tasks.snapshot().is_none());
        assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap()["record"], Value::Null);
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"]=="position_move"));
        hub.close(); server.abort(); std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn controller_disable_survives_all_pages_detaching_and_waits_for_post_completion_feedback() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        // Incomplete profile prevents SSH readers: this test uses loopback only.
        hub.set_profile(json!({"host":"isolated-invalid", "statusTopic":"/status", "commandTopic":"/command"}));
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let timeout = Duration::from_secs(3);
        let id = hub.tasks.begin_controller(motion.owner()).unwrap();
        let outcome = hub.tasks.controller_outcome(id).unwrap();
        hub.tasks.controller_sent(id).unwrap();
        hub.request("page-motion", &motion, "control", json!({"op":"joint_command","mode":3}), timeout).await.unwrap();
        hub.detach("page-motion", &motion).await.unwrap();
        let disables = || seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command" && m["mode"] == 3).count();
        tokio::time::timeout(timeout, async {
            while disables() < 2 { tokio::task::yield_now().await; }
        }).await.unwrap();
        let status = |seq, mode, stamp| json!({"op":"topic_message","topic":"/status",
            "data":{"last_command_sequence":seq,"mode":mode,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        let deliver = |frame: Value| {
            let events = &events;
            let hub = &hub;
            async move {
                events.send(frame.clone()).unwrap();
                tokio::time::timeout(timeout, async {
                    loop {
                        if hub.core.lock().unwrap().latest_topics.get("/status").is_some_and(|(f,_)| f.metadata == frame) {break;}
                        tokio::task::yield_now().await;
                    }
                }).await.unwrap();
            }
        };
        deliver(status(123, 3, 1)).await;
        assert!(hub.tasks.snapshot().is_some()); // ACK + DISABLE before remote completion is insufficient.
        let before = disables();
        hub.tasks.controller_remote_completed(id);
        assert!(!hub.tasks.controller_finish(id, true, ""));
        tokio::time::timeout(timeout, async {
            while disables() <= before {tokio::task::yield_now().await;}
        }).await.unwrap();
        for frame in [status(122, 3, 2), status(123, 1, 3)] {
            deliver(frame).await;
            assert!(hub.tasks.snapshot().is_some());
        }
        deliver(status(123, 3, 4)).await;
        tokio::time::timeout(timeout, async {
            while hub.tasks.snapshot().is_some() {tokio::task::yield_now().await;}
        }).await.unwrap();
        assert_eq!(*outcome.borrow(), super::super::controller_stop::Outcome::Disabled);
        assert_eq!(seen.lock().unwrap().iter().filter(|m|m["op"]=="subscribe" && m["topic"]=="/status").count(), 1);
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"]=="unsubscribe" && m["topic"]=="/status"));
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn arm_mode_disable_survives_all_pages_detaching_and_waits_for_post_completion_feedback() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        // Incomplete profile prevents SSH readers: this test uses loopback only.
        hub.set_profile(json!({"host":"isolated-invalid", "statusTopic":"/status", "commandTopic":"/command"}));
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let timeout = Duration::from_secs(3);
        let id = hub.tasks.begin_arm_mode(motion.owner()).unwrap();
        let outcome = hub.tasks.controller_outcome(id).unwrap();
        hub.tasks.controller_sent(id).unwrap();
        hub.request("page-motion", &motion, "control", json!({"op":"joint_command","mode":3}), timeout).await.unwrap();
        hub.detach("page-motion", &motion).await.unwrap();
        let disables = || seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command" && m["mode"] == 3).count();
        tokio::time::timeout(timeout, async {
            while disables() < 2 { tokio::task::yield_now().await; }
        }).await.unwrap();
        let status = |seq, mode, stamp| json!({"op":"topic_message","topic":"/status",
            "data":{"last_command_sequence":seq,"mode":mode,"header":{"stamp":{"sec":stamp,"nanosec":0}}}});
        let deliver = |frame: Value| {
            let events = &events;
            let hub = &hub;
            async move {
                events.send(frame.clone()).unwrap();
                tokio::time::timeout(timeout, async {
                    loop {
                        if hub.core.lock().unwrap().latest_topics.get("/status").is_some_and(|(f,_)| f.metadata == frame) {break;}
                        tokio::task::yield_now().await;
                    }
                }).await.unwrap();
            }
        };
        deliver(status(123, 3, 1)).await;
        assert!(hub.tasks.snapshot().is_some()); // ACK + DISABLE before remote completion is insufficient.
        let before = disables();
        hub.tasks.controller_remote_completed(id);
        assert!(!hub.tasks.controller_finish(id, true, ""));
        tokio::time::timeout(timeout, async {
            while disables() <= before {tokio::task::yield_now().await;}
        }).await.unwrap();
        for frame in [status(122, 3, 2), status(123, 1, 3)] {
            deliver(frame).await;
            assert!(hub.tasks.snapshot().is_some());
        }
        deliver(status(123, 3, 4)).await;
        tokio::time::timeout(timeout, async {
            while hub.tasks.snapshot().is_some() {tokio::task::yield_now().await;}
        }).await.unwrap();
        assert_eq!(*outcome.borrow(), super::super::controller_stop::Outcome::Disabled);
        assert_eq!(seen.lock().unwrap().iter().filter(|m|m["op"]=="subscribe" && m["topic"]=="/status").count(), 1);
        assert!(!seen.lock().unwrap().iter().any(|m|m["op"]=="unsubscribe" && m["topic"]=="/status"));
        hub.close();
        server.abort();
    }

    use super::super::arm_exit::{DrainRequest, ExitCheck};

    async fn completed_arm_exit(port: u16) -> (Runtime, Value, u64, u64) {
        let (hub, profile, id, epoch) = running_arm_exit(port).await;
        hub.tasks.controller_remote_completed(id);
        (hub, profile, id, epoch)
    }

    async fn running_arm_exit(port: u16) -> (Runtime, Value, u64, u64) {
        let hub = Runtime::default();
        let mut profile = offline_profile("isolated-exit.invalid");
        // Keep the robot identity, but make SSH readers fail before launching.
        profile.as_object_mut().unwrap().remove("localPort");
        hub.set_profile(profile.clone());
        hub.connect(port).await.unwrap();
        seed_idle_activity(&hub).await;
        let (page, _) = hub.attach("page-control").unwrap();
        let id = hub.tasks.begin_arm_mode(page.owner()).unwrap();
        hub.tasks.controller_sent(id).unwrap();
        (hub, profile, id, page.epoch)
    }

    // Fake Bridge ACKs the last frame of a DISABLE with sequence 123. Keep
    // advancing both firmware streams independently of the command reply.
    async fn exit_feedback(events: &mpsc::UnboundedSender<Value>, mut sample: impl FnMut(&mut Value) -> (u32, bool)) {
        let mut caps = super::super::motor_v2_task::tests::caps();
        caps["protocol_version"] = json!(4);
        caps["operation_state"] = json!(0);
        caps["owner_source_id"] = json!("0");
        caps["selected_joint_mask"] = json!(0);
        caps["error_code"] = json!(0);
        for stamp in 1u64.. {
            let (sequence, verified) = sample(&mut caps);
            caps["stamp_ns"] = json!((stamp * 1_000_000_000).to_string());
            caps["last_command_sequence"] = json!(sequence);
            caps["disabled_verified"] = json!(verified);
            events.send(json!({"op":"motor_control_status","motor_control":caps})).unwrap();
            events.send(json!({"op":"topic_message","topic":"/status","data":{
                "last_command_sequence":sequence,"mode":3,"fault_code":0,
                "header":{"stamp":{"sec":stamp,"nanosec":0}}}})).unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn failed_start_is_read_only_and_concurrent_stop_or_profile_change_wins() {
        for case in ["confirmed", "different profile", "stop", "stale", "missing proof"] {
            let (port, _events, seen, server) = fake_bridge().await;
            let (hub, profile, id, epoch) = completed_arm_exit(port).await;
            let mut request = offline_profile("isolated-exit.invalid");
            if case == "different profile" { request["host"] = json!("other.invalid"); }
            let request: crate::ConnectionProfile = serde_json::from_value(request).unwrap();
            let observe = |stamp: u64| {
                let mut caps = super::super::motor_v2_task::tests::caps();
                caps["stamp_ns"] = json!(stamp.to_string());
                caps["protocol_version"] = json!(4);
                caps["operation_id"] = json!(17);
                caps["error_code"] = json!(0);
                caps["reject_code"] = json!(0);
                caps["disabled_verified"] = json!(case != "missing proof");
                hub.tasks.observe(epoch, &json!({"op":"motor_control_status","motor_control":caps}));
                hub.tasks.observe(epoch, &json!({"op":"topic_message","topic":"/status","data":{
                    "last_command_sequence":1,"mode":3,"fault_code":0,"header":{"stamp":{"sec":stamp,"nanosec":0}}
                }}));
            };
            observe(1);
            let verification = super::super::arm_exit::settle_failed_start(
                &hub, id, epoch, "page-control", &request, Some("99"));
            let update = async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                if case == "stop" {
                    assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command"));
                    assert!(hub.tasks.request_controller_disable(&profile));
                }
                if case != "stale" { observe(2); }
            };
            let (result, ()) = tokio::join!(biased; verification, update);
            assert_eq!(result.is_ok(), case == "confirmed", "{case}: {result:?}");
            assert_eq!(hub.tasks.snapshot().is_none(), case == "confirmed");
            // The independent explicit-stop watchdog retains its right to
            // publish mode=3 even while the read-only audit is running.
            for m in seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command") {
                assert!(case == "stop" && m["mode"] == 3, "{case}: {m:?}");
            }
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn arm_exit_drains_only_after_one_verified_request_then_rechecks_read_only() {
        for seq in [0, 32] {
            let (port, events, seen, server) = fake_bridge().await;
            let (hub, profile, id, epoch) = running_arm_exit(port).await;
            let req = DrainRequest::parse(&format!("ARM_STAGE|cleanup|DISABLE_PROOF 99 7 {seq} 1")).unwrap();
            let mut after_ack = 0;
            let verify = async {
                super::super::arm_exit::verify(&hub, id, epoch, &profile, Some("99"), ExitCheck::BeforeDrain(req)).await.unwrap();
                assert_eq!(hub.tasks.snapshot().unwrap().id, id);
                hub.tasks.controller_remote_completed(id);
                super::super::arm_exit::verify(&hub, id, epoch, &profile, Some("99"), ExitCheck::AfterDrain(req)).await.unwrap();
            };
            tokio::select! {
                _ = verify => (),
                _ = exit_feedback(&events, |_| {
                    if !seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command") {
                        return (seq, false);
                    }
                    after_ack += 1;
                    (123, after_ack >= 6)
                }) => unreachable!(),
            }
            assert!(after_ack > 6);
            let sent = seen.lock().unwrap();
            let commands: Vec<_> = sent.iter().filter(|m| m["op"] == "joint_command").collect();
            assert_eq!(commands.len(), 1);
            assert_eq!(commands[0]["mode"], 3);
            drop(sent);
            assert!(hub.tasks.controller_finish(id, true, ""));
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn arm_exit_rejects_wrong_drain_identity_and_completed_job() {
        for case in ["boot", "generation", "enabled", "completed", "missing"] {
            let (port, events, seen, server) = fake_bridge().await;
            let (hub, profile, id, epoch) = running_arm_exit(port).await;
            let req = DrainRequest::parse("ARM_STAGE|cleanup|DISABLE_PROOF 99 7 0 1").unwrap();
            let boot = (case != "missing").then_some("99");
            if case == "completed" { hub.tasks.controller_remote_completed(id); }
            tokio::select! {
                result = super::super::arm_exit::verify(&hub, id, epoch, &profile, boot, ExitCheck::BeforeDrain(req)) => assert!(result.is_err(), "{case}"),
                _ = exit_feedback(&events, |caps| {
                    match case {
                        "boot" => caps["boot_id"] = json!("100"),
                        "generation" => caps["control_epoch"] = json!(8),
                        "enabled" => caps["enabled_joint_mask"] = json!(1),
                        _ => {}
                    }
                    (0, false)
                }) => unreachable!(),
            }
            assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command"), "{case}");
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn arm_exit_after_reset_waits_for_verified_disable() {
        let (port, events, seen, server) = fake_bridge().await;
        let (hub, profile, id, epoch) = completed_arm_exit(port).await;
        let mut after_ack = 0;
        let result = tokio::select! {
            result = super::super::arm_exit::verify(&hub, id, epoch, &profile, None, ExitCheck::Final) => result,
            _ = exit_feedback(&events, |_| {
                if !seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command") {
                    return (0, false);
                }
                after_ack += 1;
                (123, after_ack >= 6)
            }) => unreachable!(),
        };
        result.unwrap();
        assert!(after_ack >= 6, "publish ACK and zero mask cannot prove output off");
        let sent = seen.lock().unwrap();
        let commands: Vec<_> = sent.iter().filter(|m| m["op"] == "joint_command").collect();
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0]["mode"], 3);
        drop(sent);
        assert!(hub.tasks.controller_finish(id, true, ""), "internal DISABLE must not cancel its own task");
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn arm_exit_reuses_existing_verified_disable() {
        let (port, events, seen, server) = fake_bridge().await;
        let (hub, profile, id, epoch) = completed_arm_exit(port).await;
        tokio::select! {
            result = super::super::arm_exit::verify(&hub, id, epoch, &profile, None, ExitCheck::Final) => result.unwrap(),
            _ = exit_feedback(&events, |_| (42, true)) => unreachable!(),
        }
        assert!(!seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command"));
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn arm_exit_missing_proof_keeps_reservation() {
        let (port, events, seen, server) = fake_bridge().await;
        let (hub, profile, id, epoch) = completed_arm_exit(port).await;
        let result = tokio::select! {
            result = super::super::arm_exit::verify(&hub, id, epoch, &profile, None, ExitCheck::Final) => result,
            _ = exit_feedback(&events, |_| (0, false)) => unreachable!(),
            _ = tokio::time::sleep(Duration::from_secs(6)) => panic!("unbounded stop verification"),
        };
        let reason = result.unwrap_err();
        assert!(!hub.tasks.controller_finish(id, false, &reason));
        assert_eq!(hub.tasks.snapshot().unwrap().id, id);
        assert_eq!(seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command").count(), 1);
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn arm_exit_cannot_use_a_new_boot_or_a_new_drive_session() {
        for reboot in [true, false] {
            let (port, events, seen, server) = fake_bridge().await;
            let (hub, profile, id, epoch) = completed_arm_exit(port).await;
            let result = tokio::select! {
                result = super::super::arm_exit::verify(&hub, id, epoch, &profile, Some("99"), ExitCheck::Final) => result,
                _ = exit_feedback(&events, |caps| {
                    if !seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command") {
                        return (0, false);
                    }
                    if reboot { caps["boot_id"] = json!("100"); }
                    else { caps["control_epoch"] = json!(8); }
                    (123, true)
                }) => unreachable!(),
            };
            assert!(result.unwrap_err().contains(if reboot { "重启" } else { "控制会话" }));
            assert_eq!(seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command").count(), 1);
            hub.close();
            server.abort();
        }
    }

    #[tokio::test]
    async fn arm_exit_does_not_write_to_reconnected_bridge() {
        let (port, _events, seen, server) = fake_bridge().await;
        let (hub, profile, id, epoch) = completed_arm_exit(port).await;
        hub.close();
        server.await.unwrap();
        let (new_port, events, next_seen, next_server) = fake_bridge().await;
        hub.connect(new_port).await.unwrap();
        seed_idle_activity(&hub).await;
        let (page, _) = hub.attach("page-control").unwrap();
        assert_ne!(epoch, page.epoch);
        tokio::select! {
            result = super::super::arm_exit::verify(&hub, id, epoch, &profile, None, ExitCheck::Final) => assert!(result.is_err()),
            _ = exit_feedback(&events, |_| (0, false)) => unreachable!(),
        }
        for trace in [&seen, &next_seen] {
            assert!(!trace.lock().unwrap().iter().any(|m| m["op"] == "joint_command"));
        }
        assert_eq!(hub.tasks.snapshot().unwrap().id, id);
        hub.close();
        next_server.abort();
    }

    #[tokio::test]
    async fn journal_contention_never_holds_core_or_delays_disable() {
        use super::super::bag_operation::Kind;
        use std::sync::mpsc as channel;
        let (port, _events, seen, server) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        let profile = offline_profile("fixture");
        let request: crate::ConnectionProfile = serde_json::from_value(profile.clone()).unwrap();
        hub.set_profile(profile); hub.connect(port).await.unwrap();
        let (page, _) = hub.attach("page-motion").unwrap();
        hub.attach("page-collection").unwrap();
        let owner = hub.collection_owner("page-collection", &request).unwrap();
        // A writer owns the operation mutex. Exercise every Runtime path that
        // previously acquired Core before this potentially disk-bound lock.
        for operation in 0..4 {
            let (locked_tx, locked_rx) = channel::channel();
            let (release_tx, release_rx) = channel::channel();
            let writer_hub = hub.clone(); let writer_owner = owner.clone();
            let writer = std::thread::spawn(move || {
                let block = || -> Result<(), String> {
                    locked_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Err("fixture writer complete".into())
                };
                if operation < 2 { writer_hub.collection_operations.sending_validated(0, &writer_owner, block) }
                else { writer_hub.bag_operations.sending_validated(Kind::Record, 0, &writer_owner, block) }
            });
            locked_rx.recv_timeout(Duration::from_secs(1)).unwrap();
            let waiting_hub = hub.clone(); let waiting_owner = owner.clone(); let waiting_profile = request.clone();
            let (started_tx, started_rx) = channel::channel();
            let waiter = std::thread::spawn(move || {
                started_tx.send(()).unwrap();
                match operation {
                    0 => { let _ = waiting_hub.send_collection(&waiting_owner, 0, &waiting_profile); }
                    1 => { waiting_hub.finish_collection(0, &waiting_profile, waiting_owner.epoch, false); }
                    2 => { let _ = waiting_hub.begin_bag("page-motion", &waiting_profile, Kind::Record, true); }
                    _ => { let _ = waiting_hub.send_bag(&waiting_owner, 0, &waiting_profile, Kind::Record); }
                }
            });
            started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            let free = hub.core.try_lock().is_ok();
            // Always release the fixture before reporting a failure.
            if !free {
                release_tx.send(()).unwrap(); writer.join().unwrap().unwrap_err(); waiter.join().unwrap();
                panic!("operation {operation} held Core while waiting for journal I/O");
            }
            let response = hub.request("page-motion", &page, "test", json!({"op":"joint_command","mode":3}), Duration::from_secs(1)).await;
            release_tx.send(()).unwrap(); writer.join().unwrap().unwrap_err(); waiter.join().unwrap();
            response.unwrap();
        }
        assert_eq!(seen.lock().unwrap().iter().filter(|m| m["op"] == "joint_command" && m["mode"] == 3).count(), 4);
        hub.close(); server.abort();
    }

    #[tokio::test]
    async fn collection_admission_and_completion_bind_profile_page_and_current_epoch() {
        use super::super::collection_operation::{Action, Phase};
        let (port, _events, _seen, server) = fake_bridge().await; let hub = Runtime::default();
        let profile = json!({"host":"127.0.0.1","sshPort":1,"username":"fixture","identityFile":"", "localPort":port,"remotePort":8765,"rosDomainId":220,"rosSetupScript":"test/install/setup.bash","commandTopic":"/cmd","statusTopic":"/status","jointStateTopic":"/joints"});
        let request: crate::ConnectionProfile = serde_json::from_value(profile.clone()).unwrap();
        assert!(hub.collection_owner("page-collection", &request).is_err());
        hub.set_profile(profile.clone()); hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        assert!(hub.collection_owner("page-collection", &request).is_err());
        let (page, _) = hub.attach("page-collection").unwrap();
        let owner = hub.collection_owner("page-collection", &request).unwrap();
        assert!(hub.collection_owner("page-motion", &request).is_err());
        let mut other = request.clone(); other.ros_domain_id += 1;
        assert!(hub.collection_owner("page-collection", &other).is_err());
        let id = hub.collection_operations.begin(&hub.tasks, owner.clone(), profile, Action::Launch).unwrap();
        assert!(hub.send_collection(&owner, id, &other).is_err());
        hub.detach("page-collection", &page).await.unwrap(); hub.attach("page-collection").unwrap();
        assert!(hub.send_collection(&owner, id, &request).is_err());
        hub.collection_operations.rejected(id, "not sent");
        let owner = hub.collection_owner("page-collection", &request).unwrap();
        let id = hub.collection_operations.begin(&hub.tasks, owner.clone(), serde_json::to_value(&request).unwrap(), Action::StartEpisode).unwrap();
        hub.send_collection(&owner, id, &request).unwrap();
        assert!(!hub.finish_collection(id, &other, owner.epoch, true));
        assert!(!hub.finish_collection(id, &request, owner.epoch + 1, true));
        assert!(!hub.finish_collection(id + 1, &request, owner.epoch, true));
        assert!(hub.finish_collection(id, &request, owner.epoch, true));
        assert_eq!(hub.collection_operations.snapshot().unwrap().phase, Phase::Recording);
        hub.close(); assert!(!hub.finish_collection(id, &request, owner.epoch, false));
        assert!(hub.tasks.migration("page-collection").is_err()); server.abort();
    }

    #[tokio::test]
    async fn bag_admission_and_send_require_current_connection_profile_and_exact_page_incarnation() {
        use super::super::bag_operation::{Kind,Phase};
        let (port,_events,_seen,server)=fake_bridge().await;let hub=Runtime::default();
        let profile=json!({"host":"127.0.0.1","sshPort":1,"username":"fixture","identityFile":"", "localPort":port,"remotePort":8765,"rosDomainId":220,"rosSetupScript":"test/install/setup.bash","commandTopic":"/cmd","statusTopic":"/status","jointStateTopic":"/joints"});
        let request:crate::ConnectionProfile=serde_json::from_value(profile.clone()).unwrap();
        assert!(hub.begin_bag("page-motion",&request,Kind::Record,true).is_err());
        hub.set_profile(profile);hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        assert!(hub.begin_bag("page-motion",&request,Kind::Record,true).is_err());
        let (page,_)=hub.attach("page-motion").unwrap();let mut other=request.clone();other.ros_domain_id+=1;
        assert!(hub.begin_bag("page-motion",&other,Kind::Record,true).is_err());
        let (id,owner)=hub.begin_bag("page-motion",&request,Kind::Record,true).unwrap();
        assert!(hub.send_bag(&owner,id,&other,Kind::Record).is_err());
        hub.detach("page-motion",&page).await.unwrap();let (replacement,_)=hub.attach("page-motion").unwrap();
        assert_ne!(page.window,replacement.window);
        assert!(hub.send_bag(&owner,id,&request,Kind::Record).is_err());
        hub.bag_operations.update(Kind::Record,id,Phase::Failed,"not submitted",true);
        assert!(hub.tasks.migration("page-motion").is_ok());hub.close();server.abort();
    }

    #[tokio::test]
    async fn controller_admission_requires_attached_owner_and_exact_shared_profile_and_epoch() {
        let (port, _events, _seen, server)=fake_bridge().await;
        let hub=Runtime::default();
        let profile=json!({"host":"127.0.0.1","sshPort":1,"username":"fixture","identityFile":"", "localPort":port,
            "remotePort":8765,"rosDomainId":220,"rosSetupScript":"test/install/setup.bash", "commandTopic":"/cmd","statusTopic":"/status","jointStateTopic":"/joints"});
        let request:crate::ConnectionProfile=serde_json::from_value(profile.clone()).unwrap();
        assert!(hub.begin_controller("page-motion",&request).is_err());
        hub.set_profile(profile.clone());hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        assert!(hub.begin_controller("page-motion",&request).is_err());
        let (motion,_)=hub.attach("page-motion").unwrap();
        let mut other=request.clone();other.ros_domain_id+=1;
        assert!(hub.begin_controller("page-motion",&other).is_err());
        let id=hub.begin_controller("page-motion",&request).unwrap();
        assert!(hub.send_controller("page-motion",motion.epoch+1,id,&request).is_err());
        assert!(hub.send_controller("page-motion",motion.epoch,id,&other).is_err());
        hub.detach("page-motion",&motion).await.unwrap();
        assert!(hub.send_controller("page-motion",motion.epoch,id,&request).is_err());
        assert!(hub.tasks.snapshot().is_none());
        hub.close();server.abort();
    }

    #[tokio::test]
    async fn arm_mode_admission_requires_attached_owner_and_exact_shared_profile_and_epoch() {
        let (port, _events, _seen, server)=fake_bridge().await;
        let hub=Runtime::default();
        let profile=json!({"host":"127.0.0.1","sshPort":1,"username":"fixture","identityFile":"", "localPort":port,
            "remotePort":8765,"rosDomainId":220,"rosSetupScript":"test/install/setup.bash", "commandTopic":"/cmd","statusTopic":"/status","jointStateTopic":"/joints"});
        let request:crate::ConnectionProfile=serde_json::from_value(profile.clone()).unwrap();
        assert!(hub.begin_arm_mode("page-motion",&request).is_err());
        hub.set_profile(profile.clone());hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        assert!(hub.begin_arm_mode("page-motion",&request).is_err());
        assert!(hub.begin_d435i("page-status",&request).is_err());
        let (status,_)=hub.attach("page-status").unwrap();
        let (motion,_)=hub.attach("page-motion").unwrap();
        let mut other=request.clone();other.ros_domain_id+=1;
        assert!(hub.begin_arm_mode("page-motion",&other).is_err());
        assert!(hub.begin_d435i("page-status",&other).is_err());
        let camera = hub.begin_d435i("page-status",&request).unwrap();
        assert!(hub.tasks.snapshot().is_none(), "camera must not create a controller task");
        assert!(hub.begin_d435i("page-status",&request).is_err());
        assert!(hub.tasks.migration("page-status").is_err());
        drop(camera);
        let id=hub.begin_arm_mode("page-motion",&request).unwrap();
        assert!(hub.begin_d435i("page-status",&request).is_err());
        hub.detach("page-status",&status).await.unwrap();
        assert!(hub.send_controller("page-motion",motion.epoch+1,id,&request).is_err());
        assert!(hub.send_controller("page-motion",motion.epoch,id,&other).is_err());
        hub.detach("page-motion",&motion).await.unwrap();
        assert!(hub.send_controller("page-motion",motion.epoch,id,&request).is_err());
        assert!(hub.tasks.snapshot().is_none());
        hub.close();server.abort();
    }

    #[tokio::test]
    async fn routes_tcp_and_joint_errors_together_on_failed_motion() {
        let (port, events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let timeout = Duration::from_secs(2);
        hub.request(
            "page-motion", &motion, "test",
            json!({"op":"position_move", "command_id":"tcp-1"}), timeout,
        ).await.unwrap();
        let event = json!({
            "op":"position_motion", "command_id":"tcp-1", "motion_phase":"failed", "code":1,
            "tcp_arrival":{"position_error_m":0.01401, "orientation_error_rad":0.01917,
                "position_tolerance_m":0.005, "orientation_tolerance_rad":0.02},
            "arrival_errors":[{"joint_name":"joint3","unit":"rad","target":-0.6135,
                "actual":-0.5728,"position_error":0.0407,"position_tolerance":0.02,
                "velocity":0.0,"velocity_tolerance":0.03}]
        });
        events.send(event.clone()).unwrap();
        let packed = tokio::time::timeout(timeout, hub.next("page-motion", &motion))
            .await.unwrap().unwrap();
        let terminal = WireFrame::parse(Arc::from(&packed[17..]), false).unwrap();
        for key in ["op", "command_id", "motion_phase", "code", "tcp_arrival", "arrival_errors"] {
            assert_eq!(terminal.metadata[key], event[key], "missing or modified {key}");
        }
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn native_task_owner_controls_heartbeats_and_detach_waits_for_real_terminal() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let (main, _) = hub.attach("main").unwrap();
        let timeout = Duration::from_secs(1);
        hub.request(
            "page-motion",
            &motion,
            "test",
            json!({"op":"position_move","command_id":"motion-1"}),
            timeout,
        )
        .await
        .unwrap();
        assert!(hub.tasks.migration("page-motion").is_err());
        assert!(hub
            .request(
                "main",
                &main,
                "test",
                json!({"op":"position_motion_info"}),
                timeout
            )
            .await
            .is_ok());
        assert!(hub
            .request(
                "main",
                &main,
                "test",
                json!({"op":"joint_command","mode":1}),
                timeout
            )
            .await
            .is_err());
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|message| message["op"] == "position_motion_info"
                || message["op"] == "joint_command"));
        hub.request(
            "page-motion",
            &motion,
            "test",
            json!({"op":"position_motion_info"}),
            timeout,
        )
        .await
        .unwrap();
        hub.detach("page-motion", &motion).await.unwrap();
        tokio::time::timeout(timeout, async {
            loop {
                if seen
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|message| message["op"] == "position_cancel")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // ACK only means cancellation was requested, not that the arm stopped.
        assert!(hub.tasks.snapshot().is_some());
        events
            .send(json!({"op":"position_motion","command_id":"motion-1","motion_phase":"canceled"}))
            .unwrap();
        tokio::time::timeout(timeout, async {
            while hub.tasks.snapshot().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        hub.request(
            "main",
            &main,
            "test",
            json!({"op":"position_move","command_id":"motion-2"}),
            timeout,
        )
        .await
        .unwrap();
        hub.close();
        server.abort();
    }

    #[tokio::test]
    async fn controller_observer_invalidated_on_close_and_transport_loss() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap();
        let mut ticket = hub.controller_observer.ticket();
        server.abort();
        tokio::time::timeout(Duration::from_secs(2), ticket.changed()).await.unwrap().unwrap();
        assert_eq!(hub.context()["connected"], false);
        let ticket = hub.controller_observer.ticket();
        hub.close();
        assert!(ticket.has_changed().unwrap());
    }

    #[test]
    fn observation_callbacks_can_read_runtime_during_close_without_reentrant_core_lock() {
        let hub = Arc::new(Runtime::default());
        let weak = Arc::downgrade(&hub);
        hub.set_observation_changed(Arc::new(move || {
            assert_eq!(weak.upgrade().unwrap().context()["connected"], false);
        }));
        let (done, recv) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            hub.close();
            done.send(()).unwrap();
        });
        recv.recv_timeout(Duration::from_secs(2))
            .expect("close callback deadlocked");
    }

    #[tokio::test]
    async fn reconnect_recovers_only_retained_task_proof_and_routes_full_group_terminal() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        hub.request(
            "page-motion",
            &motion,
            "test",
            json!({"op":"position_group_start","command_id":"retained-motion"}),
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        hub.close();
        assert!(hub.tasks.snapshot().is_some());
        // A second robot may retain the same command ID; never query it to
        // release the first robot's reservation, even when its proof is valid.
        let (other_port, _other_events, other_seen, other_server) = fake_bridge().await;
        hub.connect_profile(other_port, offline_profile("other-fixture")).await.unwrap();
        seed_idle_activity(&hub).await;
        let (other_page, _) = hub.attach("page-motion").unwrap();
        hub.request("page-motion", &other_page, "disable", json!({"op":"joint_command","mode":3}), Duration::from_secs(1)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert!(hub.tasks.snapshot().is_some());
        assert!(hub.tasks.migration("page-motion").is_err());
        assert!(!other_seen.lock().unwrap().iter().any(|m| matches!(m["op"].as_str(),
            Some("position_task_status" | "position_motion_heartbeat" | "position_cancel"))));
        assert!(other_seen.lock().unwrap().iter().any(|m| m["op"] == "joint_command" && m["mode"] == 3));
        hub.close();
        other_server.await.unwrap();
        let (port, _events, seen, next_server) = fake_bridge().await;
        hub.connect_profile(port, offline_profile("fixture")).await.unwrap(); seed_idle_activity(&hub).await;
        let (observer, _) = hub.attach("page-monitor").unwrap();
        let packed = hub.next("page-monitor", &observer).await.unwrap();
        let terminal = WireFrame::parse(Arc::from(&packed[17..]), false).unwrap();
        assert_eq!(terminal.op(), "position_motion");
        assert_eq!(terminal.metadata["command_id"], "retained-motion");
        assert_eq!(terminal.metadata["group_id"], "retained-group");
        assert_eq!(terminal.metadata["group_index"], 1);
        assert!(hub.tasks.snapshot().is_none());
        assert!(seen
            .lock()
            .unwrap()
            .iter()
            .any(|m| m["op"] == "position_task_status"));
        assert!(!seen.lock().unwrap().iter().any(|m| matches!(
            m["op"].as_str(),
            Some("position_motion_heartbeat" | "position_cancel")
        )));
        hub.close();
        server.await.unwrap();
        next_server.await.unwrap();
    }

    #[tokio::test]
    async fn nine_pages_read_one_motion_observation_and_transport_failure_notifies_without_deadlock(
    ) {
        let (port, _events, seen, server) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        hub.set_observation_changed(Arc::new(|| {}));
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let labels = [
            "page-motion",
            "page-status",
            "page-dashboard",
            "page-monitor",
            "page-collection",
            "page-handeye",
            "page-motor",
            "page-calibration",
            "page-gravity",
        ];
        let pages: Vec<_> = labels
            .iter()
            .map(|label| (*label, hub.attach(label).unwrap().0))
            .collect();
        // Wait for the application-owned query, without issuing a page refresh.
        tokio::time::timeout(Duration::from_secs(1), async {
            while !hub
                .observations
                .snapshot()
                .entries
                .contains_key(&super::super::observations::Source::Motion)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(25)).await;
        for (label, page) in &pages {
            let reply = hub
                .request(
                    label,
                    page,
                    "test",
                    json!({"op":"position_motion_info"}),
                    Duration::from_secs(1),
                )
                .await
                .unwrap();
            assert_eq!(reply.metadata["motion_log_session"], "fixture");
            assert!(reply.source_age_ms >= 20);
            let mut notified = false;
            for _ in 0..2 {
                let packed = hub.next(label, page).await.unwrap();
                let event = WireFrame::parse(Arc::from(&packed[17..]), packed[0] == 1).unwrap();
                if event.op() == "native_position_info_changed" {
                    notified = true;
                    break;
                }
            }
            assert!(notified);
        }
        let requests = seen.lock().unwrap().clone();
        assert_eq!(
            requests
                .iter()
                .filter(|m| m["op"] == "position_motion_observe")
                .count(),
            1
        );
        assert!(!requests.iter().any(|m| matches!(
            m["op"].as_str(),
            Some("position_motion_info" | "position_motion_heartbeat" | "visual_pick_status")
        )));
        server.abort();
        tokio::time::timeout(Duration::from_secs(1), async {
            while hub.context()["connected"] == true {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!hub.observations.snapshot().connected);
        hub.close();
    }

    #[tokio::test]
    async fn two_windows_share_subscription_and_closing_one_preserves_other() {
        let (port, events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        // Calling connect again does not create another socket.
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (main, _) = hub.attach("main").unwrap();
        let (handeye, _) = hub.attach("page-handeye").unwrap();
        assert!(hub.attach("malicious").is_err());
        assert!(hub
            .request(
                "main",
                &handeye,
                "rgb",
                json!({"op":"hello"}),
                Duration::from_secs(1)
            )
            .await
            .is_err());
        let subscribe =
            json!({"op":"subscribe", "topic":"/test/rgb", "type":"sensor_msgs/msg/Image"});
        for (label, client) in [("main", &main), ("page-handeye", &handeye)] {
            hub.request(
                label,
                client,
                "rgb",
                subscribe.clone(),
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        }
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|v| v["op"] == "subscribe")
                .count(),
            1
        );
        events
            .send(json!({"op":"topic_message", "topic":"/test/rgb", "data":7}))
            .unwrap();
        for (label, client) in [("main", &main), ("page-handeye", &handeye)] {
            let packed = hub.next(label, client).await.unwrap();
            assert_eq!(
                WireFrame::parse(Arc::from(&packed[17..]), packed[0] == 1)
                    .unwrap()
                    .metadata["data"],
                7
            );
        }
        hub.detach("main", &main).await.unwrap();
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|v| v["op"] == "unsubscribe")
                .count(),
            0
        );
        events
            .send(json!({"op":"topic_message", "topic":"/test/rgb", "data":8}))
            .unwrap();
        let packed = hub.next("page-handeye", &handeye).await.unwrap();
        assert_eq!(
            WireFrame::parse(Arc::from(&packed[17..]), false)
                .unwrap()
                .metadata["data"],
            8
        );
        hub.detach("page-handeye", &handeye).await.unwrap();
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|v| v["op"] == "unsubscribe")
                .count(),
            1
        );
        hub.close();
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn resource_reads_across_native_pages_use_one_upstream_binary_response() {
        let (port, _events, requests, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (motion, _) = hub.attach("page-motion").unwrap();
        let (topics, _) = hub.attach("page-dashboard").unwrap();
        let message =
            json!({"op":"resource", "uri":"package://robot/link.stl", "encoding":"binary"});
        let (first, second) = tokio::join!(
            hub.request(
                "page-motion",
                &motion,
                "model",
                message.clone(),
                Duration::from_secs(1)
            ),
            hub.request(
                "page-dashboard",
                &topics,
                "model",
                message.clone(),
                Duration::from_secs(1)
            ),
        );
        let first = first.unwrap();
        let second = second.unwrap();
        assert!(first.binary);
        assert!(Arc::ptr_eq(&first.bytes, &second.bytes));
        assert_eq!(&first.bytes[first.bytes.len() - 3..], &[7, 8, 9]);
        hub.detach("page-motion", &motion).await.unwrap();
        let later = hub
            .request(
                "page-dashboard",
                &topics,
                "model",
                message,
                Duration::from_secs(1),
            )
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&later.bytes, &first.bytes));
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|message| message["op"] == "resource")
                .count(),
            1
        );
        hub.close();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn close_wakes_pending_pull_and_old_attachment_cannot_access_new_connection() {
        let (port, _events, _seen, server) = fake_bridge().await;
        let hub = Arc::new(Runtime::default());
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (old, _) = hub.attach("main").unwrap();
        let pulling_hub = hub.clone();
        let token = old.clone();
        let pull = tokio::spawn(async move { pulling_hub.next("main", &token).await });
        loop {
            if hub.core.lock().unwrap().clients[&old.window]
                .pulling
                .load(Ordering::Acquire)
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(hub.next("main", &old).await.unwrap_err().contains("在途"));
        hub.close();
        assert!(pull.await.unwrap().is_err());
        let (port, _events2, _seen2, next_server) = fake_bridge().await;
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (new, _) = hub.attach("main").unwrap();
        assert_ne!(new.epoch, old.epoch);
        assert!(hub.next("main", &old).await.is_err());
        assert!(hub
            .request(
                "main",
                &old,
                "rgb",
                json!({"op":"hello"}),
                Duration::from_secs(1)
            )
            .await
            .is_err());
        hub.detach("main", &old).await.unwrap(); // late cleanup cannot remove new window
        assert!(hub
            .request(
                "main",
                &new,
                "rgb",
                json!({"op":"hello"}),
                Duration::from_secs(1)
            )
            .await
            .is_ok());
        hub.close();
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), next_server)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn packed_binary_retains_age_without_base64_or_payload_conversion() {
        let bytes = pack(true, 321, 1000, &[0, 255, 1]);
        assert_eq!(bytes[0], 1);
        assert_eq!(u64::from_le_bytes(bytes[1..9].try_into().unwrap()), 321);
        assert_eq!(u64::from_le_bytes(bytes[9..17].try_into().unwrap()), 1000);
        assert_eq!(&bytes[17..], &[0, 255, 1]);
    }

    #[tokio::test]
    async fn transient_local_model_before_ack_is_replayed_to_later_window_without_resubscription() {
        let (port, _events, seen, server) = fake_bridge().await;
        let hub = Runtime::default();
        hub.connect(port).await.unwrap(); seed_idle_activity(&hub).await;
        let (main, _) = hub.attach("main").unwrap();
        let request =
            json!({"op":"subscribe", "topic":"/robot_description", "type":"std_msgs/msg/String"});
        hub.request(
            "main",
            &main,
            "model",
            request.clone(),
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        let first = hub.next("main", &main).await.unwrap();
        assert_eq!(
            WireFrame::parse(Arc::from(&first[17..]), false)
                .unwrap()
                .metadata["data"],
            "<robot name='fixture'/>"
        );
        let (motion, _) = hub.attach("page-motion").unwrap();
        hub.request(
            "page-motion",
            &motion,
            "model",
            request,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        let second = hub.next("page-motion", &motion).await.unwrap();
        assert_eq!(
            WireFrame::parse(Arc::from(&second[17..]), false)
                .unwrap()
                .metadata["data"],
            "<robot name='fixture'/>"
        );
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .filter(|v| v["op"] == "subscribe")
                .count(),
            1
        );
        hub.close();
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
    }
}

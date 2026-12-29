mod terminal;
mod notifications;
mod handeye;
mod handeye_auto;
mod session;
use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::process::{Child, Command};
use tokio::time::{sleep, Duration};

mod data_collection;
mod control_logs;
mod positions;
mod motion_groups;
mod arm_workflow;
mod trajectory_drive;
mod controller_manager;
mod node_runtime;
mod observation_ssh;
use observation_ssh::ReadOnlySsh;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionProfile {
    host: String,
    ssh_port: u16,
    username: String,
    identity_file: String,
    local_port: u16,
    remote_port: u16,
    ros_domain_id: u16,
    ros_setup_script: String,
    #[serde(default)]
    bridge_auto_start: Option<bool>,
    joint_state_topic: String,
    command_topic: String,
    status_topic: String,
}

#[derive(Default)]
struct SessionState {
    tunnel: Mutex<Option<Child>>,
    local_port: Mutex<Option<u16>>,
}

impl SessionState {
    fn close_on_exit(&self) {
        // Tauri process exit need not drop managed state or run another async
        // task. Signal only the child we own before the event loop terminates.
        *self.local_port.lock().unwrap_or_else(|error| error.into_inner()) = None;
        let child = self.tunnel.lock().unwrap_or_else(|error| error.into_inner()).take();
        if let Some(mut child) = child { let _ = child.start_kill(); }
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentServiceStatus {
    load_state: String,
    active_state: String,
    sub_state: String,
    result: String,
    main_pid: u32,
    unit_file_state: String,
    description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ControllerInfo {
    name: String,
    type_name: String,
    state: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RosControlStatus {
    manager: String,
    available: bool,
    controllers: Vec<ControllerInfo>,
    message: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct RosbagStatus {
    receipt: Option<session::bag_receipt::Receipt>,
    recording: bool,
    pid: u32,
    output_path: String,
    message: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct RosbagPlayStatus {
    receipt: Option<session::bag_receipt::Receipt>,
    playing: bool,
    pid: u32,
    bag_path: String,
    message: String,
}


#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsbProbeStatus {
    mcu_present: bool,
    mcu_vid_pid: String,
    serial_path: Option<String>,
    realsense_present: bool,
    realsense_lines: Vec<String>,
    raw_lsusb: String,
    error: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArmModeStatus {
    mode: String,
    teleop_running: bool,
    trajectory_running: bool,
    teaching_running: bool,
    realsense_running: bool,
    teleop_pid: u32,
    trajectory_pid: u32,
    teaching_pid: u32,
    realsense_pid: u32,
    /// Whether the Desk teleop script owns ros2_control (child launch or log).
    /// `None` means unknown while the process is alive (Start VLA must refuse).
    teleop_owns_ros2_control: Option<bool>,
    /// Whether the Desk trajectory script owns ros2_control.
    trajectory_owns_ros2_control: Option<bool>,
    message: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteActionResult {
    ok: bool,
    exit_code: i32,
    message: String,
    detail: String,
}


fn ssh_target(profile: &ConnectionProfile) -> String {
    if profile.username.trim().is_empty() {
        profile.host.clone()
    } else {
        format!("{}@{}", profile.username, profile.host)
    }
}

/// Accepts an absolute path or a path relative to the remote user's home
/// (SSH commands start in `$HOME`). Only `[A-Za-z0-9._-/]` are allowed;
/// `~`, empty, `.`/`..` segments and segments starting with `-` are rejected.
fn is_safe_setup_script(path: &str) -> bool {
    if path.is_empty() || path.len() > 4096 {
        return false;
    }
    if !path
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || "/._-".contains(character))
    {
        return false;
    }
    let body = path.strip_prefix('/').unwrap_or(path);
    !body.is_empty()
        && body.split('/').all(|segment| {
            !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('-')
        })
}

fn valid_topic(topic: &str) -> bool {
    topic.starts_with('/')
        && topic.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '/'
        })
}

fn valid_controller_name(name: &str) -> bool {
    let valid_start = name
        .chars()
        .next()
        .map(|character| character.is_ascii_alphabetic() || character == '_' || character == '/')
        .unwrap_or(false);
    !name.is_empty()
        && name.len() <= 255
        && valid_start
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '/'
        })
}

fn controller_action_flag(action: &str) -> Option<&'static str> {
    match action {
        "activate" => Some("--activate"),
        "deactivate" => Some("--deactivate"),
        _ => None,
    }
}

fn ros_transport_setup() -> &'static str {
    include_str!("ros_transport.sh")
}

fn controller_switch_command(
    profile: &ConnectionProfile,
    controller_name: &str,
    action: &str,
) -> Result<String, String> {
    let transport = ros_transport_setup();
    const MANAGER: &str = "/controller_manager";
    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    if !valid_controller_name(controller_name) {
        return Err("Controller 名称格式无效".into());
    }
    let flag = controller_action_flag(action).ok_or("不支持的 Controller 操作")?;
    Ok(format!(
        "bash -lc '{transport}source /opt/ros/humble/setup.bash; \
         if [ -f \"{}\" ]; then source \"{}\"; fi; \
         ROS_DOMAIN_ID={} timeout 10 ros2 control switch_controllers \
         {} {} --strict --spin-time 1 -c {} 2>&1'",
        profile.ros_setup_script,
        profile.ros_setup_script,
        profile.ros_domain_id,
        flag,
        controller_name,
        MANAGER
    ))
}

fn controllers_switch_command(
    profile: &ConnectionProfile,
    activate: &[String],
    deactivate: &[String],
) -> Result<String, String> {
    let transport = ros_transport_setup();
    const MANAGER: &str = "/controller_manager";
    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    if activate.is_empty() && deactivate.is_empty() {
        return Err("至少需要一个 activate 或 deactivate Controller".into());
    }
    for name in activate.iter().chain(deactivate.iter()) {
        if !valid_controller_name(name) {
            return Err(format!("Controller 名称格式无效：{name}"));
        }
    }
    let mut flags = String::new();
    if !activate.is_empty() {
        flags.push_str("--activate ");
        flags.push_str(&activate.join(" "));
    }
    if !deactivate.is_empty() {
        if !flags.is_empty() {
            flags.push(' ');
        }
        flags.push_str("--deactivate ");
        flags.push_str(&deactivate.join(" "));
    }
    Ok(format!(
        "bash -lc '{transport}source /opt/ros/humble/setup.bash; \
         if [ -f \"{}\" ]; then source \"{}\"; fi; \
         ROS_DOMAIN_ID={} timeout 10 ros2 control switch_controllers \
         {} --strict --spin-time 1 -c {} 2>&1'",
        profile.ros_setup_script,
        profile.ros_setup_script,
        profile.ros_domain_id,
        flags,
        MANAGER
    ))
}


fn validate_diagnostics_snapshot(path: &str, content: &str) -> Result<(), String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("诊断快照必须保存到绝对路径".into());
    }
    if path.extension().and_then(|value| value.to_str()) != Some("json") {
        return Err("诊断快照只支持 .json".into());
    }
    if content.is_empty() || content.len() > 5 * 1_048_576 {
        return Err("诊断快照内容为空或超过 5 MiB".into());
    }
    Ok(())
}

fn bag_remote_command(profile: &ConnectionProfile, kind: &str, action: &str, bag_path: &str) -> Result<String, String> {
    if !matches!(kind, "record" | "play") || !matches!(action, "status" | "start" | "stop") {
        return Err("Unsupported rosbag operation".into());
    }
    if !is_safe_setup_script(&profile.ros_setup_script) || (!bag_path.is_empty() && !is_safe_setup_script(bag_path))
        || (kind == "play" && action == "start" && bag_path.is_empty()) {
        return Err("Invalid rosbag setup or path".into());
    }
    let request = serde_json::json!({"kind":kind,"action":action,"setup":profile.ros_setup_script,
        "domain":profile.ros_domain_id,"path":bag_path,"transport":ros_transport_setup()});
    let quote = |word: &str| format!("'{}'", word.replace('\'', "'\\''"));
    let command = format!("python3 -c {} {}", quote(include_str!("bag_remote.py")), quote(&request.to_string()));
    if command.len() > 32768 {return Err("Rosbag helper request exceeds journal limit".into());}
    Ok(command)
}

fn rosbag_remote_command(profile: &ConnectionProfile, action: &str) -> Result<String, String> {
    bag_remote_command(profile, "record", action, "")
}

fn parse_rosbag_status(output: &str) -> Result<RosbagStatus, String> {
    let line = output
        .lines()
        .rev()
        .find(|line| {
            ["STARTED|", "RECORDING|", "STOPPED|", "IDLE|"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
        })
        .ok_or("无法解析 rosbag 状态")?;
    let mut fields = line.splitn(3, '|');
    let state = fields.next().unwrap_or_default();
    let pid = fields
        .next()
        .unwrap_or_default()
        .parse::<u32>()
        .unwrap_or_default();
    let output_path = fields.next().unwrap_or_default().to_string();
    let recording = matches!(state, "STARTED" | "RECORDING");
    Ok(RosbagStatus {
        receipt: session::bag_receipt::Receipt::output(output, session::bag_operation::Kind::Record, recording, pid, &output_path)?,
        recording,
        pid: if recording { pid } else { 0 },
        output_path,
        message: match state {
            "STARTED" => "rosbag 录制已开始",
            "RECORDING" => "rosbag 正在录制",
            "STOPPED" => "rosbag 录制已停止",
            _ => "rosbag 当前未录制",
        }
        .into(),
    })
}

fn rosbag_play_remote_command(profile: &ConnectionProfile, action: &str, bag_path: &str) -> Result<String, String> {
    bag_remote_command(profile, "play", action, bag_path)
}

fn parse_rosbag_play_status(output: &str) -> Result<RosbagPlayStatus, String> {
    let line = output
        .lines()
        .rev()
        .find(|line| {
            ["STARTED|", "PLAYING|", "STOPPED|", "IDLE|"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
        })
        .ok_or("无法解析 rosbag 回放状态")?;
    let mut fields = line.splitn(3, '|');
    let state = fields.next().unwrap_or_default();
    let pid = fields
        .next()
        .unwrap_or_default()
        .parse::<u32>()
        .unwrap_or_default();
    let bag_path = fields.next().unwrap_or_default().to_string();
    let playing = matches!(state, "STARTED" | "PLAYING");
    Ok(RosbagPlayStatus {
        receipt: session::bag_receipt::Receipt::output(output, session::bag_operation::Kind::Play, playing, pid, &bag_path)?,
        playing,
        pid: if playing { pid } else { 0 },
        bag_path,
        message: match state {
            "STARTED" => "rosbag 回放已开始",
            "PLAYING" => "rosbag 正在回放",
            "STOPPED" => "rosbag 回放已停止",
            _ => "rosbag 当前未回放",
        }
        .into(),
    })
}

fn parse_agent_status(output: &str) -> AgentServiceStatus {
    let mut status = AgentServiceStatus::default();
    for line in output.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key {
            "LoadState" => status.load_state = value.into(),
            "ActiveState" => status.active_state = value.into(),
            "SubState" => status.sub_state = value.into(),
            "Result" => status.result = value.into(),
            "MainPID" => status.main_pid = value.parse().unwrap_or_default(),
            "UnitFileState" => status.unit_file_state = value.into(),
            "Description" => status.description = value.into(),
            _ => {}
        }
    }
    status
}

fn strip_ansi(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(character) = chars.next() {
        if character == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for code in chars.by_ref() {
                if code.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            result.push(character);
        }
    }
    result
}

fn parse_controllers(output: &str) -> Vec<ControllerInfo> {
    strip_ansi(output)
        .lines()
        .filter_map(|line| {
            let columns: Vec<_> = line.split_whitespace().collect();
            if columns.len() < 3 || columns[0].starts_with('[') {
                return None;
            }
            Some(ControllerInfo {
                name: columns[0].into(),
                type_name: columns[1..columns.len() - 1].join(" "),
                state: columns[columns.len() - 1].to_ascii_lowercase(),
            })
        })
        .collect()
}

fn ros_control_error(output: &str) -> String {
    if output.contains("Could not contact service") || output.contains("waiting for service") {
        "controller_manager 服务不可用或查询超时".into()
    } else {
        output
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .map(|line| strip_ansi(line.trim()))
            .unwrap_or_else(|| "ROS Control 查询失败".into())
    }
}

fn probe_local_port(port: u16) -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .map_err(|error| format!("无法分配本地隧道端口：{error}"))?;
    let assigned = listener
        .local_addr()
        .map_err(|error| format!("无法读取本地隧道端口：{error}"))?
        .port();
    drop(listener);
    Ok(assigned)
}

fn choose_local_port_with<F>(preferred: u16, mut probe: F) -> Result<u16, String>
where
    F: FnMut(u16) -> Result<u16, String>,
{
    match probe(preferred) {
        Ok(_) => Ok(preferred),
        Err(_) => probe(0),
    }
}


const MCU_VID_PID: &str = "0483:5740";
const AGENT_SERVICE: &str = "micro-ros-agent-stm32h723.service";

fn usb_probe_remote_command() -> String {
    "bash -lc 'lsusb 2>&1; echo __USB_SEP__; \
     ls -1 /dev/serial/by-id/ 2>/dev/null || true; echo __BYID_SEP__; \
     ls -1 /dev/ttyACM* 2>/dev/null || true'".into()
}

fn parse_usb_probe(output: &str) -> UsbProbeStatus {
    let mut parts = output.split("__USB_SEP__");
    let lsusb = parts.next().unwrap_or("").trim().to_string();
    let rest = parts.next().unwrap_or("");
    let mut byid_parts = rest.split("__BYID_SEP__");
    let byid = byid_parts.next().unwrap_or("").trim().to_string();
    let ttyacm = byid_parts.next().unwrap_or("").trim().to_string();

    let mcu_present = lsusb.to_ascii_lowercase().contains("0483:5740");
    let mut realsense_lines = Vec::new();
    for line in lsusb.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.split_whitespace().any(|field| field == "8086:0b3a") {
            realsense_lines.push(line.trim().to_string());
        }
    }
    let realsense_present = !realsense_lines.is_empty();

    let mut serial_path = None;
    for line in byid.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.contains("stm") || lower.contains("cdc") || lower.contains("0483") {
            serial_path = Some(format!("/dev/serial/by-id/{name}"));
            break;
        }
    }
    if serial_path.is_none() {
        if let Some(name) = byid.lines().map(str::trim).find(|line| !line.is_empty()) {
            serial_path = Some(format!("/dev/serial/by-id/{name}"));
        }
    }
    if serial_path.is_none() {
        if let Some(path) = ttyacm
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("/dev/ttyACM"))
        {
            serial_path = Some(path.to_string());
        }
    }

    let raw_snippet = lsusb.lines().take(8).collect::<Vec<_>>().join("\n");

    UsbProbeStatus {
        mcu_present,
        mcu_vid_pid: if mcu_present {
            MCU_VID_PID.into()
        } else {
            String::new()
        },
        serial_path: if mcu_present { serial_path } else { None },
        realsense_present,
        realsense_lines,
        raw_lsusb: raw_snippet,
        error: None,
    }
}

fn arm_mode_setup(profile: &ConnectionProfile) -> Result<String, String> {
    let transport = ros_transport_setup();
    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    let setup = format!(
        "{transport}source /opt/ros/humble/setup.bash 2>/dev/null || true; \
         setup_script=\"{setup_script}\"; \
         case \"$setup_script\" in /*) ;; *) setup_script=\"$HOME/$setup_script\";; esac; \
         ws=\"${{LEADER_FOLLOWER_WS:-}}\"; \
         if [ -z \"$ws\" ]; then \
           case \"$setup_script\" in */install/setup.bash) candidate=\"${{setup_script%/install/setup.bash}}\";; *) candidate=\"\";; esac; \
           if [ -n \"$candidate\" ] && [ -f \"$candidate/scripts/start_arm_teleop.sh\" ]; then ws=\"$candidate\"; \
           elif [ -f \"$HOME/Project/rebotarm-ros2-stack/scripts/start_arm_teleop.sh\" ]; then ws=\"$HOME/Project/rebotarm-ros2-stack\"; \
           elif [ -f \"$HOME/Project/leader_follower/scripts/start_arm_teleop.sh\" ]; then ws=\"$HOME/Project/leader_follower\"; \
           else ws=\"${{candidate:-$HOME/Project/rebotarm-ros2-stack}}\"; fi; \
         fi; \
         if [ -f \"$ws/install/setup.bash\" ]; then source \"$ws/install/setup.bash\"; \
         elif [ -f \"$setup_script\" ]; then source \"$setup_script\"; fi; \
         export LEADER_FOLLOWER_WS=\"$ws\" ROS_DOMAIN_ID={domain}; ",
        setup_script = profile.ros_setup_script,
        domain = profile.ros_domain_id,
    );
    Ok(setup)
}

fn arm_mode_preflight_remote_command(
    profile: &ConnectionProfile,
    mode: &str,
) -> Result<Option<String>, String> {
    if mode != "teaching" {
        return Ok(None);
    }
    let setup = arm_mode_setup(profile)?;
    let body = format!("{setup}{}", include_str!("teaching_preflight.sh"));
    Ok(Some(format!("bash -lc '{}'", body.replace('\'', "'\\''"))))
}

fn trajectory_drive_helper(request: trajectory_drive::Request, mode: &str) -> String {
    let script = include_str!("trajectory_drive_remote.py").replace('\'', "'\"'\"'");
    let preset = trajectory_drive::identification(mode);
    format!("trajectory_drive_manage() {{ arm_session_timeout 45 python3 -c '{script}' \"$1\" --drive {} --mask \"$arm_drive_mask\" --speed {} --identification {preset}; }};\n", request.mode.name(), request.speed_limit)
}

// One HardwareStatus probe (5s), the managed helper (45s), and ROS setup.
// Bound the remote process group as well as the local SSH client.
const TRAJECTORY_PREFLIGHT_REMOTE_SECONDS: u64 = 55;
const TRAJECTORY_PREFLIGHT_NATIVE_SECONDS: u64 = TRAJECTORY_PREFLIGHT_REMOTE_SECONDS + 15;

fn arm_mode_preflight_remote_command_with_drive(profile: &ConnectionProfile, mode: &str, drive: Option<trajectory_drive::Request>) -> Result<Option<String>, String> {
    let Some(request) = drive else { return arm_mode_preflight_remote_command(profile, mode); };
    request.validate(mode, true)?;
    let setup = arm_mode_setup(profile)?;
    let lifecycle = include_str!("arm_mode_lifecycle.sh");
    let helper = trajectory_drive_helper(request, mode);
    let transport = include_str!("trajectory_transport.sh");
    let body = format!("{transport}\n{setup}{lifecycle}\n{helper}\narm_trajectory_gripper trajectory || exit 1; arm_drive_mask=63; [[ \"$arm_gripper\" != true ]] || arm_drive_mask=127; trajectory_drive_manage preflight");
    Ok(Some(format!("timeout --kill-after=2 {TRAJECTORY_PREFLIGHT_REMOTE_SECONDS} bash -lc '{}'", body.replace('\'', "'\\''"))))
}

fn arm_mode_remote_command(profile: &ConnectionProfile, mode: &str) -> Result<String, String> {
    arm_mode_remote_command_with_drive(profile, mode, None)
}

fn arm_mode_remote_command_with_drive(profile: &ConnectionProfile, mode: &str, drive: Option<trajectory_drive::Request>) -> Result<String, String> {
    if let Some(request) = drive {
        request.validate(mode, true)?;
        if trajectory_drive::identification(mode) != "none" && profile.joint_state_topic != "/stm32/joint_states" {
            return Err("受管辨识需要 /stm32/joint_states 原始反馈".into());
        }
        if profile.command_topic != "/stm32/joint_commands" || profile.status_topic != "/stm32/status" {
            return Err("受管轨迹切换需要 /stm32 默认命令与硬件反馈 Topic".into());
        }
    }
    let setup = arm_mode_setup(profile)?;
    let teaching_preflight = include_str!("teaching_preflight.sh");
    let paths = "mkdir -p \"$HOME/.cache/robot-console\"; \
                 teleop_pid_file=\"$HOME/.cache/robot-console/arm-teleop.pid\"; \
                 traj_pid_file=\"$HOME/.cache/robot-console/arm-trajectory.pid\"; \
                 teaching_pid_file=\"$HOME/.cache/robot-console/arm-teaching.pid\"; \
                 rs_pid_file=\"$HOME/.cache/robot-console/arm-d435i.pid\"; ";
    let alive_fn = "alive_pid() { p=\"$1\"; marker=\"$2\"; case \"$p\" in *[!0-9]*|\"\") echo 0; return; esac; \
                    if kill -0 \"$p\" 2>/dev/null; then \
                      if [ -z \"$marker\" ] || ps -p \"$p\" -o args= | grep -Fq -- \"$marker\"; then echo 1; return; fi; \
                    fi; echo 0; }; ";
    let camera = camera_shell_quote(include_str!("d435i_camera.py"));
    let planner = include_str!("moveit_lifecycle.py").replace('\'', "'\"'\"'");
    let stop_fn = format!("{}\nmoveit_manage() {{ timeout 48 python3 -c '{planner}' \"$1\"; }};\n", include_str!("arm_mode_lifecycle.sh"));
    let status_body = format!(
        "{paths}{alive_fn}{stop_fn}\
         tpid=$(cat \"$teleop_pid_file\" 2>/dev/null || true); \
         jpid=$(cat \"$traj_pid_file\" 2>/dev/null || true); \
         rpid=0; if [ -f \"$rs_pid_file\" ]; then rpid=$(timeout 2 /usr/bin/python3 -c {camera} pid 2>/dev/null || echo 0); fi; \
         talive=$(alive_pid \"$tpid\" \"start_arm_teleop\"); \
         jalive=$(alive_pid \"$jpid\" \"\"); \
         ralive=0; \
         nodes=$(timeout 5 ros2 node list 2>/dev/null || true); \
         echo \"$nodes\" | grep -Fxq /cameras/external/d435i && ralive=1; \
         towns=0; jowns=0; \
         if [ \"$talive\" = 1 ]; then \
           if [ -n \"$tpid\" ] && [ \"$tpid\" != 0 ] && [ \"$(alive_pid \"$tpid\" \"start_arm_teleop\")\" = 1 ]; then \
             towns=$(owns_ros2 \"$tpid\" \"$HOME/.cache/robot-console/arm-teleop.log\" \"start_arm_teleop\"); \
           else towns=2; fi; \
         fi; \
         if [ \"$jalive\" = 1 ]; then \
           if [ -n \"$jpid\" ] && [ \"$jpid\" != 0 ] && [ \"$(alive_pid \"$jpid\" \"\")\" = 1 ]; then \
             jowns=$(owns_ros2 \"$jpid\" \"$HOME/.cache/robot-console/arm-trajectory.log\" \"\"); \
           else jowns=2; fi; \
         fi; \
         hpid=$(cat \"$teaching_pid_file\" 2>/dev/null || true); \
         halive=$(alive_pid \"$hpid\" \"--mode=teaching\"); \
         mode=idle; \
         if [ \"$talive\" = 1 ]; then mode=teleop; elif [ \"$jalive\" = 1 ]; then mode=trajectory; elif [ \"$halive\" = 1 ]; then mode=teaching; fi; \
         printf \"ARM|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\\n\" \"$mode\" \"$talive\" \"$jalive\" \"$ralive\" \
           \"${{tpid:-0}}\" \"${{jpid:-0}}\" \"${{rpid:-0}}\" \"$towns\" \"$jowns\" \"$halive\" \"${{hpid:-0}}\""
    );

    let drive_helpers = drive.map(|r| trajectory_drive_helper(r, mode)).unwrap_or_default();
    let body = match mode {
        "trajectory" | "gravity-id" | "gravity-pos-vel-id" | "friction-id" if drive.is_some() => {
            let preset = trajectory_drive::identification(mode);
            let launch_option = if preset == "none" { String::new() } else { format!(" --identification={preset}") };
            let handoff = if preset == "none" {
                format!("arm_switch_resident \"$route\" {} {} || exit 1;", drive.unwrap().mode.name(), drive.unwrap().speed_limit)
            } else {
                "echo '辨识模式要求完整重建，拒绝复用' >&2; exit 1;".to_owned()
            };
            // The existing direct friction route also reads the validated joint
            // model and limits from move_group. Only dedicated gravity is standalone.
            let planner = if !matches!(preset, "gravity" | "gravity_pos_vel") {
                "arm_progress planner \"启动 MoveIt 并核验规划服务\"; arm_start_planner || exit 1;"
            } else {
                "arm_progress verify \"核验辨识控制器与当前位置保持\";"
            };
            let request = drive.unwrap();
            let trajectory_profile = if request.mode == trajectory_drive::Mode::MIT { "trajectory_mit" } else { "trajectory_pos_vel" };
            let transport = include_str!("trajectory_transport.sh");
            format!(
                "{transport}\n{setup}{paths}{alive_fn}{stop_fn}{drive_helpers}\
                 arm_refuse_teaching_transition || exit 1; \
                 arm_trajectory_gripper trajectory || exit 1; \
                 arm_drive_mask=63; [[ \"$arm_gripper\" != true ]] || arm_drive_mask=127; \
                 trajectory_drive_manage preflight || exit 1; \
                 arm_progress safe-stop \"保持当前位置，核验静止后执行已确认的模式切换\"; \
                 route=$(trajectory_drive_manage prepare || exit 1) || exit 1; \
                 if [[ \"$route\" == cold ]]; then \
                 arm_prepared=1 arm_clean_environment disable || exit 1; \
                 moveit_manage stop || exit 1; \
                 arm_progress startup \"启动受管 Trajectory {drive_name}\"; \
                 arm_rotate_log \"$HOME/.cache/robot-console/arm-trajectory.log\" || exit 1; \
                 arm_trajectory_supervisor --profile={trajectory_profile}{launch_option} --pos-vel-speed={speed} --support-confirmed=true --gripper=\"$arm_gripper\" --clean=false \
                   >\"$HOME/.cache/robot-console/arm-trajectory.log\" 2>&1 </dev/null 9>&- & pid=$!; \
                 printf \"%s\\n\" \"$pid\" >\"$traj_pid_file\"; \
                 wait_arm_ready \"$pid\" \"$HOME/.cache/robot-console/arm-trajectory.log\" \"Controller self-check passed:\" managed || exit $?; \
                 else {handoff} fi; \
                 {planner} \
                 trajectory_drive_manage ready || exit 1; \
                 printf \"OK|%s|trajectory\\n\" \"$pid\"",
                drive_name = request.mode.name(), speed = request.speed_limit,
            )
        }
        "status" => format!("{setup}{status_body}"),
        "stop" | "disable-stop" | "force-exit" => format!(
            "{setup}{paths}{alive_fn}{stop_fn}\
             if [ \"{mode}\" = stop ]; then arm_refuse_teaching_transition || exit 1; arm_home_confirmed=1; fi; \
             arm_clean_environment {stop_service} || exit 1; \
             moveit_manage stop || exit 1; \
             printf \"OK|0|stopped\\n\"",
            stop_service = match mode {
                "force-exit" => "disable recover-reset",
                "disable-stop" => "disable",
                _ => "safe_stop",
            },
        ),
        "teleop" => format!(
            "{setup}{paths}{alive_fn}{stop_fn}\
             if [ ! -f \"$ws/scripts/start_arm_teleop.sh\" ]; then echo \"missing $ws/scripts/start_arm_teleop.sh\" >&2; exit 1; fi; \
             arm_refuse_teaching_transition || exit 1; \
             arm_clean_environment || exit 1; \
             moveit_manage stop || exit 1; \
             arm_progress startup \"启动 Teleop 与重力补偿控制器\"; \
             arm_rotate_log \"$HOME/.cache/robot-console/arm-teleop.log\" || exit 1; \
             setsid nohup bash \"$ws/scripts/start_arm_teleop.sh\" --position-controller=teleop --gravity=true --gripper=true --clean=false --start-leader=true \
               >\"$HOME/.cache/robot-console/arm-teleop.log\" 2>&1 </dev/null 9>&- & pid=$!; \
             printf \"%s\\n\" \"$pid\" >\"$teleop_pid_file\"; \
             wait_arm_ready \"$pid\" \"$HOME/.cache/robot-console/arm-teleop.log\" \"End-to-end self-check passed:\" || exit 1; \
             printf \"OK|%s|teleop\\n\" \"$pid\""
        ),
        "trajectory" | "vla" => format!(
            "{setup}{paths}{alive_fn}{stop_fn}\
             if [ ! -f \"$ws/scripts/start_arm_teleop.sh\" ]; then echo \"missing $ws/scripts/start_arm_teleop.sh\" >&2; exit 1; fi; \
             arm_refuse_teaching_transition || exit 1; \
             arm_clean_environment || exit 1; \
             moveit_manage stop || exit 1; \
             arm_trajectory_gripper \"{mode}\" || exit 1; \
             arm_progress startup \"启动 Trajectory 与重力补偿控制器\"; \
             arm_rotate_log \"$HOME/.cache/robot-console/arm-trajectory.log\" || exit 1; \
             setsid nohup bash \"$ws/scripts/start_arm_teleop.sh\" --position-controller=trajectory --gravity=true --gripper=\"$arm_gripper\" --clean=false \
               >\"$HOME/.cache/robot-console/arm-trajectory.log\" 2>&1 </dev/null 9>&- & pid=$!; \
             printf \"%s\\n\" \"$pid\" >\"$traj_pid_file\"; \
             wait_arm_ready \"$pid\" \"$HOME/.cache/robot-console/arm-trajectory.log\" \"Controller self-check passed:\" || exit 1; \
             if [ \"{mode}\" = \"vla\" ]; then arm_start_vla || exit 1; \
             else arm_progress planner \"启动 MoveIt 并核验规划服务\"; arm_start_planner || {{ echo \"MoveIt 未就绪；轨迹控制器命令流保留，可在位置页重试规划器\" >&2; exit 1; }}; fi; \
             printf \"OK|%s|{mode}\\n\" \"$pid\""
        ),
        "teaching" => format!(
            "{setup}{paths}{alive_fn}{stop_fn}\
             {teaching_preflight}\
             arm_refuse_teaching_transition || exit 1; \
             arm_clean_environment || exit 1; \
             moveit_manage stop || exit 1; \
             arm_progress startup \"启动六轴重力拖动与手动夹爪\"; \
             arm_rotate_log \"$HOME/.cache/robot-console/arm-teaching.log\" || exit 1; \
             setsid nohup bash \"$ws/scripts/start_arm_teleop.sh\" --mode=teaching --clean=false \
               >\"$HOME/.cache/robot-console/arm-teaching.log\" 2>&1 </dev/null 9>&- & pid=$!; \
             printf \"%s\\n\" \"$pid\" >\"$teaching_pid_file\"; \
             wait_arm_ready \"$pid\" \"$HOME/.cache/robot-console/arm-teaching.log\" \"Controller self-check passed:\" || exit 1; \
             arm_progress verify \"核验示教增益、重力与夹爪反馈\"; \
             timeout 15 ros2 run microros_stm32h723_bridge teaching_gripper.py check-manual || exit 1; \
             printf \"OK|%s|teaching\\n\" \"$pid\""
        ),
        "moveit" => format!(
            "{setup}{paths}{alive_fn}{stop_fn}\
             arm_progress planner \"检查轨迹控制器并启动 MoveIt\"; \
             arm_status || exit 1; \
             [ \"$arm_mode\" = 1 ] && [ \"$arm_fault\" = 0 ] || {{ echo \"请先启动无故障的 Trajectory 控制模式\" >&2; exit 1; }}; \
             controllers=$(timeout 10 ros2 control list_controllers) || exit 1; \
             echo \"$controllers\" | sed -E 's/\\x1B\\[[0-9;]*[mK]//g' | awk '$1 == \"arm_trajectory_controller\" && $3 == \"active\" {{found=1}} END {{exit !found}}' || {{ echo \"请先激活 arm_trajectory_controller\" >&2; exit 1; }}; \
             arm_start_planner || exit 1;"
        ),
        "realsense" => format!(
            "{setup}export PYTHONNOUSERSITE=1; timeout -k 2 40 /usr/bin/python3 -c {camera} start"
        ),
        _ => return Err("不支持的 arm mode 操作".into()),
    };
    let body = if mode == "status" {
        body
    } else {
        format!("mkdir -p \"$HOME/.cache/robot-console\"; exec 9>\"$HOME/.cache/robot-console/arm-mode.lock\"; flock -n 9 || {{ echo \"Another arm-mode operation is in progress\" >&2; exit 1; }}; {body}")
    };
    Ok(format!("bash -lc '{}'", body.replace('\'', "'\\''")))
}

fn parse_owns_flag(raw: Option<&str>, running: bool) -> Option<bool> {
    if !running {
        return Some(false);
    }
    match raw.unwrap_or("2") {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

fn parse_arm_mode_status(output: &str) -> Result<ArmModeStatus, String> {
    let line = output
        .lines()
        .rev()
        .find(|line| line.starts_with("ARM|"))
        .ok_or("无法解析 arm mode 状态")?;
    let fields: Vec<_> = line.trim_start_matches("ARM|").split('|').collect();
    if fields.len() < 7 {
        return Err("arm mode 状态字段不足".into());
    }
    let mode = fields[0].to_string();
    let teleop_running = fields[1] == "1";
    let trajectory_running = fields[2] == "1";
    let realsense_running = fields[3] == "1";
    let teleop_pid = fields[4].parse().unwrap_or_default();
    let trajectory_pid = fields[5].parse().unwrap_or_default();
    let realsense_pid = fields[6].parse().unwrap_or_default();
    let teleop_owns = parse_owns_flag(fields.get(7).copied(), teleop_running);
    let trajectory_owns = parse_owns_flag(fields.get(8).copied(), trajectory_running);
    Ok(ArmModeStatus {
        mode,
        teleop_running,
        trajectory_running,
        realsense_running,
        teaching_running: fields.get(9) == Some(&"1"),
        teaching_pid: if fields.get(9) == Some(&"1") { fields.get(10).and_then(|p| p.parse().ok()).unwrap_or(0) } else { 0 },
        teleop_pid: if teleop_running { teleop_pid } else { 0 },
        trajectory_pid: if trajectory_running {
            trajectory_pid
        } else {
            0
        },
        realsense_pid: if realsense_running { realsense_pid } else { 0 },
        teleop_owns_ros2_control: teleop_owns,
        trajectory_owns_ros2_control: trajectory_owns,
        message: "arm mode 状态已刷新".into(),
    })
}


fn restart_agent_remote_command() -> String {
    format!(
        "bash -lc 'systemctl restart {AGENT_SERVICE}; code=$?; \
         if [ $code -ne 0 ]; then \
           systemctl status {AGENT_SERVICE} --no-pager -l 2>&1 | tail -n 30; \
           journalctl -u {AGENT_SERVICE} -n 20 --no-pager 2>&1 | tail -n 20; \
           exit $code; \
         fi; \
         systemctl show {AGENT_SERVICE} --no-page --property=ActiveState,SubState,MainPID; \
         printf \"OK|0|restarted\\n\"'"
    )
}

fn stderr_tail(stderr: &str, stdout: &str) -> String {
    let combined = format!("{stdout}\n{stderr}");
    combined
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .rev()
        .take(12)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n")
}


fn choose_local_port(preferred: u16) -> Result<u16, String> {
    choose_local_port_with(preferred, probe_local_port)
}

fn ssh_base(profile: &ConnectionProfile) -> Command {
    let mut command = Command::new("ssh");
    command
        .arg("-p")
        .arg(profile.ssh_port.to_string())
        .arg("-o")
        .arg("ConnectTimeout=8")
        .arg("-o")
        .arg("ServerAliveInterval=10")
        .arg("-o")
        .arg("ServerAliveCountMax=3");
    if !profile.identity_file.trim().is_empty() {
        command.arg("-i").arg(&profile.identity_file);
    }
    command
}

#[tauri::command]
async fn check_ssh(profile: ConnectionProfile) -> Result<String, String> {
    let output = ssh_base(&profile)
        .arg("-o")
        .arg("BatchMode=yes")
        .arg(ssh_target(&profile))
        .arg("printf easy-debug-ready")
        .output()
        .await
        .map_err(|error| format!("无法启动 ssh：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "SSH 连接失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[tauri::command]
async fn check_micro_ros_agent(profile: ConnectionProfile) -> Result<AgentServiceStatus, String> {
    read_agent_status(&ReadOnlySsh::direct(profile)).await
}

async fn read_agent_status(ssh: &ReadOnlySsh) -> Result<AgentServiceStatus, String> {
    let output = ssh.output(format!(
            "systemctl show {AGENT_SERVICE} --no-page \
             --property=LoadState,ActiveState,SubState,Result,MainPID,UnitFileState,Description"
        ))
        .await
        .map_err(|error| format!("无法检查 micro-ROS Agent：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "systemd 状态检查失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }

    Ok(parse_agent_status(&String::from_utf8_lossy(&output.stdout)))
}

#[tauri::command]
async fn check_ros_controllers(profile: ConnectionProfile) -> Result<RosControlStatus, String> {
    let transport = ros_transport_setup();
    const MANAGER: &str = "/controller_manager";
    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    let remote = format!(
        "bash -lc '{transport}source /opt/ros/humble/setup.bash; \
         if [ -f \"{}\" ]; then source \"{}\"; fi; \
         ROS_DOMAIN_ID={} timeout 5 ros2 control list_controllers \
         --spin-time 1 -c {} 2>&1'",
        profile.ros_setup_script, profile.ros_setup_script, profile.ros_domain_id, MANAGER
    );
    let output = ssh_base(&profile)
        .arg("-o")
        .arg("BatchMode=yes")
        .arg(ssh_target(&profile))
        .arg(remote)
        .output()
        .await
        .map_err(|error| format!("无法查询 ROS Control：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}\n{stderr}");
    if !output.status.success() {
        return Ok(RosControlStatus {
            manager: MANAGER.into(),
            available: false,
            controllers: Vec::new(),
            message: ros_control_error(&combined),
        });
    }
    let controllers = parse_controllers(&stdout);
    let message = if controllers.is_empty() {
        "当前未加载 Controller".into()
    } else {
        String::new()
    };
    Ok(RosControlStatus {
        manager: MANAGER.into(),
        available: true,
        controllers,
        message,
    })
}

#[tauri::command]
async fn switch_ros_controller(
    app: AppHandle, window: tauri::Webview, hub: State<'_, session::runtime::Runtime>,
    profile: ConnectionProfile, controller_name: String, action: String,
) -> Result<String, String> {
    let remote = controller_switch_command(&profile, &controller_name, &action)?;
    let (activate, deactivate) = if action == "activate" { (vec![controller_name], vec![]) }
        else { (vec![], vec![controller_name]) };
    session::controller_task::start(app, window.label().into(), &hub, profile, activate, deactivate, remote).await
}

#[tauri::command]
async fn switch_ros_controllers(
    app: AppHandle, window: tauri::Webview, hub: State<'_, session::runtime::Runtime>,
    profile: ConnectionProfile, activate: Vec<String>, deactivate: Vec<String>,
) -> Result<String, String> {
    let remote = controllers_switch_command(&profile, &activate, &deactivate)?;
    session::controller_task::start(app, window.label().into(), &hub, profile, activate, deactivate, remote).await
}

fn validate_identification_samples(window: &str, path: &str, content: &str) -> Result<(), String> {
    let path = Path::new(path);
    if !matches!(window, "main" | "page-gravity") || !path.is_absolute()
        || path.extension().and_then(|s| s.to_str()) != Some("json")
    {
        return Err("仅允许辨识页向绝对路径导出 .json 样本".into());
    }
    if content.is_empty() || content.len() > 16 * 1_048_576 {
        return Err("辨识样本为空或超过 16 MiB".into());
    }
    #[derive(serde::Deserialize)]
    struct Samples {
        schema: String,
        joints: [String; 6],
        samples: Vec<serde::de::IgnoredAny>,
    }
    let data: Samples = serde_json::from_str(content).map_err(|_| "辨识样本 JSON 无效")?;
    if data.schema != "rebotarm.samples.v1" || !(1..=20_000).contains(&data.samples.len())
        || !data.joints.iter().enumerate().all(|(i, joint)| *joint == format!("joint{}", i + 1))
    {
        return Err("请导出六轴辨识样本，最多 20,000 帧".into());
    }
    Ok(())
}

#[tauri::command]
fn save_identification_samples(window: tauri::Webview, local_path: String, content: String) -> Result<(), String> {
    validate_identification_samples(window.label(), &local_path, &content)?;
    std::fs::write(&local_path, content).map_err(|error| format!("辨识样本保存失败，{error}"))
}

#[tauri::command]
fn save_diagnostics_snapshot(local_path: String, content: String) -> Result<(), String> {
    validate_diagnostics_snapshot(&local_path, &content)?;
    std::fs::write(&local_path, content).map_err(|error| format!("诊断快照保存失败：{error}"))
}

fn validate_motion_log(path: &str, content: &str) -> Result<(), String> {
    let path = Path::new(path);
    if !path.is_absolute() || path.extension().and_then(|value| value.to_str()) != Some("log") {
        return Err("规划日志必须保存到绝对路径的 .log 文件".into());
    }
    if content.is_empty() || content.len() > 32 * 1_048_576 {
        return Err("规划日志为空或超过 32 MiB".into());
    }
    Ok(())
}

#[tauri::command]
fn save_motion_log(local_path: String, content: String) -> Result<(), String> {
    validate_motion_log(&local_path, &content)?;
    std::fs::write(&local_path, content).map_err(|error| format!("规划日志保存失败：{error}"))
}

#[tauri::command]
async fn get_rosbag_status(profile: ConnectionProfile) -> Result<RosbagStatus, String> {
    read_bag_status(&ReadOnlySsh::direct(profile)).await
}

async fn read_bag_status(ssh: &ReadOnlySsh) -> Result<RosbagStatus, String> {
    let output = ssh.output(rosbag_remote_command(&ssh.profile, "status")?)
        .await
        .map_err(|error| format!("无法执行 rosbag 操作：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(format!(
            "rosbag 操作失败：{}",
            stderr
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("远端命令失败")
        ));
    }
    parse_rosbag_status(&stdout)
}

#[tauri::command]
async fn start_rosbag_recording(
    app:AppHandle,window:tauri::Webview,hub:State<'_,session::runtime::Runtime>,profile:ConnectionProfile,
)->Result<serde_json::Value,String> {
    let remote=rosbag_remote_command(&profile, "start")?;
    session::bag_operation::start(app,window.label().into(),&hub,profile,session::bag_operation::Kind::Record,true,String::new(),remote).await
}

#[tauri::command]
async fn stop_rosbag_recording(
    app:AppHandle,window:tauri::Webview,hub:State<'_,session::runtime::Runtime>,profile:ConnectionProfile,
)->Result<serde_json::Value,String> {
    let remote=rosbag_remote_command(&profile, "stop")?;
    session::bag_operation::start(app,window.label().into(),&hub,profile,session::bag_operation::Kind::Record,false,String::new(),remote).await
}

#[tauri::command]
async fn get_rosbag_play_status(profile: ConnectionProfile) -> Result<RosbagPlayStatus, String> {
    read_bag_play_status(&ReadOnlySsh::direct(profile)).await
}

async fn read_bag_play_status(ssh: &ReadOnlySsh) -> Result<RosbagPlayStatus, String> {
    let output = ssh.output(rosbag_play_remote_command(&ssh.profile, "status", "")?)
        .await
        .map_err(|error| format!("无法执行 rosbag 回放：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(format!(
            "rosbag 回放失败：{}",
            stderr
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("远端命令失败")
        ));
    }
    parse_rosbag_play_status(&stdout)
}

#[tauri::command]
async fn start_rosbag_playback(
    app:AppHandle,window:tauri::Webview,hub:State<'_,session::runtime::Runtime>,profile:ConnectionProfile, bag_path: String,
)->Result<serde_json::Value,String> {
    let remote=rosbag_play_remote_command(&profile, "start", &bag_path)?;
    session::bag_operation::start(app,window.label().into(),&hub,profile,session::bag_operation::Kind::Play,true,bag_path,remote).await
}

#[tauri::command]
async fn stop_rosbag_playback(
    app:AppHandle,window:tauri::Webview,hub:State<'_,session::runtime::Runtime>,profile:ConnectionProfile,
)->Result<serde_json::Value,String> {
    let remote=rosbag_play_remote_command(&profile, "stop", "")?;
    session::bag_operation::start(app,window.label().into(),&hub,profile,session::bag_operation::Kind::Play,false,String::new(),remote).await
}

#[tauri::command]
async fn start_session(
    profile: ConnectionProfile,
    state: State<'_, SessionState>,
    hub: State<'_, session::runtime::Runtime>,
) -> Result<u16, String> {
    let transport = ros_transport_setup();
    let quic = include_str!("quic_preview_bootstrap.sh");
    hub.close();
    stop_tunnel(&state).await;

    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    if !valid_topic(&profile.joint_state_topic)
        || !valid_topic(&profile.command_topic)
        || !valid_topic(&profile.status_topic)
    {
        return Err("ROS Topic 名称格式无效".into());
    }

    let remote = format!(
        "bash -lc '{transport}source /opt/ros/humble/setup.bash; \
         if [ -f \"{}\" ]; then source \"{}\"; fi; \
         source \"$HOME/easy_debug_bridge/install/setup.bash\"; \
         pkill -TERM -f \"^$HOME/easy_debug_bridge/install/easy_debug_bridge/lib/easy_debug_bridge/bridge_node \" \
           >/dev/null 2>&1 || true; \
         for attempt in 1 2 3 4 5 6 7 8 9 10; do \
           if ! ss -ltn | grep -q \":{} \"; then break; fi; sleep 0.1; \
         done; \
         if ss -ltn | grep -q \":{} \"; then echo \"Bridge 端口仍被占用\" >&2; exit 1; fi; \
         {quic}ROS_DOMAIN_ID={} nohup ros2 run easy_debug_bridge bridge_node --ros-args -p port:={} \
         -p joint_state_topic:={} -p command_topic:={} -p status_topic:={} \
         >/tmp/easy_debug_bridge.log 2>&1 </dev/null &'",
        profile.ros_setup_script,
        profile.ros_setup_script,
        profile.remote_port,
        profile.remote_port,
        profile.ros_domain_id,
        profile.remote_port,
        profile.joint_state_topic,
        profile.command_topic,
        profile.status_topic
    );
    if profile.bridge_auto_start != Some(false) {
        let started = ssh_base(&profile)
            .arg("-o")
            .arg("BatchMode=yes")
            .arg(ssh_target(&profile))
            .arg(remote)
            .output()
            .await
            .map_err(|error| format!("无法启动远端 Bridge：{error}"))?;
        if !started.status.success() {
            return Err(format!(
                "Bridge 启动失败：{}",
                String::from_utf8_lossy(&started.stderr).trim()
            ));
        }

    }

    let local_port = choose_local_port(profile.local_port)?;
    let forward = format!("127.0.0.1:{}:127.0.0.1:{}", local_port, profile.remote_port);
    let mut tunnel = ssh_base(&profile);
    tunnel
        .kill_on_drop(true)
        .arg("-N")
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ExitOnForwardFailure=yes")
        .arg("-L")
        .arg(forward)
        .arg(ssh_target(&profile))
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = tunnel
        .spawn()
        .map_err(|error| format!("无法建立 SSH 隧道：{error}"))?;
    sleep(Duration::from_millis(700)).await;
    if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
        let stderr = match child.stderr.take() {
            Some(stderr) => {
                use tokio::io::AsyncReadExt;
                let mut reader = stderr;
                let mut bytes = Vec::new();
                let _ = reader.read_to_end(&mut bytes).await;
                String::from_utf8_lossy(&bytes).into_owned()
            }
            None => String::new(),
        };
        return Err(format!("SSH 隧道提前退出（{status}）：{}", stderr.trim()));
    }
    *state.tunnel.lock().map_err(|_| "隧道状态锁异常")? = Some(child);
    *state.local_port.lock().map_err(|_| "隧道状态锁异常")? = Some(local_port);
    Ok(local_port)
}

async fn stop_tunnel(state: &State<'_, SessionState>) {
    if let Ok(mut port) = state.local_port.lock() { *port = None; }
    let child = state.tunnel.lock().ok().and_then(|mut guard| guard.take());
    if let Some(mut child) = child {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}


#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeployBridgeResult {
    ok: bool,
    log: String,
    message: String,
}

const BRIDGE_PACKAGE: &str = "bridge/easy_debug_bridge";

fn bridge_deployment_root(
    override_root: Option<PathBuf>,
    resources: Option<&Path>,
) -> Result<PathBuf, String> {
    // Never search the launch directory: a different checkout could deploy an older Bridge.
    let (root, hint) = match (override_root, resources) {
        (Some(path), _) if path.as_os_str().is_empty() => {
            return Err("REBOTARM_DEBUG_DESK_ROOT 不能为空".into());
        }
        (Some(path), _) => (path, "请检查 REBOTARM_DEBUG_DESK_ROOT"),
        (None, Some(dir)) => (dir.join("bridge-deploy"), "请重新安装完整的 Robot Console"),
        (None, None) => (PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."), "请检查开发仓库"),
    };
    let package = root.join(BRIDGE_PACKAGE);
    for required in [
        root.join("scripts/deploy-bridge.mjs"),
        package.join("package.xml"),
        package.join("CMakeLists.txt"),
        package.join("src/bridge_node.cpp"),
        package.join("include/easy_debug_bridge/bridge_build_id.hpp"),
    ] {
        if !required.is_file() {
            return Err(format!("Bridge 升级资源缺失（{}），{hint}", required.display()));
        }
    }
    root.canonicalize()
        .map_err(|e| format!("无法读取 Bridge 升级目录（{}）：{e}", root.display()))
}

fn deploy_bridge_args(profile: &ConnectionProfile) -> Result<Vec<String>, String> {
    if profile.bridge_auto_start == Some(false) {
        return Err("当前 Bridge 由外部管理，请通过 Docker 构建和重启入口升级".into());
    }
    if !valid_topic(&profile.joint_state_topic) || !valid_topic(&profile.command_topic) || !valid_topic(&profile.status_topic) {
        return Err("Bridge Topic 配置无效".into());
    }
    if !is_safe_setup_script(&profile.ros_setup_script) {
        return Err("ROS 环境脚本路径包含不允许的字符".into());
    }
    let host = ssh_target(profile);
    if host.trim().is_empty() || host.starts_with('-') {
        return Err("SSH 主机无效".into());
    }
    let mut args = vec![
        "scripts/deploy-bridge.mjs".into(),
        "--local-package".into(),
        BRIDGE_PACKAGE.into(),
        "--host".into(),
        host,
        "--port".into(),
        profile.remote_port.to_string(),
        "--ros-domain-id".into(),
        profile.ros_domain_id.to_string(),
        "--ros-setup".into(),
        profile.ros_setup_script.clone(),
        "--joint-state-topic".into(),
        profile.joint_state_topic.clone(),
        "--command-topic".into(),
        profile.command_topic.clone(),
        "--status-topic".into(),
        profile.status_topic.clone(),
        "--restart".into(),
    ];
    if profile.ssh_port != 0 {
        args.push("--ssh-port".into());
        args.push(profile.ssh_port.to_string());
    }
    if !profile.identity_file.trim().is_empty() {
        let identity = profile.identity_file.trim();
        if identity.starts_with('-')
            || identity.chars().any(|c| " \t\n;|&$`'\\\"<>()".contains(c))
        {
            return Err("私钥路径包含不允许的字符".into());
        }
        args.push("--identity-file".into());
        args.push(identity.to_string());
    }
    Ok(args)
}

#[tauri::command]
async fn deploy_bridge(
    app: AppHandle,
    profile: ConnectionProfile,
) -> Result<DeployBridgeResult, String> {
    let args = deploy_bridge_args(&profile)?;
    let override_root = std::env::var_os("REBOTARM_DEBUG_DESK_ROOT").map(PathBuf::from);
    let resources = if cfg!(debug_assertions) || override_root.is_some() {
        None
    } else {
        Some(
            app.path()
                .resource_dir()
                .map_err(|e| format!("无法定位应用资源目录：{e}"))?,
        )
    };
    let root = bridge_deployment_root(override_root, resources.as_deref())?;

    let _ = app.emit(
        "bridge-deploy-progress",
        format!("开始升级 Bridge（host={}）…", ssh_target(&profile)),
    );

    let runtime = node_runtime::deployment_node(&root)?;
    let _ = app.emit(
        "bridge-deploy-progress",
        format!("[runtime] Node: {}", runtime.program.display()),
    );
    let mut child = runtime
        .command(&root)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "无法启动 Node 部署脚本（{}）：{error}",
                runtime.program.display()
            )
        })?;

    use tokio::io::{AsyncBufReadExt, BufReader};

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app_out = app.clone();
    let out_task = tokio::spawn(async move {
        let mut lines = Vec::new();
        if let Some(stdout) = stdout {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = app_out.emit("bridge-deploy-progress", line.clone());
                lines.push(line);
            }
        }
        lines
    });
    let app_err = app.clone();
    let err_task = tokio::spawn(async move {
        let mut lines = Vec::new();
        if let Some(stderr) = stderr {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let _ = app_err.emit("bridge-deploy-progress", line.clone());
                lines.push(line);
            }
        }
        lines
    });

    let status = child
        .wait()
        .await
        .map_err(|error| format!("等待部署进程失败：{error}"))?;
    let out_lines = out_task.await.unwrap_or_default();
    let err_lines = err_task.await.unwrap_or_default();
    let mut log = String::new();
    if !out_lines.is_empty() {
        log.push_str(&out_lines.join("\n"));
    }
    if !err_lines.is_empty() {
        if !log.is_empty() {
            log.push('\n');
        }
        log.push_str(&err_lines.join("\n"));
    }

    if !status.success() {
        let detail = if log.trim().is_empty() {
            format!("exit {status}")
        } else {
            log.trim().to_string()
        };
        return Err(format!("Bridge 升级失败：{detail}"));
    }

    let _ = app.emit("bridge-deploy-progress", "Bridge 升级完成".to_string());
    Ok(DeployBridgeResult {
        ok: true,
        log,
        message: "Bridge 已同步、编译并重启".into(),
    })
}


#[tauri::command]
async fn probe_jetson_usb(profile: ConnectionProfile) -> Result<UsbProbeStatus, String> {
    read_usb_status(&ReadOnlySsh::direct(profile)).await
}

async fn read_usb_status(ssh: &ReadOnlySsh) -> Result<UsbProbeStatus, String> {
    let output = ssh.output(usb_probe_remote_command())
        .await
        .map_err(|error| format!("无法探测 Jetson USB：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() && stdout.trim().is_empty() {
        return Ok(UsbProbeStatus {
            mcu_present: false,
            mcu_vid_pid: String::new(),
            serial_path: None,
            realsense_present: false,
            realsense_lines: Vec::new(),
            raw_lsusb: String::new(),
            error: Some(format!(
                "SSH/lsusb 失败：{}",
                stderr_tail(&stderr, &stdout)
            )),
        });
    }
    Ok(parse_usb_probe(&stdout))
}

#[tauri::command]
async fn restart_micro_ros_agent(profile: ConnectionProfile) -> Result<RemoteActionResult, String> {
    let remote = restart_agent_remote_command();
    let output = ssh_base(&profile)
        .arg("-o")
        .arg("BatchMode=yes")
        .arg(ssh_target(&profile))
        .arg(remote)
        .output()
        .await
        .map_err(|error| format!("无法重启 micro-ROS Agent：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let exit_code = output.status.code().unwrap_or(1);
    if !output.status.success() {
        return Ok(RemoteActionResult {
            ok: false,
            exit_code,
            message: "micro-ROS Agent 重启失败".into(),
            detail: stderr_tail(&stderr, &stdout),
        });
    }
    Ok(RemoteActionResult {
        ok: true,
        exit_code: 0,
        message: "micro-ROS Agent 已重启".into(),
        detail: stderr_tail(&stderr, &stdout),
    })
}

fn camera_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[tauri::command]
async fn gemini_camera_action(profile: ConnectionProfile, action: String) -> Result<serde_json::Value, String> {
    if !matches!(action.as_str(), "check" | "start" | "start_preview" | "start_full") { return Err("Unknown camera action".into()); }
    let setup = arm_mode_setup(&profile)?;
    let script = include_str!("gemini_camera.py");
    let body = format!("{setup} export PYTHONNOUSERSITE=1; timeout 35 /usr/bin/python3 -c {} {}", camera_shell_quote(script), camera_shell_quote(&action));
    let remote = format!("bash -lc {}", camera_shell_quote(&body));
    let output = ssh_base(&profile).kill_on_drop(true).arg("-o").arg("BatchMode=yes")
        .arg(ssh_target(&profile)).arg(remote).output().await.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() { return Err(stderr_tail(&stderr, &stdout)); }
    stdout.lines().rev().find_map(|line| serde_json::from_str(line).ok()).ok_or_else(|| "Invalid camera status response".into())
}

#[tauri::command]
async fn probe_arm_mode(profile: ConnectionProfile) -> Result<ArmModeStatus, String> {
    read_arm_status(&ReadOnlySsh::direct(profile)).await
}

async fn read_arm_status(ssh: &ReadOnlySsh) -> Result<ArmModeStatus, String> {
    let output = ssh.output(arm_mode_remote_command(&ssh.profile, "status")?)
        .await
        .map_err(|error| format!("无法探测 arm mode：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(format!(
            "arm mode 探测失败：{}",
            stderr_tail(&stderr, &stdout)
        ));
    }
    parse_arm_mode_status(&stdout)
}

#[tauri::command]
async fn start_arm_mode(window: tauri::Webview, profile: ConnectionProfile, mode: String, support_confirmed: Option<bool>, trajectory_drive: Option<trajectory_drive::Request>,
    app: AppHandle, hub: State<'_, session::runtime::Runtime>,
    on_progress: tauri::ipc::Channel<arm_workflow::Progress>,
) -> Result<RemoteActionResult, String> {
    session::arm_operation::authorize(window.label())?;
    if matches!(mode.as_str(), "teaching" | "stop" | "disable-stop" | "force-exit") && support_confirmed != Some(true) {
        return Err("请先确认现场支撑机械臂，且夹爪释放无风险".into());
    }
    if mode == "force-exit" {
        if trajectory_drive.is_some() { return Err("强制退出不能携带启动参数".into()); }
        let remote = arm_mode_remote_command_with_drive(&profile, "force-exit", None)?;
        return session::arm_operation::force_exit(app, window.label().into(), &hub, profile, remote, on_progress).await;
    }
    if let Some(request) = trajectory_drive { request.validate(&mode, support_confirmed == Some(true))?; }
    let remote = arm_mode_remote_command_with_drive(&profile, &mode, trajectory_drive)?;
    if mode == "realsense" {
        // The arm-mode lock serializes remote changes, but a camera error
        // must never enter the controller journal or request a motor stop.
        let _camera = hub.begin_d435i(window.label(), &profile)?;
        let mut command = ssh_base(&profile);
        command.kill_on_drop(true).arg("-o").arg("BatchMode=yes")
            .arg(ssh_target(&profile)).arg(remote);
        let output = tokio::time::timeout(Duration::from_secs(55), command.output()).await
            .map_err(|_| "外置 D435i 操作等待超时，请刷新状态")?
            .map_err(|e| format!("外置 D435i SSH 失败：{e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !output.status.success() {
            if matches!(output.status.code(), Some(124 | 137)) {
                return Err("外置 D435i 启动超时，请查看 arm-d435i.log".into());
            }
            return Err(stderr_tail(&String::from_utf8_lossy(&output.stderr), &stdout));
        }
        if !stdout.lines().any(|line| line.starts_with("OK|") && line.ends_with("|realsense")) {
            return Err("外置 D435i 启动回执缺失，请刷新状态".into());
        }
        return Ok(RemoteActionResult {
            ok: true, exit_code: 0, message: "外置 D435i 已启动，已核验新鲜 RGB 和对齐深度".into(),
            detail: String::new(),
        });
    }
    if mode == "disable-stop" && hub.disable_finite_terminal(window.label(), &profile).await? {
        return Err("DISABLE 请求已受理；原控制操作已结束但恢复记录仍在清理。请核对新的输出关闭反馈；环境清理尚未执行".into());
    }
    if mode == "disable-stop" && hub.tasks.request_controller_disable(&serde_json::to_value(&profile).map_err(|e| e.to_string())?) {
        let _ = app.emit("native-tasks-changed", ());
        return Err("已请求关闭输出；正在等待当前控制切换结束及新的关闭反馈。控制环境清理尚未执行，请待共享任务结束后重试退出".into());
    }
    session::arm_operation::start(app, window.label().to_owned(), &hub, profile, mode, remote, trajectory_drive, on_progress).await

}


#[tauri::command]
async fn stop_session(state: State<'_, SessionState>, hub: State<'_, session::runtime::Runtime>) -> Result<(), String> {
    hub.close();
    stop_tunnel(&state).await;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SessionState::default())
        .manage(session::runtime::Runtime::default())
        .manage(session::workspace::Workspace::default())
        .manage(session::documents::Documents::default())
        .manage(control_logs::LogSessions::default())
        .manage(terminal::Terminal::default())
        .manage(notifications::Notifications::default())
        .on_page_load(|view, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started && !view.label().starts_with("notice-") {
                session::workspace::Workspace::page_loading(view);
            }
        });
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(|view| {
        if let Some(id)=view.label().strip_prefix("notice-").and_then(|id|id.parse().ok()) {notifications::remove(view.app_handle(),id);return;}
        session::workspace::Workspace::page_loading(view);
        // A custom termination handler replaces tauri-runtime-wry's default
        // reload handler. Keep that recovery after fencing the old document.
        if let Err(error) = view.reload() {
            eprintln!("重新加载退出的页面 {} 失败：{error}", view.label());
        }
    });
    builder
        .invoke_handler(tauri::generate_handler![
            gemini_camera_action,
            terminal::terminal_read, terminal::terminal_append, terminal::terminal_export,
            notifications::notification_show, notifications::notification_read, notifications::notification_presented, notifications::notification_close,
            session::documents::editor_document_read,
            session::documents::editor_document_commit,
            session::ipc::native_bridge_context,
            session::ipc::native_offline_profile,
            session::ipc::native_task_snapshot,
            session::ipc::native_trajectory_cancel,
            session::ipc::native_bag_operation_snapshot,
            session::ipc::native_collection_operation_snapshot,
            session::ipc::native_local_task_snapshot,
            session::ipc::native_local_task_touch,
            session::ipc::native_local_task_cancel,
            session::ipc::native_observation_snapshot,
            session::ipc::native_observation_refresh,
            session::ipc::native_observation_interval,
            session::workspace::workspace_snapshot,
            session::workspace::workspace_select,
            session::workspace::workspace_open_motion,
            session::workspace::workspace_detach,
            session::workspace::workspace_dock,
            session::workspace::workspace_bounds,
            session::workspace::workspace_cover,
            session::workspace::workspace_page_ready,
            session::workspace::workspace_show_main,
            session::workspace::workspace_recover,
            session::ipc::native_bridge_attach,
            session::ipc::native_bridge_detach,
            session::ipc::native_bridge_next,
            session::ipc::native_bridge_request,
            session::ipc::native_monitor_configure,
            session::ipc::native_monitor_history,
            check_ssh,
            control_logs::read_control_log,
            control_logs::download_control_log,
            data_collection::data_collection_action,
            check_micro_ros_agent,
            probe_jetson_usb,
            restart_micro_ros_agent,
            probe_arm_mode,
            start_arm_mode,
            controller_manager::controller_manager_snapshot,
            controller_manager::controller_manager_manage,
            check_ros_controllers,
            switch_ros_controller,
            switch_ros_controllers,
            handeye_auto::handeye_auto_open_report,
            handeye_auto::handeye_auto_prepare,
            handeye_auto::handeye_auto_run,
            handeye::handeye_capture,
            handeye::handeye_local,
            handeye::handeye_save,
            save_diagnostics_snapshot,
            save_identification_samples,
            save_motion_log,
            get_rosbag_status,
            start_rosbag_recording,
            stop_rosbag_recording,
            get_rosbag_play_status,
            start_rosbag_playback,
            stop_rosbag_playback,
            start_session,
            stop_session,
            deploy_bridge
        ])
        .setup(|app| {
            let local_task_handle = app.handle().clone();
            app.state::<session::runtime::Runtime>().local_tasks.set_changed(std::sync::Arc::new(move || {
                let _ = local_task_handle.emit("native-local-tasks-changed", ());
            }));
            let task_handle = app.handle().clone();
            app.state::<session::runtime::Runtime>().set_task_changed(std::sync::Arc::new(move || {
                let _ = task_handle.emit("native-tasks-changed", ());
            }));
            let observations_handle = app.handle().clone();
            app.state::<session::runtime::Runtime>().set_observation_changed(std::sync::Arc::new(move || {
                let _ = observations_handle.emit("native-observations-changed", ());
            }));
            let handle = app.handle().clone();
            app.state::<session::runtime::Runtime>()
                .set_changed(std::sync::Arc::new(move || {
                    let _ = handle.emit("native-session-changed", ());
                }));
            terminal::initialize(app.handle());
            notifications::initialize(app.handle());
            session::finite_recovery::initialize(app.handle());
            session::motor_recovery::initialize(app.handle());
            session::leased_recovery::initialize(app.handle());
            session::bag_operation::initialize(app.handle());
            session::collection_operation::initialize(app.handle());
            session::workspace::Workspace::initialize(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            session::workspace::Workspace::window_event(window.app_handle(), window, event)
        })
        .build(tauri::generate_context!())
        .expect("failed to build Robot Console")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = app.state::<session::workspace::Workspace>().show_main(&app).await {
                        let _ = app.emit("workspace-error", error);
                    }
                });
            }
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<session::workspace::Workspace>().flush();
                app.state::<session::runtime::Runtime>().close();
                app.state::<SessionState>().close_on_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn process_exit_stops_only_the_owned_tunnel_without_async_cleanup() {
        use tokio::io::AsyncReadExt;
        // Disable kill_on_drop here so EOF proves the synchronous exit signal.
        let mut child = Command::new("sh").args(["-c", "exec sleep 30"])
            .stderr(Stdio::piped()).kill_on_drop(false).spawn().unwrap();
        let mut pipe = child.stderr.take().unwrap();
        let mut other = Command::new("sleep").arg("30").kill_on_drop(true).spawn().unwrap();
        let state = SessionState { tunnel: Mutex::new(Some(child)), local_port: Mutex::new(Some(18765)) };
        state.close_on_exit();
        state.close_on_exit(); // Exit cleanup is idempotent.
        assert!(state.tunnel.lock().unwrap().is_none());
        assert!(state.local_port.lock().unwrap().is_none());
        tokio::time::timeout(Duration::from_secs(2), pipe.read_to_end(&mut Vec::new())).await.unwrap().unwrap();
        assert!(other.try_wait().unwrap().is_none(), "unrelated children must survive");
        other.kill().await.unwrap(); other.wait().await.unwrap();
    }

    pub(super) fn profile(username: &str) -> ConnectionProfile {
        ConnectionProfile {
            host: "jetson".into(),
            ssh_port: 22,
            username: username.into(),
            identity_file: String::new(),
            local_port: 18765,
            remote_port: 8765,
            ros_domain_id: 0,
            bridge_auto_start: None,
            ros_setup_script: "/opt/robot/install/setup.bash".into(),
            joint_state_topic: "/stm32/joint_states".into(),
            command_topic: "/stm32/joint_commands".into(),
            status_topic: "/stm32/status".into(),
        }
    }

    #[test]
    fn pos_vel_gravity_uses_its_own_cold_profile_and_never_reuses_a_manager() {
        let request = trajectory_drive::Request { mode: trajectory_drive::Mode::PosVel, speed_limit: 0.2 };
        let mode = "gravity-pos-vel-id";
        assert!(request.validate(mode, false).is_err());
        assert!(arm_mode_remote_command_with_drive(&profile(""), mode, None).is_err());
        assert!(arm_mode_remote_command_with_drive(&profile(""), mode, Some(trajectory_drive::Request {
            mode: trajectory_drive::Mode::MIT, ..request
        })).is_err());
        let command = arm_mode_remote_command_with_drive(&profile(""), mode, Some(request)).unwrap();
        assert!(command.contains("arm_trajectory_supervisor --profile=trajectory_pos_vel --identification=gravity_pos_vel "));
        assert!(command.contains("--identification gravity_pos_vel;"));
        assert!(command.contains("辨识模式要求完整重建"));
        assert!(!command.contains("arm_start_planner || exit 1;"));
        assert!(command.contains("trajectory_drive_manage ready ||"));
    }
    #[test]
    fn identification_modes_require_cold_mit_and_friction_needs_the_moveit_model() {
        for (mode, id) in [("gravity-id","gravity"), ("friction-id","friction")] {
            let request = trajectory_drive::Request { mode: trajectory_drive::Mode::MIT, speed_limit: 0.2 };
            let command = arm_mode_remote_command_with_drive(&profile(""), mode, Some(request)).unwrap();
            assert!(command.contains(&format!("arm_trajectory_supervisor --profile=trajectory_mit --identification={id} ")));
            assert!(command.contains(&format!("--identification {id};")));
            assert!(command.find("trajectory_drive_manage prepare ||").unwrap() < command.find("arm_clean_environment disable ||").unwrap());
            assert!(command.contains("trajectory_drive_manage ready ||"));
            assert!(!command.contains("else arm_switch_resident"));
            assert_eq!(command.contains("arm_start_planner ||"), id == "friction");
            if id == "friction" {
                let planner = command.find("arm_start_planner ||").unwrap();
                assert!(planner > command.find(r#"wait_arm_ready "$pid""#).unwrap());
                assert!(planner < command.find("trajectory_drive_manage ready ||").unwrap());
            }
            assert!(session::controller_journal::Job::new(session::controller_journal::new_arm_id().unwrap(), command.clone()).is_ok());
            let check = format!("bash() {{ command bash -n -c \"$2\"; }}\n{command}");
            let result = std::process::Command::new("bash").args(["-c", &check]).output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
            assert!(arm_mode_remote_command_with_drive(&profile(""), mode, None).is_err());
            assert!(arm_mode_remote_command_with_drive(&profile(""), mode, Some(trajectory_drive::Request {
                mode: trajectory_drive::Mode::PosVel, ..request
            })).is_err());
            let mut other = profile("");
            other.joint_state_topic = "/joint_states".into();
            assert!(arm_mode_remote_command_with_drive(&other, mode, Some(request)).is_err());
        }
    }

    #[test]
    fn managed_trajectory_command_requires_verified_stop_and_no_pos_vel_effort() {
        for mode in [trajectory_drive::Mode::MIT, trajectory_drive::Mode::PosVel] {
            let request = trajectory_drive::Request { mode, speed_limit: 0.2 };
            let command = arm_mode_remote_command_with_drive(&profile(""), "trajectory", Some(request)).unwrap();
            assert!(command.find("arm_explicit_dds=").unwrap() < command.find("export FASTRTPS_DEFAULT_PROFILES_FILE=\"$HOME/").unwrap());
            assert!(command.contains("arm_trajectory_supervisor --profile=trajectory_"));
            assert!(command.contains("trajectory_drive_manage() { arm_session_timeout 45 python3"));
            assert!(command.contains("arm_session_timeout 75 python3"));
            assert!(command.contains("arm_session_timeout 6 python3"));
            assert!(command.contains(if mode == trajectory_drive::Mode::MIT { "--profile=trajectory_mit " } else { "--profile=trajectory_pos_vel " }));
            assert!(command.contains("--pos-vel-speed=0.2 --support-confirmed=true"));
            assert!(!command.contains("--gravity="));
            assert!(command.find("trajectory_drive_manage prepare ||").unwrap() < command.find("arm_clean_environment disable ||").unwrap());
            assert!(command.contains("if [[ \"$route\" == cold ]]; then"));
            assert!(command.contains(&format!("else arm_switch_resident \"$route\" {} 0.2 || exit 1; fi;", mode.name())));
            assert!(command.find("arm_start_planner ||").unwrap() < command.find("trajectory_drive_manage ready ||").unwrap());
            assert!(session::controller_journal::Job::new(session::controller_journal::new_arm_id().unwrap(), command.clone()).is_ok());
            let check = format!("bash() {{ command bash -n -c \"$2\"; }}\n{command}");
            let result = std::process::Command::new("bash").args(["-c", &check]).output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        }
    }

    #[test]
    fn managed_preflight_budget_contains_remote_probes_and_ssh_margin() {
        let request = trajectory_drive::Request { mode: trajectory_drive::Mode::PosVel, speed_limit: 0.2 };
        let command = arm_mode_preflight_remote_command_with_drive(&profile(""), "trajectory", Some(request)).unwrap().unwrap();
        assert!(command.starts_with(&format!("timeout --kill-after=2 {TRAJECTORY_PREFLIGHT_REMOTE_SECONDS} bash -lc ")));
        assert!(TRAJECTORY_PREFLIGHT_REMOTE_SECONDS >= 5 + 45 + 5);
        assert!(TRAJECTORY_PREFLIGHT_NATIVE_SECONDS >= TRAJECTORY_PREFLIGHT_REMOTE_SECONDS + 2 + 8 + 5);
        assert!(command.ends_with("trajectory_drive_manage preflight'"));
        assert!(!command.starts_with("timeout --foreground"));
        assert!(!command.contains("trajectory_drive_manage prepare"));
        assert!(command.contains("fastdds_trajectory.xml"));
        assert!(command.find("arm_explicit_dds=").unwrap() < command.find("export FASTRTPS_DEFAULT_PROFILES_FILE=\"$HOME/").unwrap());
        assert!(command.contains("arm_session_timeout 5 python3"));
        assert!(command.contains("trajectory_drive_manage() { arm_session_timeout 45 python3"));
        assert!(!command.contains("arm_trajectory_supervisor --profile="));
    }

    #[test]
    fn externally_managed_bridge_cannot_use_host_upgrade() {
        let mut selected = profile("");
        assert!(deploy_bridge_args(&selected).is_ok());
        selected.bridge_auto_start = Some(false);
        assert!(deploy_bridge_args(&selected).unwrap_err().contains("Docker"));
        selected.bridge_auto_start = Some(true);
        assert!(deploy_bridge_args(&selected).is_ok());
    }

    #[test]
    fn teaching_mode_uses_dedicated_preset_and_tracks_owned_process() {
        let command = arm_mode_remote_command(&profile(""), "teaching").unwrap();
        assert!(command.contains("--mode=teaching --clean=false"));
        assert!(command.contains("teaching_gripper.py check-manual"));
        let capability = command.find("teaching_gripper.py --help").unwrap();
        assert!(capability < command.find("arm_clean_environment || exit 1").unwrap());
        assert!(command.contains("arm-teaching.pid"));
        // The shared helper defines planner startup; teaching must never call it.
        assert!(!command.contains("arm_start_planner ||"));
        let status = parse_arm_mode_status("ARM|teaching|0|0|0|0|0|0|0|0|1|456").unwrap();
        assert!(status.teaching_running);
        assert_eq!(status.teaching_pid, 456);
        assert!(!status.teleop_running && !status.trajectory_running);
        let old = parse_arm_mode_status("ARM|idle|0|0|0|0|0|0").unwrap();
        assert!(!old.teaching_running);
    }

    #[test]
    fn teaching_preflight_checks_capability_without_control_side_effects() {
        use std::fs;
        let root = std::env::temp_dir().join(session::controller_journal::new_id().unwrap());
        let workspace = root.join("Project/custom_stack");
        fs::create_dir_all(workspace.join("scripts")).unwrap();
        fs::create_dir_all(workspace.join("install")).unwrap();
        let launcher = workspace.join("scripts/start_arm_teleop.sh");
        fs::write(&launcher, "# --mode=teaching\ntouch \"$HOME/control-started\"\n").unwrap();
        let selected = ConnectionProfile {
            ros_setup_script: "Project/custom_stack/install/setup.bash".into(),
            ..profile("")
        };
        let command = arm_mode_preflight_remote_command(&selected, "teaching")
            .unwrap().unwrap();
        for (help, code, expected) in [
            ("usage: teaching_gripper.py {check-manual}", 0, ""),
            ("usage: teaching_gripper.py {move,cancel,check}", 0, "缺少手动夹爪示教支持"),
            ("ImportError: fixture dependency missing", 1, "ImportError: fixture dependency missing"),
        ] {
            fs::write(workspace.join("install/setup.bash"), format!(
                "timeout() {{ shift; \"$@\"; }}\nros2() {{ [ \"$*\" = 'run microros_stm32h723_bridge teaching_gripper.py --help' ] || {{ touch \"$HOME/control-started\"; return 99; }}; printf '%s\\n' '{help}'; return {code}; }}\n"
            )).unwrap();
            let output = std::process::Command::new("bash")
                .args(["-c", &command]).env("HOME", &root)
                .env_remove("LEADER_FOLLOWER_WS").output().unwrap();
            let error = String::from_utf8_lossy(&output.stderr);
            assert_eq!(output.status.success(), expected.is_empty(), "{error}");
            assert!(error.contains(expected), "{error}");
            assert!(!root.join("control-started").exists());
            assert!(!root.join(".cache").exists(), "preflight must not create a control lock or journal");
        }
        fs::write(&launcher, "#!/bin/bash\n").unwrap();
        let output = std::process::Command::new("bash")
            .args(["-c", &command]).env("HOME", &root)
            .env_remove("LEADER_FOLLOWER_WS").output().unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("缺少拖动示教支持"));
        assert!(!root.join("control-started").exists());
        for mode in ["teleop", "trajectory", "vla", "stop", "disable-stop"] {
            assert!(arm_mode_preflight_remote_command(&selected, mode).unwrap().is_none());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn builds_ssh_target_with_optional_username() {
        assert_eq!(ssh_target(&profile("")), "jetson");
        assert_eq!(ssh_target(&profile("robot")), "robot@jetson");
    }

    #[test]
    fn validates_setup_script_and_ros_topic_inputs() {
        assert!(is_safe_setup_script("/home/robot/ws_1/install/setup.bash"));
        assert!(!is_safe_setup_script("/tmp/setup.bash;reboot"));
        assert!(is_safe_setup_script("leader_follower/install/setup.bash"));
        assert!(!is_safe_setup_script(""));
        assert!(!is_safe_setup_script("/"));
        assert!(!is_safe_setup_script("~/ws/install/setup.bash"));
        assert!(!is_safe_setup_script("../ws/install/setup.bash"));
        assert!(!is_safe_setup_script("/opt/ws/../etc/setup.bash"));
        assert!(!is_safe_setup_script("ws/./install/setup.bash"));
        assert!(!is_safe_setup_script("ws//install/setup.bash"));
        assert!(!is_safe_setup_script("-rf/setup.bash"));
        assert!(!is_safe_setup_script("ws/install/setup.bash\"$(reboot)"));
        assert!(valid_topic("/stm32/joint_commands"));
        assert!(!valid_topic("stm32/joint_commands"));
        assert!(!valid_topic("/stm32/joint-commands"));
        assert!(valid_controller_name("/arm/trajectory_controller"));
        assert!(valid_controller_name("joint_state_broadcaster"));
        assert!(!valid_controller_name("arm-controller"));
        assert!(!valid_controller_name("arm;reboot"));
    }

    #[test]
    fn lan_preview_bootstrap_uses_the_ssh_pair_and_clears_inherited_values() {
        let script = include_str!("quic_preview_bootstrap.sh");
        for (connection, expected) in [
            ("192.168.2.5 33333 169.254.177.114 22", "169.254.177.114|192.168.2.5"),
            ("", "|"), ("example 41111 192.168.2.8 22", "|"),
            ("10.0.0.1 10 10.0.0.2 22 extra", "|"),
        ] {
            let output = std::process::Command::new("bash")
                .args(["-c", &format!(r#"{script}printf "%s|%s" "$REBOTARM_LAN_BIND" "$REBOTARM_LAN_PEER""#)])
                .env("SSH_CONNECTION", connection)
                .env("REBOTARM_LAN_BIND", "0.0.0.0")
                .env("REBOTARM_LAN_PEER", "10.0.0.20").output().unwrap();
            assert!(output.status.success());
            assert_eq!(String::from_utf8(output.stdout).unwrap(), expected);
        }
    }

    #[test]
    fn quic_bootstrap_requires_private_empty_opt_in_and_ssh_address_pair() {
        use std::fs;
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("rebotarm-quic-test-{}",std::process::id()));
        fs::create_dir(&dir).unwrap();
        let set_mode = |p: &Path, mode|fs::set_permissions(p,fs::Permissions::from_mode(mode)).unwrap();
        set_mode(&dir,0o700);
        let script = include_str!("quic_preview_bootstrap.sh");
        assert!(!script.contains('\'')); // Embedded in a single-quoted login shell.
        let run = |connection: &str| {
            let output = std::process::Command::new("bash")
                .args(["-c", &format!("{script}printf \"%s|%s\" \"$REBOTARM_QUIC_BIND\" \"$REBOTARM_QUIC_PEER\"")])
                .env("HOME",&dir).env("SSH_CONNECTION",connection)
                .env("REBOTARM_QUIC_BIND","0.0.0.0").output().unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap()
        };
        let socket = "192.168.0.4 49990 192.168.0.5 22";
        let marker = dir.join(".rebotarm-allow-quic-preview");
        assert_eq!(run(socket),"|");
        fs::write(&marker,"").unwrap();
        set_mode(&marker,0o600);
        assert_eq!(run(socket),"192.168.0.5|192.168.0.4");
        assert_eq!(run("invalid 3 192.168.0.5 22"),"|");
        assert_eq!(run("1.2.3.4 3 192.168.0.5 22 bad"),"|");
        set_mode(&marker,0o644);
        assert_eq!(run(socket),"|");
        set_mode(&marker,0o600);
        fs::write(&marker,"do not source").unwrap();
        assert_eq!(run(socket),"|");
        fs::remove_file(&marker).unwrap();
        let other=dir.join("other");
        fs::write(&other,"").unwrap();
        set_mode(&other,0o600);
        symlink(&other,&marker).unwrap();
        assert_eq!(run(socket),"|");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ros_transport_default_respects_explicit_profiles_and_missing_installations() {
        use std::fs;
        let directory = std::env::temp_dir().join(format!("robot-console-dds-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("fastdds_udp.xml");
        let script = ros_transport_setup().replace(
            "$HOME/easy_debug_bridge/install/easy_debug_bridge/share/easy_debug_bridge/config/fastdds_udp.xml",
            path.to_str().unwrap(),
        );
        let run = |legacy: &str, modern: &str| {
            let output = std::process::Command::new("bash")
                .args(["-c", &format!("{script}printf \"%s|%s\" \"${{FASTRTPS_DEFAULT_PROFILES_FILE:-}}\" \"${{FASTDDS_DEFAULT_PROFILES_FILE:-}}\"")])
                .env("FASTRTPS_DEFAULT_PROFILES_FILE", legacy)
                .env("FASTDDS_DEFAULT_PROFILES_FILE", modern)
                .output().unwrap();
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap()
        };
        assert_eq!(run("", ""), "|");
        fs::write(&path, include_str!("../../bridge/easy_debug_bridge/config/fastdds_udp.xml")).unwrap();
        assert_eq!(run("", ""), format!("{}|", path.display()));
        assert_eq!(run("/opt/custom.xml", ""), "/opt/custom.xml|");
        assert_eq!(run("", "/opt/modern.xml"), "|/opt/modern.xml");
        fs::remove_dir_all(directory).unwrap();
        for command in [
            controller_switch_command(&profile(""), "arm_controller", "activate").unwrap(),
            controllers_switch_command(&profile(""), &["arm_controller".into()], &[]).unwrap(),
            arm_mode_remote_command(&profile(""), "status").unwrap(),
            arm_mode_remote_command(&profile(""), "trajectory").unwrap(),
            arm_mode_remote_command(&profile(""), "teleop").unwrap(),
        ] {
            assert!(command.contains("FASTRTPS_DEFAULT_PROFILES_FILE"));
            assert!(!command.contains("fastdds_trajectory.xml"));
            assert!(std::process::Command::new("bash").args(["-n", "-c", &command]).status().unwrap().success());
        }
    }

    #[test]
    fn builds_safe_ros_controller_switch_commands() {
        let activate =
            controller_switch_command(&profile(""), "arm_controller", "activate").unwrap();
        assert!(activate.contains("switch_controllers --activate arm_controller --strict"));
        assert!(activate.contains("--strict --spin-time 1"));
        assert!(!activate.contains("--switch-timeout"));
        assert!(activate.contains("ROS_DOMAIN_ID=0"));
        assert!(activate.contains("-c /controller_manager"));
        let deactivate =
            controller_switch_command(&profile(""), "/arm/controller", "deactivate").unwrap();
        assert!(deactivate.contains("--deactivate /arm/controller"));
        assert!(controller_switch_command(&profile(""), "arm;reboot", "activate").is_err());
        assert!(controller_switch_command(&profile(""), "arm_controller", "restart").is_err());
    }

    #[test]
    fn builds_batch_ros_controller_switch_commands() {
        let activate = vec!["vla_position_controller".into()];
        let deactivate = vec![
            "arm_teleop_controller".into(),
            "arm_trajectory_controller".into(),
        ];
        let cmd = controllers_switch_command(&profile(""), &activate, &deactivate).unwrap();
        assert!(cmd.contains("--activate vla_position_controller"));
        assert!(cmd.contains("--deactivate arm_teleop_controller arm_trajectory_controller"));
        assert!(cmd.contains("--strict --spin-time 1"));
        assert!(!cmd.contains("--switch-timeout"));
        assert!(controllers_switch_command(&profile(""), &[], &[]).is_err());
        assert!(controllers_switch_command(
            &profile(""),
            &["bad;name".into()],
            &[],
        )
        .is_err());
    }

    #[test]
    fn validates_motion_log_export() {
        assert!(validate_motion_log("/tmp/motion.log", "INFO ready").is_ok());
        assert!(validate_motion_log("relative.log", "x").is_err());
        assert!(validate_motion_log("/tmp/motion.json", "x").is_err());
        assert!(validate_motion_log("/tmp/motion.log", "").is_err());
        assert!(validate_motion_log("/tmp/motion.log", &"x".repeat(32 * 1_048_576 + 1)).is_err());
    }

    #[test]
    fn validates_diagnostics_snapshot_paths_and_sizes() {
        assert!(validate_diagnostics_snapshot("/tmp/robot-diagnostics.json", "{}").is_ok());
        assert!(validate_diagnostics_snapshot("relative.json", "{}").is_err());
        assert!(validate_diagnostics_snapshot("/tmp/robot-diagnostics.txt", "{}").is_err());
        assert!(validate_diagnostics_snapshot("/tmp/robot-diagnostics.json", "").is_err());
    }

    #[test]
    fn long_identification_samples_keep_the_diagnostics_and_window_boundaries() {
        let path = "/tmp/motion-samples.json";
        let sample = r#"{"schema":"rebotarm.samples.v1","joints":["joint1","joint2","joint3","joint4","joint5","joint6"],"samples":[{}]}"#;
        let long = format!("{}{}", sample, " ".repeat(5 * 1_048_576));
        assert!(validate_identification_samples("page-gravity", path, &long).is_ok());
        assert!(validate_identification_samples("main", path, sample).is_ok());
        assert!(validate_diagnostics_snapshot(path, &long).is_err());
        assert!(validate_identification_samples("page-motion", path, sample).is_err());
        assert!(validate_identification_samples("main", "x.json", sample).is_err());
        assert!(validate_identification_samples("main", "/tmp/x.txt", sample).is_err());
        assert!(validate_identification_samples("main", path, &sample.replace("joint6", "joint7")).is_err());
        assert!(validate_identification_samples("main", path, &sample.replace("{}", "")).is_err());
        assert!(validate_identification_samples("main", path, &sample.replace("{}", &vec!["{}"; 20_001].join(","))).is_err());
        assert!(validate_identification_samples("main", path, &" ".repeat(16 * 1_048_576 + 1)).is_err());
    }

    #[test]
    fn builds_and_parses_rosbag_recording_commands() {
        let start = rosbag_remote_command(&profile(""), "start").unwrap();
        assert!(start.contains("\"kind\":\"record\""));
        assert!(start.contains("\"domain\":0"));
        assert!(start.contains("robot-console-bags"));
        assert!(start.len() <= 32768);
        let stop = rosbag_remote_command(&profile(""), "stop").unwrap();
        assert!(stop.contains("\"action\":\"stop\""));
        assert!(rosbag_remote_command(&profile(""), "delete").is_err());

        assert_eq!(
            parse_rosbag_status("noise\nSTARTED|42|/home/robot/robot-console-bags/run\n").unwrap(),
            RosbagStatus {
                receipt: None,
                recording: true,
                pid: 42,
                output_path: "/home/robot/robot-console-bags/run".into(),
                message: "rosbag 录制已开始".into(),
            }
        );
        assert_eq!(
            parse_rosbag_status("STOPPED|0|/home/robot/robot-console-bags/run\n").unwrap(),
            RosbagStatus {
                receipt: None,
                recording: false,
                pid: 0,
                output_path: "/home/robot/robot-console-bags/run".into(),
                message: "rosbag 录制已停止".into(),
            }
        );
        assert!(parse_rosbag_status("unexpected").is_err());
    }

    #[test]
    fn bag_stop_preserves_pid_until_the_managed_process_exits() {
        let output=std::process::Command::new("python3").arg("tests/test_bag_remote.py")
            .current_dir(env!("CARGO_MANIFEST_DIR")).env("PYTHONDONTWRITEBYTECODE","1").output().unwrap();
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn bag_status_probes_do_not_create_directories_or_change_pid_records() {
        let root=std::env::temp_dir().join(format!("bag-status-readonly-{}",std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        for (name,command) in [("rosbag",rosbag_remote_command(&profile(""),"status").unwrap()),("rosbag-play",rosbag_play_remote_command(&profile(""),"status","").unwrap())] {
            let body=&command;
            let output=std::process::Command::new("bash").arg("-c").arg(body).env("HOME",&root).env("PYTHONDONTWRITEBYTECODE","1").output().unwrap();
            assert!(output.status.success());assert!(String::from_utf8_lossy(&output.stdout).starts_with("IDLE|0|"));
            assert_eq!(std::fs::read_dir(&root).unwrap().count(),0);
            let cache=root.join(".cache/robot-console");std::fs::create_dir_all(&cache).unwrap();
            let pid=cache.join(format!("{name}.pid"));let path=cache.join(format!("{name}.path"));
            std::fs::write(&pid,"invalid-pid\n").unwrap();std::fs::write(&path,"bags/retained\n").unwrap();
            let output=std::process::Command::new("bash").arg("-c").arg(body).env("HOME",&root).env("PYTHONDONTWRITEBYTECODE","1").output().unwrap();
            assert!(output.status.success());assert!(String::from_utf8_lossy(&output.stdout).starts_with("IDLE|0|bags/retained\nROBOT_CONSOLE_BAG_RECEIPT="));
            assert_eq!(std::fs::read_to_string(&pid).unwrap(),"invalid-pid\n");
            assert_eq!(std::fs::read_to_string(&path).unwrap(),"bags/retained\n");
            std::fs::remove_dir_all(root.join(".cache")).unwrap();
        }
        std::fs::remove_dir(&root).unwrap();
    }

    #[test]
    fn builds_and_parses_rosbag_playback_commands() {
        let start = rosbag_play_remote_command(
            &profile(""),
            "start",
            "robot-console-bags/robot-console-demo",
        )
        .unwrap();
        assert!(start.contains("\"kind\":\"play\""));
        assert!(start.contains("\"domain\":0"));
        assert!(start.contains("robot-console-bags/robot-console-demo"));
        assert!(start.len() <= 32768);
        assert!(start.contains("--clock"));
        let stop = rosbag_play_remote_command(&profile(""), "stop", "").unwrap();
        assert!(stop.contains("\"action\":\"stop\""));
        assert!(rosbag_play_remote_command(&profile(""), "start", "bad;rm").is_err());
        assert!(rosbag_play_remote_command(&profile(""), "delete", "").is_err());

        assert_eq!(
            parse_rosbag_play_status(
                "noise\nSTARTED|9|/home/robot/robot-console-bags/run\n"
            )
            .unwrap(),
            RosbagPlayStatus {
                receipt: None,
                playing: true,
                pid: 9,
                bag_path: "/home/robot/robot-console-bags/run".into(),
                message: "rosbag 回放已开始".into(),
            }
        );
        assert_eq!(
            parse_rosbag_play_status("STOPPED|0|/home/robot/robot-console-bags/run\n").unwrap(),
            RosbagPlayStatus {
                receipt: None,
                playing: false,
                pid: 0,
                bag_path: "/home/robot/robot-console-bags/run".into(),
                message: "rosbag 回放已停止".into(),
            }
        );
        assert!(parse_rosbag_play_status("unexpected").is_err());
    }

    #[test]
    fn csp_allows_threejs_to_fetch_blob_meshes() {
        let config = include_str!("../tauri.conf.json");
        assert!(config.contains("script-src 'self' 'wasm-unsafe-eval'"));
        assert!(config.contains("connect-src 'self' blob:"));
        assert!(config.contains("img-src 'self' asset: http://asset.localhost blob:"));
    }

    #[test]
    fn parses_systemd_agent_status() {
        let status = parse_agent_status(
            "LoadState=loaded\nActiveState=active\nSubState=running\nResult=success\nMainPID=42\nUnitFileState=enabled\nDescription=micro ROS agent\nIgnored=x\n",
        );
        assert_eq!(status.load_state, "loaded");
        assert_eq!(status.active_state, "active");
        assert_eq!(status.sub_state, "running");
        assert_eq!(status.main_pid, 42);
        assert_eq!(status.unit_file_state, "enabled");
        assert_eq!(status.description, "micro ROS agent");
    }

    #[test]
    fn malformed_pid_falls_back_to_zero() {
        assert_eq!(parse_agent_status("MainPID=invalid").main_pid, 0);
    }

    #[test]
    fn parses_ros_control_controller_rows_and_ansi_colors() {
        let controllers = parse_controllers(
            "joint_state_broadcaster joint_state_broadcaster/JointStateBroadcaster \u{1b}[32mactive\u{1b}[0m\n\
             arm_controller joint_trajectory_controller/JointTrajectoryController inactive\n",
        );
        assert_eq!(
            controllers,
            vec![
                ControllerInfo {
                    name: "joint_state_broadcaster".into(),
                    type_name: "joint_state_broadcaster/JointStateBroadcaster".into(),
                    state: "active".into(),
                },
                ControllerInfo {
                    name: "arm_controller".into(),
                    type_name: "joint_trajectory_controller/JointTrajectoryController".into(),
                    state: "inactive".into(),
                },
            ]
        );
    }

    #[test]
    fn ignores_ros_cli_logs_and_summarizes_manager_timeout() {
        assert!(parse_controllers("[INFO] waiting for service\n").is_empty());
        assert_eq!(
            ros_control_error(
                "[WARN] Could not contact service /controller_manager/list_controllers"
            ),
            "controller_manager 服务不可用或查询超时"
        );
    }

    #[test]
    fn keeps_free_port_and_falls_back_when_preferred_is_busy() {
        assert_eq!(
            choose_local_port_with(18765, |port| Ok(port)).unwrap(),
            18765
        );
        let mut probes = Vec::new();
        let fallback = choose_local_port_with(18765, |port| {
            probes.push(port);
            if port == 18765 {
                Err("busy".into())
            } else {
                Ok(23456)
            }
        })
        .unwrap();
        assert_eq!(probes, vec![18765, 0]);
        assert_eq!(fallback, 23456);
    }

    #[test]
    fn builds_deploy_bridge_args_from_connection_profile() {
        let mut p = profile("robot");
        p.ssh_port = 2222;
        p.identity_file = "/tmp/id_ed25519".into();
        p.remote_port = 8765;
        p.ros_domain_id = 3;
        let args = deploy_bridge_args(&p).unwrap();
        assert!(args.windows(2).any(|w| w == ["--local-package", "bridge/easy_debug_bridge"]));
        assert!(args.windows(2).any(|w| w == ["--host", "robot@jetson"]));
        assert!(args.windows(2).any(|w| w == ["--ssh-port", "2222"]));
        assert!(args.windows(2).any(|w| w == ["--identity-file", "/tmp/id_ed25519"]));
        assert!(args.windows(2).any(|w| w == ["--ros-domain-id", "3"]));
        assert!(args.windows(2).any(|w| w == ["--status-topic", "/stm32/status"]));
        assert!(args.windows(2).any(|w| w == ["--joint-state-topic", "/stm32/joint_states"]));
        assert!(args.windows(2).any(|w| w == ["--command-topic", "/stm32/joint_commands"]));
        assert!(args.iter().any(|a| a == "--restart"));
        assert!(deploy_bridge_args(&profile("")).is_ok());
        let mut bad = profile("");
        bad.identity_file = "bad;rm".into();
        assert!(deploy_bridge_args(&bad).is_err());
    }

    #[test]
    fn finds_repo_project_root_from_cargo_manifest() {
        let root = bridge_deployment_root(None, None).expect("project root");
        assert!(root.join("scripts/deploy-bridge.mjs").is_file());
        assert!(root.join("bridge/easy_debug_bridge/package.xml").is_file());
    }

    #[test]
    fn installed_bridge_uses_tauri_resources_instead_of_a_checkout() {
        // tauri-build stages the configured resources beside the profile's executables.
        let exe = std::env::current_exe().unwrap();
        let resources = exe.parent().unwrap().parent().unwrap();
        let bundled = bridge_deployment_root(None, Some(resources)).unwrap();
        let checkout = bridge_deployment_root(None, None).unwrap();
        assert_eq!(bundled, resources.join("bridge-deploy").canonicalize().unwrap());
        assert_ne!(bundled, checkout);
        assert_eq!(
            bridge_deployment_root(Some(checkout.clone()), Some(resources)).unwrap(),
            checkout
        );
    }

    #[test]
    fn missing_bridge_resources_never_fall_back_to_the_checkout() {
        let absent = Path::new("Missing Robot Console.app/Contents/Resources");
        let error = bridge_deployment_root(None, Some(absent)).unwrap_err();
        assert!(error.contains("请重新安装"));
        assert!(error.contains("bridge-deploy/scripts/deploy-bridge.mjs"));
        for invalid in [PathBuf::new(), absent.to_owned()] {
            let error = bridge_deployment_root(Some(invalid), None).unwrap_err();
            assert!(error.contains("REBOTARM_DEBUG_DESK_ROOT"));
        }
    }

    #[test]
    fn parses_usb_probe_for_mcu_and_realsense() {
        let sample = "Bus 001 Device 003: ID 0483:5740 STMicroelectronics Virtual COM Port\n\
Bus 001 Device 004: ID 8086:0b3a Intel Corp. Intel(R) RealSense(TM) Depth Camera 435i\n\
__USB_SEP__\n\
usb-STMicroelectronics_STM32_STLink_ABC\n\
__BYID_SEP__\n\
/dev/ttyACM0\n";
        let parsed = parse_usb_probe(sample);
        assert!(parsed.mcu_present);
        assert_eq!(parsed.mcu_vid_pid, "0483:5740");
        assert!(parsed.realsense_present);
        assert!(parsed
            .serial_path
            .as_deref()
            .unwrap_or("")
            .contains("by-id"));
        assert!(parsed.error.is_none());
    }

    #[test]
    fn parses_usb_probe_missing_devices() {
        let parsed = parse_usb_probe("Bus 001 Device 002: ID 8086:0b07 Intel RealSense D435\nBus 001 Device 001: ID 1d6b:0002 Linux Foundation\n__USB_SEP__\n__BYID_SEP__\n");
        assert!(!parsed.mcu_present);
        assert!(!parsed.realsense_present);
        assert!(parsed.serial_path.is_none());
    }

    #[test]
    fn builds_arm_mode_and_agent_restart_commands() {
        let teleop = arm_mode_remote_command(&profile(""), "teleop").unwrap();
        assert!(teleop.contains("start_arm_teleop.sh"));
        assert!(teleop.contains("rebotarm-ros2-stack"));
        assert!(teleop.contains("LEADER_FOLLOWER_WS"));
        assert!(teleop.contains("setup_script%/install/setup.bash"));
        assert!(teleop.contains("export LEADER_FOLLOWER_WS=\"$ws\""));
        assert!(teleop.contains("--position-controller=teleop --gravity=true --gripper=true --clean=false --start-leader=true"));
        assert!(teleop.contains("kill -TERM \"$pid\""));
        assert!(teleop.contains("arm_clean_environment || exit 1"));
        assert!(!teleop.contains("kill -INT -"));
        assert!(!teleop.contains("kill -TERM -"));
        assert!(teleop.contains("flock -n 9"));
        assert!(teleop.contains("wait_arm_ready \"$pid\""));
        assert!(teleop.find("missing $ws/scripts/start_arm_teleop.sh").unwrap()
            < teleop.find("arm_clean_environment || exit 1;").unwrap());
        assert!(teleop.find("arm_clean_environment || exit 1;").unwrap()
            < teleop.find("setsid nohup bash").unwrap());
        let custom = ConnectionProfile {
            bridge_auto_start: None,
            ros_setup_script: "/home/jialiang/Project/custom_stack/install/setup.bash".into(),
            ..profile("")
        };
        let custom_teleop = arm_mode_remote_command(&custom, "teleop").unwrap();
        assert!(custom_teleop.contains("/home/jialiang/Project/custom_stack/install/setup.bash"));
        let traj = arm_mode_remote_command(&profile(""), "trajectory").unwrap();
        assert!(traj.contains("--position-controller=trajectory --gravity=true"));
        assert!(traj.contains("Controller self-check passed:"));
        assert!(traj.contains("wait_arm_ready"));
        let camera = arm_mode_remote_command(&profile(""), "realsense").unwrap();
        assert!(camera.contains("external_d435i.launch.py"));
        assert!(camera.contains("arm-d435i.pid"));
        assert!(camera.contains("arm-mode.lock"));
        assert!(!camera.contains("left_wrist_camera.launch.py"));
        assert!(!camera.contains("arm-realsense"));
        assert!(!camera.contains("arm_clean_environment"));
        assert!(!camera.contains("setsid nohup bash \"$ws/scripts/start_arm_teleop.sh\""));
        let stop = arm_mode_remote_command(&profile(""), "stop").unwrap();
        assert!(stop.contains("stop_pg"));
        for mode in ["stop", "disable-stop", "force-exit"] {
            let command = arm_mode_remote_command(&profile(""), mode).unwrap();
            assert_eq!(command.contains("arm_clean_environment disable recover-reset ||"), mode == "force-exit");
        }
        assert!(arm_mode_remote_command(&profile(""), "delete").is_err());
        let bad = ConnectionProfile {
            bridge_auto_start: None,
            ros_setup_script: "bad;rm".into(),
            ..profile("")
        };
        assert!(arm_mode_remote_command(&bad, "teleop").is_err());
        let agent = restart_agent_remote_command();
        assert!(agent.contains("systemctl restart micro-ros-agent-stm32h723.service"));
        assert!(!agent.to_ascii_lowercase().contains("flash"));
    }

    #[test]
    fn arm_lifecycle_preserves_watchdog_with_simulated_ros() {
        let output = std::process::Command::new("python3")
            .arg("tests/test_arm_mode_lifecycle.py")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output().unwrap();
        assert!(output.status.success(), "{}{}",
            String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn moveit_lifecycle_and_mode_boundaries() {
        let output = std::process::Command::new("python3")
            .arg("tests/test_moveit_lifecycle.py")
            .current_dir(env!("CARGO_MANIFEST_DIR")).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let command = arm_mode_remote_command(&profile(""), "trajectory").unwrap();
        assert!(command.find("wait_arm_ready ").unwrap() < command.rfind("arm_start_planner ||").unwrap());
        assert!(command.contains("moveit_manage stop || exit 1"));
        let planner = arm_mode_remote_command(&profile(""), "moveit").unwrap();
        assert!(!planner.contains("arm_clean_environment || exit 1"));
        assert!(planner.contains("arm_trajectory_controller"));
        assert!(planner.contains("[ \"$arm_mode\" = 1 ]"));
    }

    #[test]
    fn arm_commands_are_valid_shell_and_can_be_exported_for_smoke_testing() {
        for mode in ["teleop", "trajectory", "vla", "teaching", "stop", "disable-stop", "status", "realsense", "moveit"] {
            let command = arm_mode_remote_command(&profile(""), mode).unwrap();
            assert!(std::process::Command::new("bash").args(["-n", "-c", &command])
                .status().unwrap().success());
            if let Ok(directory) = std::env::var("ROBOT_CONSOLE_ARM_SMOKE_DIR") {
                std::fs::create_dir_all(&directory).unwrap();
                std::fs::write(std::path::Path::new(&directory).join(format!("{mode}.sh")), command).unwrap();
            }
        }
    }

    #[test]
    fn resolves_arm_workspace_from_setup_and_legacy_fallback_without_starting_arm() {
        use std::fs;

        let root = std::env::temp_dir().join(format!(
            "easy-debug-arm-workspace-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let run_status = |setup_path: &str| {
            let selected = ConnectionProfile {
                bridge_auto_start: None,
                ros_setup_script: setup_path.into(),
                ..profile("")
            };
            // Full `bash -lc '…'` keeps nested quote escapes from lifecycle.sh valid.
            let command = arm_mode_remote_command(&selected, "status").unwrap();
            let output = std::process::Command::new("bash")
                .arg("-c")
                .arg(&command)
                .env("HOME", &root)
                .env_remove("LEADER_FOLLOWER_WS")
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        let make_workspace = |name: &str| {
            let workspace = root.join("Project").join(name);
            fs::create_dir_all(workspace.join("scripts")).unwrap();
            fs::create_dir_all(workspace.join("install")).unwrap();
            fs::write(workspace.join("scripts/start_arm_teleop.sh"), "#!/bin/bash\n").unwrap();
            fs::write(
                workspace.join("install/setup.bash"),
                "printf 'WORKSPACE=%s\\n' \"$ws\"\nros2() { printf '/arm_teleop_controller\\n/move_group\\n/cameras/left_arm/wrist/wrist\\n/cameras/external/d435i_aux\\n/camera/camera\\n'; }\ntimeout() { shift; \"$@\"; }\n",
            )
            .unwrap();
            workspace
        };

        let custom = make_workspace("custom_stack");
        let output = run_status("Project/custom_stack/install/setup.bash");
        assert!(output.contains(&format!("WORKSPACE={}", custom.display())));
        let status = parse_arm_mode_status(&output).unwrap();
        assert!(!status.teleop_running && !status.trajectory_running,
            "Inactive controller/planner node names must not imply an active arm mode");

        assert!(!status.realsense_running, "wrist and legacy cameras cannot satisfy external D435i status");
        fs::write(custom.join("install/setup.bash"),
            "ros2() { printf '/cameras/external/d435i\\n'; }\ntimeout() { shift; \"$@\"; }\n").unwrap();
        let external = parse_arm_mode_status(&run_status("Project/custom_stack/install/setup.bash")).unwrap();
        assert!(external.realsense_running);
        assert_eq!(external.realsense_pid, 0);
        assert_eq!(external.mode, "idle");

        let current = make_workspace("rebotarm-ros2-stack");
        let output = run_status("Project/missing/install/setup.bash");
        assert!(output.contains(&format!("WORKSPACE={}", current.display())));

        fs::remove_dir_all(&current).unwrap();
        let legacy = make_workspace("leader_follower");
        let output = run_status("Project/missing/install/setup.bash");
        assert!(output.contains(&format!("WORKSPACE={}", legacy.display())));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn all_arm_mode_commands_fit_the_bound_single_submission_journal() {
        for mode in ["teleop", "trajectory", "vla", "teaching", "moveit", "realsense", "stop", "disable-stop"] {
            let remote = arm_mode_remote_command(&profile(""), mode).unwrap();
            assert!(session::controller_journal::Job::new(session::controller_journal::new_arm_id().unwrap(), remote).is_ok(), "{mode}");
        }
    }

    #[test]
    fn parses_arm_mode_status_line() {
        let status = parse_arm_mode_status("noise\nARM|teleop|1|0|0|42|0|0|1|0\n").unwrap();
        assert_eq!(status.mode, "teleop");
        assert!(status.teleop_running);
        assert!(!status.trajectory_running);
        assert_eq!(status.teleop_pid, 42);
        assert_eq!(status.teleop_owns_ros2_control, Some(true));
        assert_eq!(status.trajectory_owns_ros2_control, Some(false));
        let unknown = parse_arm_mode_status("ARM|teleop|1|0|0|42|0|0|2|0\n").unwrap();
        assert_eq!(unknown.teleop_owns_ros2_control, None);
        let legacy = parse_arm_mode_status("ARM|teleop|1|0|0|42|0|0\n").unwrap();
        assert_eq!(legacy.teleop_owns_ros2_control, None);
        assert!(parse_arm_mode_status("unexpected").is_err());
    }

}

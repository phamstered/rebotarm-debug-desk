export type MotorDriveMode = "UNKNOWN" | "MIT" | "POS_VEL";
/** Runtime firmware evidence, never inferred from a requested drive mode. */
export type MotorControlCapabilities = {
  supported: boolean; fresh: boolean; reason: string; age_ms: number;
  protocol_version: number; /* 3 adds drive fault recovery; 4 adds masked MIT, with the same status layout. */ boot_id: string; control_epoch: number;
  source_id: string; owner_source_id: string; lease_id: number;
  selected_joint_mask: number; enabled_joint_mask: number; verified_joint_mask: number;
  pos_vel_supported_mask: number; control_modes: MotorDriveMode[];
  velocity_limit_max: number[]; position_min: number[]; position_max: number[];
  switching: boolean; disabled_verified: boolean; operation_id: number; operation_state: number;
  last_command_sequence: number; mode: number; fault_code: number;
  error_code: number; rejected_sequence: number; reject_code: number;
  stamp_ns: string;
};
export type VisualPickPose = { position: [number,number,number]; orientation: [number,number,number,number] };
export type RgbTargetState = {
  target_id: string; object_id: number; sequence: number; generation: number;
  mode: "confirming" | "rgbd" | "rgb" | "waiting" | "recovering" | "uncertain";
  identity_valid: boolean; metric_ready: boolean; plane_verified: boolean;
  confidence: number; age_ms: number; camera_z_m: number; depth_valid_fraction: number;
  diagnostic?: string; handoff_reason?: string;
  geometry_source: string; message: string; source_frame: string; target_frame: string; stamp_ns: number;
  roi: [number,number,number,number]; box: ObjectBox;
};
export type VisualPickPreview = { tracking?: RgbTargetState | null; subscription_id: string; object_id: number; frame_seq: number; calibrated: boolean; execution_ready: boolean; grasp: VisualPickPose; pregrasp: VisualPickPose; opening_m: number; message: string };
export type VisualPickState = { command_id: string; phase: string; message: string; busy: boolean };
export type ObjectBox = { id: number; object_id?: string; center: [number, number, number]; size: [number, number, number]; point_count: number };
export type ObjectDetectionFrame = {
  status: "ok" | "empty" | "no_table" | "error";
  message: string;
  frame_seq: number;
  /** ROS capture identity. frame_seq only describes this preview subscription. */
  runtime?: { generation: string; sequence: string };
  items: ObjectBox[];
};

export type ConnectionProfile = {
  id: string;
  name: string;
  host: string;
  sshPort: number;
  username: string;
  identityFile: string;
  localPort: number;
  remotePort: number;
  rosDomainId: number;
  rosSetupScript: string;
  /** False connects to an already managed Bridge (for example Docker). */
  bridgeAutoStart?: boolean;
  urdfTopic: string;
  jointStateTopic: string;
  commandTopic: string;
  statusTopic: string;
  /** TCP link；留空时优先稳定工具坐标系，避免选到可动手指。 */
  tcpLink: string;
  /** Robot View RGBD 默认 Topic / TF（可覆盖）。 */
  rgbdRgbTopic: string;
  rgbdDepthTopic: string;
  rgbdCameraInfoTopic: string;
  rgbdTargetFrame: string;
  rgbdMaxWidth: number;
  rgbdMaxHeight: number;
  /** Requested max_fps. With boxes the Bridge caps this at 30 Hz in compatibility mode and 10 Hz in Runtime mode. */
  rgbdMaxFps: number;
  rgbdEnabled: boolean;
  lanPreview?: boolean;
  quicPreview?: boolean;
};

export type TopicInfo = {
  name: string;
  types: string[];
};

/** Desktop IPC only; Monitor history never feeds control freshness checks. */
export type NativeMonitorConfig = { topics: Record<string, string>; paused: boolean; bag_playing: boolean };
export type NativeMonitorPage = {
  epoch: number; reset: number; now_ms: number; cursor: number; tail: number; lost: number; skipped: number;
  config: NativeMonitorConfig;
  rows: Array<{ sequence: number; received_ms: number; segment: number; topic: string; data: unknown }>;
};
export type MonitorHistoryPage = NativeMonitorPage & { localOffset: number };

export type RosGraphNode = {
  id: string;
  label: string;
  kind: "node" | "topic";
  types: string[];
};

export type RosGraphEdge = {
  source: string;
  target: string;
  relation: "publish" | "subscribe";
};

export type RosGraph = {
  nodes: RosGraphNode[];
  edges: RosGraphEdge[];
};

export type TopicEndpointInfo = {
  node_name: string;
  node_namespace: string;
  topic_type: string;
  endpoint_type: "PUBLISHER" | "SUBSCRIPTION";
  gid: string;
  qos: {
    reliability: string;
    history: string;
    depth: number;
    durability: string;
    lifespan: string;
    deadline: string;
    liveliness: string;
    liveliness_lease_duration: string;
  };
};

export type TopicDetails = {
  name: string;
  types: string[];
  publishers: TopicEndpointInfo[];
  subscriptions: TopicEndpointInfo[];
};

export type NodeDetails = {
  name: string;
  namespace: string;
  publishers: TopicInfo[];
  subscriptions: TopicInfo[];
  services: TopicInfo[];
  clients: TopicInfo[];
};

export type AgentServiceStatus = {
  loadState: string;
  activeState: string;
  subState: string;
  result: string;
  mainPid: number;
  unitFileState: string;
  description: string;
};

export type ControllerInfo = {
  claimedInterfaces?: string[];
  name: string;
  typeName: string;
  state: string;
};

export type RosControlStatus = {
  supported?: boolean;
  fresh?: boolean;
  hasSnapshot?: boolean;
  snapshotSequence?: number;
  snapshotAgeMs?: number;
  snapshotTimeMs?: number;
  queryState?: import("./controllersInfoLogic").ControllerQueryState;
  queryPending?: boolean;
  retryAfterMs?: number;
  requestWaitMs?: number;
  manager: string;
  available: boolean;
  controllers: ControllerInfo[];
  message: string;
};

export type RosbagProcessReceipt = {
  kind: "record" | "play";
  active: boolean;
  pid: number;
  domain: number | null;
  processIdentity: string;
  pathHash: string;
};

export type RosbagStatus = {
  receipt?: RosbagProcessReceipt | null;
  recording: boolean;
  pid: number;
  outputPath: string;
  message: string;
};

export type RosbagPlayStatus = {
  receipt?: RosbagProcessReceipt | null;
  playing: boolean;
  pid: number;
  bagPath: string;
  message: string;
};

/** Only these phase/evidence pairs can finish a direct JTC task. Keep legacy Bridge results for recovery. */
export const trajectoryTerminalEvidence = {
  succeeded: ["jtc_succeeded", "target_observed"],
  canceled: ["jtc_canceled", "hold_observed", "output_disabled"],
  failed: ["jtc_aborted", "not_published"],
} as const;

export type TrajectoryPoint = {
  positions: number[];
  velocities?: number[];
  /** 相对轨迹起点的时间，单位秒，必须严格递增。 */
  time_from_start: number;
};

export type JogAxis = "x" | "y" | "z" | "roll" | "pitch" | "yaw" | "gripper";
export type JogStep = { axis: JogAxis; frame: "base" | "tool"; delta: number; planning_time_s: number };
export type JogArrival = Omit<JogStep,"planning_time_s"> & { actual: number; error: number; tolerance: number };
export type TcpPose = { frame_id: string; tcp_link: string; position: [number, number, number]; orientation: [number, number, number, number] };

export type ClockSyncInfo = {
  supported: boolean;
  state: "waiting" | "synchronized" | "unsynchronized" | "stale";
  message: string;
  source_topic: string;
  /** Source stamp minus Jetson ROS time at receipt; positive means ahead. */
  source_offset_ms?: number;
  feedback_age_ms?: number;
  generation: number;
  firmware?: { supported: boolean; synchronized?: boolean; sync_age_ms?: number; failure_count?: number; last_sync_duration_ms?: number };
};

export type MotionHoldFailure = {
  reason: "position_drift" | "velocity_timeout";
  phase: "holding" | "paused";
  capturedAtMs: number;
  feedbackAgeMs: number;
  samples: MotionArrivalError[];
  stableForMs?: number;
  requiredStableMs?: number;
};
export type MotionHoldFailureEnvelope = {
  reason: MotionHoldFailure["reason"];
  phase: MotionHoldFailure["phase"];
  captured_at_ms: number;
  feedback_age_ms: number;
  samples: MotionArrivalError[];
  stable_for_ms?: number;
  required_stable_ms?: number;
};

/** TCP pose errors measured by Bridge at the same stop as arrival_errors. */
export type MotionTcpArrival = {
  position_error_m: number;
  orientation_error_rad: number;
  position_tolerance_m: number;
  orientation_tolerance_rad: number;
  /** Only Bridge can confirm a settled MIT result with advisory errors. */
  diagnostic_only?: boolean;
};

export type MotionArrivalError = {
  joint_name: string;
  target: number;
  actual: number;
  position_error: number;
  position_tolerance: number;
  velocity: number;
  velocity_tolerance: number;
  unit: "rad" | "m";
};

export type RobotTaskState = {
  command_id: string;
  revision: string;
  kind: string;
  plan: string;
  phase: "idle" | "accepted" | "running" | "paused" | "stopping" | "uncertain" | "succeeded" | "canceled" | "failed";
  stage: string;
  message: string;
  busy: boolean;
  terminal: boolean;
  supervised: boolean;
};

export type BridgeEnvelope = {
  runtime_gateway?: boolean;
  runtime?: RobotTaskState;
  operation?: "observe" | "submit" | "heartbeat" | "cancel" | "pause" | "resume";
  kind?: "inspect" | "group";
  plan?: string;
  transport?: "lan" | "quic" | "websocket";
  preview_sequence?: number;
  split_preview?: boolean;
  split_resources?: boolean;
  ready?: boolean;
  motor_control?: MotorControlCapabilities;
  motor_control_supported?: boolean;
  control_mode?: MotorDriveMode;
  boot_id?: string;
  control_epoch?: number;
  lease_id?: number;
  support_confirmation?: string;
  lease_action?: "acquire" | "release";
  pos_vel?: { velocity_limit: number[] };
  /** Desktop-only receipt time in this WebView's performance clock; not sent to ROS. */
  desktop_received_at_ms?: number;
  controllers_info_supported?: boolean;
  refresh?: boolean;
  manager?: string;
  fresh?: boolean;
  has_snapshot?: boolean;
  snapshot_sequence?: number;
  snapshot_age_ms?: number;
  snapshot_time_ms?: number;
  query_state?: import("./controllersInfoLogic").ControllerQueryState;
  query_pending?: boolean;
  retry_after_ms?: number;
  request_wait_ms?: number;
  controllers?: Array<{name:string; type_name:string; state:string; claimed_interfaces?:string[]}>;
  subscription_id?: string;
  frame_age_ms?: number;
  topic_unsubscribe_supported?: boolean;
  delivery_stats_supported?: boolean;
  /** Per-session delivery_stats. Queue sizes exclude in-flight socket writes. */
  queue_messages?: number;
  queue_bytes?: number;
  peak_bytes?: number;
  peak_messages?: number;
  sent?: number;
  coalesced?: number;
  dropped?: number;
  max_queue_us?: number;
  max_write_us?: number;
  preview_dropped?: number;
  rgbd_subscription_id_supported?: boolean;
  object_detection_supported?: boolean;
  visual_pick_supported?: boolean;
  visual_pick_cancel_id_supported?: boolean;
  rgb_target_tracking_supported?: boolean;
  tracking?: RgbTargetState | null;
  target_id?: string;
  target_rgb_payload?: Uint8Array;
  grasp?: VisualPickPose;
  pregrasp?: VisualPickPose;
  object_id?: number;
  frame_seq?: number;
  calibrated?: boolean;
  execution_ready?: boolean;
  opening_m?: number;
  pick_phase?: string;
  preview_frame_seq?: number;
  objects?: ObjectDetectionFrame;
  supported?: boolean;
  state?: ClockSyncInfo["state"];
  source_topic?: string;
  source_offset_ms?: number;
  feedback_age_ms?: number;
  generation?: number;
  firmware?: ClockSyncInfo["firmware"];
  op: string;
  request_id?: string;
  topic?: string;
  node?: string;
  type?: string;
  /** ROS message content: scalars for legacy built-ins, structured fields for runtime-decoded types. */
  data?: unknown;
  topics?: TopicInfo[];
  nodes?: RosGraphNode[];
  edges?: RosGraphEdge[];
  topic_info?: TopicDetails;
  node_info?: NodeDetails;
  message?: string;
  uri?: string;
  mime?: string;
  base64?: string;
  encoding?: "binary" | "base64";
  resource_bytes?: Uint8Array;
  data_length?: number;
  mode?: number;
  /** Scalar (legacy joint1) or per-joint positions matching Bridge array index. */
  position?: number | number[];
  velocity?: number;
  kp?: number;
  kd?: number;
  effort?: number;
  /** Bitmask of joints the UI wants to command; Bridge requires full firmware coverage. */
  active_joint_mask?: number;
  confirmation?: string;
  range_confirmation?: "URDF_90";
  range_preview?: string;
  gravity_table_version?: number;
  gravity_route?: "managed_mit_v1" | "managed_mit_measured_v1" | "managed_pos_vel_v1";
  gravity_drive_identity?: string;
  gravity_profile?: number;
  managed_start_urad?: string;
  sequence?: number;
  joint_names?: string[];
  trajectory_points?: TrajectoryPoint[];
  joints?: number;
  points?: number;
  /** MoveIt saved-position protocol. */
  command_id?: string;
  /** Only an explicit Motion user action opts into a normal MoveIt cancel. */
  user_cancel?: boolean;
  label?: string;
  home?: boolean;
  positions?: number[];
  home_positions?: number[];
  trajectory_drive?: TrajectoryDriveStatus;
  gripper_supported?: boolean;
  gripper_available?: boolean;
  gripper_message?: string;
  gripper_joint_name?: string;
  gripper_lower?: number;
  gripper_upper?: number;
  gripper_position?: number;
  gripper_feedback_fresh?: boolean;
  gripper_feedback_age_ms?: number;
  tcp_pose_supported?: boolean;
  tcp_pose?: TcpPose;
  tcp_context?: "robot_view";
  joint_rotation_supported?: boolean;
  joint_targets_supported?: boolean;
  motion_duration_supported?: boolean;
  jog_supported?: boolean;
  jog?: JogStep;
  jog_arrival?: JogArrival;
  elapsed_s?: number;
  motion_duration_message?: string;
  motion_group_supported?: boolean;
  group_id?: string;
  preparation_duration_s?: number;
  steps?: Array<{ id: string; label: string; positions: number[]; gripper_position?: number; motion_duration_s: number; hold_duration_s: number; captures?: Array<{ id: string; label: string; type: "camera_capture"; topic: string; timeout_s: number }> }>;
  group_index?: number;
  group_count?: number;
  group_phase?: "preparing" | "moving" | "holding" | "paused";
  group_elapsed_s?: number;
  group_step_label?: string;
  arrival_errors?: MotionArrivalError[];
  tcp_arrival?: MotionTcpArrival;
  hold_failure?: MotionHoldFailureEnvelope;
  position_error_check_enforced?: boolean;
  joint_targets?: Record<string, number>;
  motion_log_session?: string;
  motion_log_after?: number;
  motion_log_cursor?: number;
  motion_log_truncated?: boolean;
  motion_logs?: MotionLogEntry[];
  motion_duration_s?: number;
  recommended_duration_s?: number;
  joint_name?: string;
  joint_position?: number;
  available?: boolean;
  busy?: boolean;
  motion_capture_supported?: boolean;
  capture_result?: { id: string; name: string; path: string; image_stamp: number; joint_stamp: number; thumbnail?: string };
  /** Present on Bridge `hello` replies. */
  bridge_version?: string;
  bridge_build_id?: string;
  motion_observation_supported?: boolean;
  gravity_task_supported?: boolean;
  trajectory_task_supported?: boolean;
  /** Native transport negotiates the result protocol after validating the page request. */
  trajectory_action_supported?: boolean;
  friction_sweep_supported?: boolean;
  friction_direction_supported?: boolean;
  friction_triple_supported?: boolean;
  wide_identification_supported?: boolean;
  managed_gravity_supported?: boolean;
  gravity_profiles_supported?: boolean;
  gravity_table_supported?: boolean;
  friction_joint?: string;
  friction_direction?: "negative" | "positive";
  friction_profile?: import("./frictionSweepLogic").TripleProfile;
  friction_start_urad?: number;
  evidence?: string;
  joint4_task_supported?: boolean;
  task_phase?: string;
  known?: boolean;
  terminal?: boolean;
  renewed?: boolean;
  motion_state?: BridgeEnvelope | null;
  result?: BridgeEnvelope | null;
  ros_distro?: string;
  /** GravityIdentification Bridge ops (stack PR #23). */
  joint_mask?: number;
  pose_set_id?: string[];
  settle_time_s?: number;
  capture_window_s?: number;
  write_yaml?: boolean;
  hot_reload?: boolean;
  output_yaml_path?: string;
  max_effort_nm?: number;
  max_velocity_rad_s?: number;
  command_timeout_ms?: number;
  lock_gripper?: boolean;
  phase?: number;
  motion_phase?: string;
  pose_index?: number;
  pose_count?: number;
  residual_nm?: number[];
  measured_effort_nm?: number[];
  model_effort_nm?: number[];
  rmse_running?: number;
  fault_code?: number;
  success?: boolean;
  gravity_scales?: number[];
  torque_biases_nm?: number[];
  rmse_per_joint?: number[];
  rmse_total?: number;
  yaml_path?: string;
  status?: string;
  accepted?: boolean;
  code?: number;
  /** RGBD binary frame fields (op=rgbd_frame). */
  /** Ask for display-only color when a synchronized pair is unavailable. */
  rgb_fallback?: boolean;
  /** An RCD1 packet without geometry. Never usable for motion. */
  rgb_only?: boolean;
  rgb_topic?: string;
  depth_topic?: string;
  camera_info_topic?: string;
  target_frame?: string;
  source_frame?: string;
  stamp_diff_ns?: number;
  tf_ok?: boolean;
  tf_error?: string;
  /** Non-TF RGBD failure (resolution/encoding); prefer over tf_error when set. */
  error?: string;
  rgb?: unknown;
  depth?: unknown;
  camera_info?: unknown;
  pose?: unknown;
  rgbd_payload?: Uint8Array;
  max_width?: number;
  max_height?: number;
  max_fps?: number;
};



export type HardwareStatus = {
  header?: { stamp?: { sec: number; nanosec: number } };
  last_command_sequence?: number;
  mode?: number;
  mode_name?: string;
  active_joint_mask?: number;
  active_joints?: number[];
  fault_code?: number;
};

export const defaultProfile: ConnectionProfile = {
  id: crypto.randomUUID(),
  name: "jetson",
  host: "jetson",
  sshPort: 22,
  username: "",
  identityFile: "",
  localPort: 18765,
  remotePort: 8765,
  rosDomainId: 0,
  rosSetupScript: "Project/rebotarm-ros2-stack/install/setup.bash",
  urdfTopic: "/robot_description",
  jointStateTopic: "/stm32/joint_states",
  commandTopic: "/stm32/joint_commands",
  statusTopic: "/stm32/status",
  tcpLink: "",
  rgbdRgbTopic: "/cameras/left_arm/wrist/color/image_raw",
  rgbdDepthTopic: "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw",
  rgbdCameraInfoTopic: "/cameras/left_arm/wrist/color/camera_info",
  rgbdTargetFrame: "base_link",
  rgbdMaxWidth: 320,
  rgbdMaxHeight: 240,
  rgbdMaxFps: 30,
  rgbdEnabled: true,
  lanPreview: true,
  quicPreview: false,
};

export type UsbProbeStatus = {
  mcuPresent: boolean;
  mcuVidPid: string;
  serialPath?: string;
  realsensePresent: boolean;
  realsenseLines: string[];
  rawLsusb: string;
  error?: string;
};

/** Desktop-only native task ownership; not a ROS/Bridge input. */
export type NativeTaskSnapshot = {
  id: number; epoch: number; window: string; command_id: string;
  kind: "position" | "pick" | "motor" | "gravity" | "controller" | "arm_mode" | "trajectory" | "joint4";
  phase: "submitting" | "running" | "stopping" | "uncertain";
  message: string;
  recovery_error?: boolean;
};

export type ArmModeKind = "teleop" | "trajectory" | "teaching" | "realsense" | "idle" | "unknown";

export type ArmModeStatus = {
  mode: ArmModeKind;
  teleopRunning: boolean;
  trajectoryRunning: boolean;
  teachingRunning?: boolean;
  teachingPid?: number;
  realsenseRunning: boolean;
  teleopPid: number;
  trajectoryPid: number;
  realsensePid: number;
  /** True when Desk teleop pid owns ros2_control (child launch or log). Null = unknown while running. */
  teleopOwnsRos2Control: boolean | null;
  /** True when Desk trajectory pid owns ros2_control. Null = unknown while running. */
  trajectoryOwnsRos2Control: boolean | null;
  message: string;
};

export type RemoteActionResult = {
  ok: boolean;
  exitCode: number;
  message: string;
  detail: string;
};

export type ControlLogSource = "teaching" | "teleop" | "trajectory" | "vla" | "moveit" | "controller" | "realsense" | "gemini";
export type ControlLogSnapshot = {
  source: ControlLogSource;
  path: string;
  exists: boolean;
  content: string;
  truncated: boolean;
  sizeBytes: number;
  revision: string;
};

/** Bridge audit entries use wall-clock milliseconds and per-process monotonic IDs. */
export type MotionLogEntry = {
  seq: number; timestamp_ms: number; command_id: string; phase: string;
  level: "info" | "warn" | "error"; message: string;
};
export interface NativeBagOperation {
  id: number;
  kind: "record" | "play";
  window: string;
  host: string;
  starting: boolean;
  phase: "submitting" | "verifying" | "uncertain" | "running" | "succeeded" | "failed";
  message: string;
  recovery_error?: boolean;
}

export type NativeCollectionOperation = {
  id: number; action: "launch" | "start_episode" | "save_episode" | "discard_episode" | "finish";
  phase: "preparing" | "verifying" | "uncertain" | "recording" | "succeeded" | "failed";
  host: string; message: string; busy: boolean;
  recovery_error?: boolean;
};

/** Independently observed plugin session, cross-checked against firmware. */
export interface TrajectoryDriveStatus {
  identification?: "none" | "gravity" | "gravity_pos_vel" | "friction";
  gravity_drive_identity?: string;
  discovered: boolean;
  fresh: boolean;
  managed: boolean;
  ready: boolean;
  message: string;
  drive_mode: "MIT" | "POS_VEL" | "unknown";
  active: boolean;
  motion_inhibited: boolean;
  hold_for_switch: boolean;
  gravity_table_version?: number;
  gravity_table_hold?: boolean;
  joint_mask?: number;
  motor_speed_limit?: number;
  boot_id?: string;
  control_epoch?: number;
  source_id?: string;
  lease_id?: number;
  age_ms?: number;
}

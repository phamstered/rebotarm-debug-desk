import { identificationIssue, identificationNames, identificationPreset, type IdentificationMode } from "./identificationModeLogic";
import { trajectoryDriveMode, trajectoryDriveFeedback } from "./trajectoryDriveDisplayLogic";
import { teachingControllersReady } from "./teachingLogic";
import { controllerStatusFresh, controllerStatusLabel } from "./controllersInfoLogic";
import type { ClockSyncStatus } from "./clockSyncLogic";
import type {
  AgentServiceStatus,
  ArmModeStatus,
  ConnectionProfile,
  HardwareStatus,
  TrajectoryDriveStatus,
  RosControlStatus,
  UsbProbeStatus,
} from "./types";
import { defaultProfile } from "./types";
import { domainMismatchHint, isAgentOnline, isRosReady } from "./appLogic";
import type { TopicSample } from "./appLogic";
import { motorFaults, modes } from "./motorLogic";
import {
  ARM_TELEOP_CONTROLLER,
  ARM_TRAJECTORY_CONTROLLER,
  GRAVITY_COMPENSATION_CONTROLLER,
  VLA_CHUNK_TOPIC,
  VLA_POSITION_CONTROLLER,
  isArmTeleopControllerActive,
  isArmTrajectoryControllerActive,
  isGravityCompensationActive,
  isHardwareTrack,
  isVlaControllerActive,
} from "./vlaLogic";

import { D435I_OPTICAL_FRAME, D435I_RGB_TOPIC } from "./imageTopicLogic";

export type StatusTone = "ok" | "warn" | "fail" | "idle" | "unknown";

export type BridgeHelloInfo = {
  frictionSweepSupported?: boolean;
  frictionDirectionSupported?: boolean;
  frictionTripleSupported?: boolean;
  wideIdentificationSupported?: boolean;
  managedGravitySupported?: boolean;
  gravityProfilesSupported?: boolean;
  gravityTableSupported?: boolean;
  runtimeGateway?: boolean;
  controllersInfoSupported?: boolean;
  topicUnsubscribeSupported?: boolean;
  rgbdSubscriptionIdSupported?: boolean;
  objectDetectionSupported?: boolean;
  visualPickSupported?: boolean;
  bridgeVersion?: string;
  bridgeBuildId?: string;
  rosDistro?: string;
};

export type StatusRow = {
  label: string;
  value: string;
  tone?: StatusTone;
};

export type StatusCardAction = {
  id: string;
  label: string;
  kind: "restart" | "refresh" | "stop";
  disabled?: boolean;
  disabledReason?: string;
};

export type StatusCardModel = {
  id: string;
  title: string;
  tone: StatusTone;
  summary: string;
  rows: StatusRow[];
  note?: string;
  detail?: string;
  failureReason?: string;
  /** Visible caution banner (HOLD / VLA risk), distinct from failureReason. */
  warning?: string;
  actions?: StatusCardAction[];
};

export type StatusZoneId = "connection" | "hardware" | "control";

export type StatusZoneModel = {
  id: StatusZoneId;
  title: string;
  primary?: boolean;
  collapsedByDefault?: boolean;
  cards: StatusCardModel[];
};

export type StatusStickyAlert = {
  tone: "warn" | "fail";
  title: string;
  message: string;
  kind: "fault" | "hold" | "fault11";
};

export type ActiveControlMode = IdentificationMode | "teleop" | "trajectory" | "vla" | "teaching" | null;

export const STATUS_ZONE_META: Array<{
  id: StatusZoneId;
  title: string;
  primary?: boolean;
  collapsedByDefault?: boolean;
  cardIds: string[];
}> = [
  { id: "connection", title: "连接", cardIds: ["ssh", "bridge", "agent"] },
  { id: "hardware", title: "硬件健康", primary: true, cardIds: ["usb", "hardware", "clock-sync", "realsense"] },
  { id: "control", title: "控制模式", cardIds: ["ros2-control", "ros-ready", "teleop", "trajectory", "vla", "teaching"] },
];

export function toneLabel(tone: StatusTone): string {
  switch (tone) {
    case "ok":
      return "正常";
    case "warn":
      return "注意";
    case "fail":
      return "异常";
    case "unknown":
      return "未知";
    default:
      return "空闲";
  }
}

export function formatHz(hz: number | undefined): string {
  if (hz == null || !Number.isFinite(hz) || hz <= 0) return "—";
  if (hz >= 100) return `${Math.round(hz)} Hz`;
  if (hz >= 10) return `${hz.toFixed(1)} Hz`;
  return `${hz.toFixed(2)} Hz`;
}

export function formatHardwareMode(status: HardwareStatus | null): string {
  if (!status) return "—";
  if (status.mode_name && status.mode_name.trim()) return status.mode_name;
  if (typeof status.mode === "number") {
    const known = modes.find((entry) => entry.value === status.mode);
    if (known) return known.label;
    return `mode ${status.mode}`;
  }
  return "—";
}


/** True when firmware reports HOLD (mode 0 / mode_name HOLD). */
export function isHardwareHold(status: HardwareStatus | null | undefined): boolean {
  if (!status) return false;
  const name = status.mode_name?.trim().toUpperCase();
  if (name === "HOLD") return true;
  if (name) return false;
  return status.mode === 0;
}

export const HOLD_GRAVITY_HINT = "重力补偿未确认，可能下垂";

/** Short Status note: Start VLA skips tearing down owned ros2_control; unknown ownership refuses. */
export const VLA_ONE_CLICK_RISK_WARNING =
  "启动 VLA：若 Desk 一键 Teleop/Trajectory 持有 ros2_control，将跳过 stop、仅 switch_controllers；无法确认归属时拒绝启动。显式「停止」仍可拆除。详见 docs/vla.md。";

/** fault_code 11 hard-fail copy (no soft recovery). */
export const FAULT_11_HARD_FAIL_COPY = "需先安全回零/托住，再重启 STM32（无软恢复）";

/** True when HardwareStatus.fault_code === 11 (COMMAND_LOSS_LATCHED). */
export function isFault11Latched(status: { fault_code?: number } | null | undefined): boolean {
  return status?.fault_code === 11;
}

/** Disable Teleop/Trajectory/VLA start when fault 11 is latched. */
export function fault11StartBlockReason(status: { fault_code?: number } | null | undefined): string | undefined {
  return isFault11Latched(status) ? FAULT_11_HARD_FAIL_COPY : undefined;
}

/** Page-level sticky alert for fault≠0 / HOLD / fault 11. */
export function buildHardwareStickyAlert(status: HardwareStatus | null | undefined): StatusStickyAlert | null {
  if (!status) return null;
  const faultCode = status.fault_code;
  if (isFault11Latched(status)) {
    return {
      tone: "fail",
      kind: "fault11",
      title: "故障 11 · COMMAND_LOSS_LATCHED",
      message: FAULT_11_HARD_FAIL_COPY,
    };
  }
  if (faultCode != null && Number.isFinite(faultCode) && faultCode !== 0) {
    return {
      tone: "fail",
      kind: "fault",
      title: `故障 ${faultCode}`,
      message: faultFailureReason(faultCode) || formatFaultCode(faultCode),
    };
  }
  if (isHardwareHold(status)) {
    return {
      tone: "warn",
      kind: "hold",
      title: "HOLD",
      message: HOLD_GRAVITY_HINT,
    };
  }
  return null;
}

export function formatLastCommandSequence(status: HardwareStatus | null | undefined): string {
  const seq = status?.last_command_sequence;
  if (seq == null || !Number.isFinite(seq)) return "—";
  return String(seq);
}

/**
 * Prefer active position controller from list_controllers when available
 * (VLA / Teleop / Trajectory), so strip selection stays consistent after
 * switch_controllers without stopping scripts (#106). Script PID flags
 * alone cannot confirm controller outputs while the snapshot is stale.
 */
export function resolveActiveControlMode(input: {
  trajectoryDrive?: TrajectoryDriveStatus;
  armMode?: ArmModeStatus | null;
  rosControl?: RosControlStatus | null;
}): ActiveControlMode {
  const rosControl = input.rosControl ?? null;
  if (controllerStatusFresh(rosControl)) {
    const preset = identificationPreset(input.trajectoryDrive);
    if (preset && input.trajectoryDrive?.managed) return preset;
    if (isVlaControllerActive(rosControl)) return "vla";
    if (isArmTeleopControllerActive(rosControl)) return "teleop";
    if (isArmTrajectoryControllerActive(rosControl)) return "trajectory";
    if (input.armMode?.teachingRunning && teachingControllersReady(rosControl)) return "teaching";
    return null;
  }
  // Running scripts alone cannot confirm controller state or outputs.
  return null;
}

/** Gravity row shared by Teleop / Trajectory / VLA mode detail. */
export function gravityCompensationRow(input: {
  rosControl: RosControlStatus | null | undefined;
  modeActive: boolean;
}): StatusRow {
  const rosControl = input.rosControl ?? null;
  if (!rosControl) {
    return { label: "Gravity", value: "—", tone: "idle" };
  }
  if (!controllerStatusFresh(rosControl)) {
    return { label: "Gravity", value: "不可用", tone: "fail" };
  }
  const gravityOn = isGravityCompensationActive(rosControl);
  return {
    label: "Gravity",
    value: gravityOn ? `active · ${GRAVITY_COMPENSATION_CONTROLLER}` : `未激活 · ${GRAVITY_COMPENSATION_CONTROLLER}`,
    tone: gravityOn ? "ok" : input.modeActive ? "warn" : "idle",
  };
}

export function gravityInactiveWarning(modeActive: boolean, rosControl: RosControlStatus | null | undefined): string | undefined {
  if (!modeActive || !controllerStatusFresh(rosControl)) return undefined;
  if (isGravityCompensationActive(rosControl)) return undefined;
  return `${GRAVITY_COMPENSATION_CONTROLLER} 未激活（建议与位置控制器并行；Trajectory bring-up 尤其需要）`;
}

export function groupStatusZones(cards: StatusCardModel[]): StatusZoneModel[] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  return STATUS_ZONE_META.map((zone) => ({
    id: zone.id,
    title: zone.title,
    primary: zone.primary,
    collapsedByDefault: zone.collapsedByDefault,
    cards: zone.cardIds.map((id) => byId.get(id)).filter((card): card is StatusCardModel => Boolean(card)),
  }));
}

export function statusZoneForCard(cardId: string | null): StatusZoneId | undefined {
  return STATUS_ZONE_META.find((zone) => zone.cardIds.includes(cardId ?? ""))?.id;
}

export function summarizeStatusZone(cards: StatusCardModel[]): { tone: StatusTone; label: string; detail: string } {
  const counts = new Map<StatusTone, number>();
  cards.forEach((card) => counts.set(card.tone, (counts.get(card.tone) ?? 0) + 1));
  const priority: StatusTone[] = ["fail", "warn", "unknown", "ok", "idle"];
  const tone = priority.find((candidate) => counts.has(candidate)) ?? "unknown";
  const detail = priority.filter((candidate) => counts.has(candidate))
    .map((candidate) => `${counts.get(candidate)} 项${toneLabel(candidate)}`).join(" · ");
  return { tone, label: toneLabel(tone), detail: detail || "等待状态" };
}

export function formatFaultCode(faultCode: number | undefined): string {
  if (faultCode == null || !Number.isFinite(faultCode)) return "—";
  const info = motorFaults[faultCode];
  if (!info) return String(faultCode);
  return faultCode === 0 ? `0 · ${info.name}` : `${faultCode} · ${info.name}`;
}

export function faultFailureReason(faultCode: number | undefined): string | undefined {
  if (faultCode == null || !Number.isFinite(faultCode) || faultCode === 0) return undefined;
  const info = motorFaults[faultCode];
  return info?.description ?? `未知故障码 ${faultCode}`;
}

export function formatAgentSummary(agent: AgentServiceStatus | null, agentError: string, agentChecked: boolean): {
  tone: StatusTone;
  summary: string;
} {
  if (!agentChecked && !agent && !agentError) {
    return { tone: "idle", summary: "检查中…" };
  }
  if (agentError) return { tone: "fail", summary: "检查失败" };
  if (isAgentOnline(agent)) return { tone: "ok", summary: "运行中" };
  if (agent) return { tone: "warn", summary: "未运行" };
  return { tone: "unknown", summary: "未知" };
}

export function activeControllers(rosControl: RosControlStatus | null): string[] {
  if (!controllerStatusFresh(rosControl)) return [];
  return rosControl.controllers.filter((controller) => controller.state === "active").map((controller) => controller.name);
}

export function buildUsbCard(input: {
  sshOk: boolean;
  usbProbe: UsbProbeStatus | null;
  usbChecked: boolean;
}): StatusCardModel {
  const { sshOk, usbProbe, usbChecked } = input;
  const refreshAction: StatusCardAction = {
    id: "usb-refresh",
    label: "刷新检测",
    kind: "refresh",
    disabled: !sshOk,
    disabledReason: sshOk ? undefined : "SSH 未就绪",
  };

  if (!sshOk) {
    return {
      id: "usb",
      title: "USB CDC / ACM",
      tone: "fail",
      summary: "SSH 未就绪",
      failureReason: "无法探测 USB：SSH 未连接或失败",
      rows: [
        { label: "MCU CDC", value: "—", tone: "idle" },
        { label: "串口", value: "—" },
        { label: "VID:PID", value: "0483:5740", tone: "idle" },
      ],
      actions: [refreshAction],
    };
  }

  if (!usbChecked && !usbProbe) {
    return {
      id: "usb",
      title: "USB CDC / ACM",
      tone: "idle",
      summary: "检查中…",
      rows: [
        { label: "MCU CDC", value: "检查中…", tone: "idle" },
        { label: "串口", value: "—" },
        { label: "VID:PID", value: "0483:5740", tone: "idle" },
      ],
      actions: [refreshAction],
    };
  }

  if (usbProbe?.error) {
    return {
      id: "usb",
      title: "USB CDC / ACM",
      tone: "fail",
      summary: "探测失败",
      failureReason: usbProbe.error,
      rows: [
        { label: "MCU CDC", value: "探测失败", tone: "fail" },
        { label: "串口", value: "—" },
        { label: "VID:PID", value: "0483:5740", tone: "fail" },
      ],
      actions: [refreshAction],
    };
  }

  const mcuOk = Boolean(usbProbe?.mcuPresent);
  const tone: StatusTone = mcuOk ? "ok" : "fail";
  const serial = usbProbe?.serialPath?.trim() || "";
  const vidPid = usbProbe?.mcuVidPid || "0483:5740";
  return {
    id: "usb",
    title: "USB CDC / ACM",
    tone,
    summary: mcuOk ? `MCU 已识别 · ${vidPid}` : "MCU 未插",
    detail: mcuOk
      ? `STM32 Virtual ComPort ${vidPid}${serial ? ` · ${serial}` : ""}`
      : undefined,
    failureReason: mcuOk ? undefined : "未检测到 VID:PID 0483:5740（STM32 Virtual ComPort / ttyACM）",
    rows: [
      { label: "MCU CDC", value: mcuOk ? `已识别 · ${vidPid}` : "未插", tone: mcuOk ? "ok" : "fail" },
      { label: "串口", value: serial || (mcuOk ? "未知" : "—"), tone: serial ? "ok" : mcuOk ? "unknown" : "idle" },
      { label: "VID:PID", value: vidPid, tone: mcuOk ? "ok" : "fail" },
    ],
    note: usbProbe?.rawLsusb ? `lsusb 摘录：${usbProbe.rawLsusb.split("\n").filter(Boolean).slice(0, 3).join(" · ")}` : undefined,
    actions: [refreshAction],
  };
}

export function buildClockSyncCard(value: ClockSyncStatus): StatusCardModel {
  const labels: Record<ClockSyncStatus["state"], string> = {
    waiting: "等待同步", synchronized: "时间已对齐", unsynchronized: "时间失步",
    stale: "状态过期", unsupported: "诊断不支持", disconnected: "未连接",
  };
  const tone: StatusTone = value.state === "synchronized" ? "ok"
    : value.state === "unsynchronized" ? "fail"
    : value.state === "stale" ? "warn"
    : value.state === "disconnected" ? "idle" : "unknown";
  const rows: StatusRow[] = [
    { label: "相对 Jetson", value: value.source_offset_ms === undefined ? "—"
      : `${value.source_offset_ms >= 0 ? "超前" : "落后"} ${Math.abs(value.source_offset_ms).toFixed(1)} ms` },
    { label: "反馈源", value: value.source_topic || "等待反馈源" },
    { label: "反馈接收帧龄", value: value.feedback_age_ms === undefined ? "—" : `${value.feedback_age_ms.toFixed(0)} ms` },
    { label: "时间代次", value: String(value.generation) },
  ];
  if (value.firmware?.supported) {
    rows.push({ label: "固件同步", value: value.firmware.synchronized === true ? "已同步" : value.firmware.synchronized === false ? "未同步" : "待确认" });
    if (value.firmware.sync_age_ms !== undefined) rows.push({ label: "距成功同步", value: `${value.firmware.sync_age_ms.toFixed(0)} ms` });
  }
  return {
    id: "clock-sync", title: "时钟同步", tone, summary: labels[value.state], rows,
    ...(tone === "fail" ? { failureReason: value.message } : { detail: value.message }),
  };
}

export function buildStatusCards(input: {
  trajectoryDrive?: TrajectoryDriveStatus;
  clockSync?: ClockSyncStatus;
  stage: string;
  sshOk: boolean;
  bridgeUp: boolean;
  localPort: number | null;
  remotePort: number;
  profile: ConnectionProfile;
  hello: BridgeHelloInfo | null;
  agentStatus: AgentServiceStatus | null;
  agentError: string;
  agentChecked: boolean;
  hardwareStatus: HardwareStatus | null;
  jointState: unknown;
  jointStateSample: TopicSample | undefined;
  jointStateTopic: string;
  rosControl: RosControlStatus | null;
  lastKnownDomainId: number | null;
  usbProbe?: UsbProbeStatus | null;
  usbChecked?: boolean;
  armMode?: ArmModeStatus | null;
  realsenseTopicSample?: TopicSample | undefined;
  vlaChunkSample?: TopicSample | undefined;
  actionBusy?: string | null;
  controlStopped?: boolean;
}): StatusCardModel[] {
  const {
    stage,
    sshOk,
    bridgeUp,
    localPort,
    remotePort,
    profile,
    hello,
    agentStatus,
    agentError,
    agentChecked,
    hardwareStatus,
    jointState,
    jointStateSample,
    jointStateTopic,
    rosControl,
    lastKnownDomainId,
    usbProbe = null,
    usbChecked = false,
    armMode = null,
    realsenseTopicSample,
    vlaChunkSample,
    actionBusy = null,
    controlStopped = false,
  } = input;

  const sessionUp = stage === "connected" || sshOk;
  const tunnelPort = localPort ?? profile.localPort;
  const rosReady = isRosReady(jointState);
  const busy = (id: string) => actionBusy === id;

  const sshCard: StatusCardModel = {
    id: "ssh",
    title: "SSH / 隧道",
    tone: stage === "connected" || (sshOk && bridgeUp) ? "ok" : sshOk ? "warn" : stage === "failed" ? "fail" : "idle",
    summary: sessionUp ? (stage === "connected" ? "会话已建立" : "SSH 已通过") : stage === "failed" ? "未建立" : "未连接",
    detail: sessionUp ? `localhost:${tunnelPort} → ${profile.host}:${remotePort}` : undefined,
    failureReason: stage === "failed" ? "SSH 或隧道未建立" : undefined,
    rows: [
      { label: "会话", value: stage === "connected" ? "已连接" : sessionUp ? "进行中" : "未连接", tone: stage === "connected" ? "ok" : "idle" },
      { label: "本地转发", value: `localhost:${tunnelPort}`, tone: stage === "connected" ? "ok" : "idle" },
      { label: "远端端口", value: String(remotePort) },
      { label: "主机", value: `${profile.host}${profile.username ? ` · ${profile.username}` : ""}` },
    ],
  };

  const bridgeConnected = bridgeUp || stage === "connected";
  const versionText = hello?.bridgeVersion
    ? `${hello.bridgeVersion}${hello.bridgeBuildId ? ` (${hello.bridgeBuildId})` : ""}`
    : "未知（等待 hello）";
  const domainHint = domainMismatchHint(profile.rosDomainId, lastKnownDomainId, defaultProfile.rosDomainId);
  const bridgeRows: StatusRow[] = [
    { label: "WS", value: bridgeConnected ? "已连接" : "未连接", tone: bridgeConnected ? "ok" : "idle" },
  ];
  if (hello?.bridgeVersion) {
    bridgeRows.push({ label: "bridge_version", value: hello.bridgeVersion, tone: "ok" });
  }
  if (hello?.bridgeBuildId) {
    bridgeRows.push({ label: "bridge_build_id", value: hello.bridgeBuildId, tone: "ok" });
  }
  if (hello?.rosDistro) {
    bridgeRows.push({ label: "ros_distro", value: hello.rosDistro, tone: "ok" });
  }
  bridgeRows.push(
    { label: "监听期望", value: `127.0.0.1:${remotePort}` },
    { label: "DDS Domain", value: String(profile.rosDomainId), tone: domainHint ? "warn" : "ok" },
  );
  if (domainHint || lastKnownDomainId != null) {
    bridgeRows.push({
      label: "Domain 提示",
      value: domainHint || (lastKnownDomainId == null ? "与默认一致" : `上次成功 ${lastKnownDomainId}`),
      tone: domainHint ? "warn" : "ok",
    });
  }
  const bridgeCard: StatusCardModel = {
    id: "bridge",
    title: "Bridge",
    tone: bridgeConnected
      ? (domainHint ? "warn" : "ok")
      : stage === "failed" ? "fail" : "idle",
    summary: bridgeConnected ? "WebSocket 已连接" : "未连接",
    detail: bridgeConnected && hello?.bridgeVersion
      ? `版本 ${versionText} · ROS_DOMAIN_ID=${profile.rosDomainId}`
      : bridgeConnected
        ? `ROS_DOMAIN_ID=${profile.rosDomainId}`
        : undefined,
    failureReason: !bridgeConnected && stage === "failed" ? "Bridge WebSocket 未连接" : undefined,
    rows: bridgeRows,
    note: domainHint || (hello ? undefined : "hello 尚未收到；版本字段待 Bridge 回包。"),
  };

  const agent = formatAgentSummary(agentStatus, agentError, agentChecked);
  const agentOnline = isAgentOnline(agentStatus);
  const agentRows: StatusRow[] = [
    { label: "服务", value: "micro-ros-agent-stm32h723.service" },
    { label: "Active", value: agentStatus ? `${agentStatus.activeState}/${agentStatus.subState}` : agentError ? "检查失败" : "—", tone: agent.tone },
    { label: "PID", value: agentStatus?.mainPid ? String(agentStatus.mainPid) : "—" },
    { label: "开机 / systemd", value: agentStatus?.unitFileState || "—" },
  ];
  if (agentStatus?.description) {
    agentRows.push({ label: "systemd 描述", value: agentStatus.description, tone: "ok" });
  }
  const agentCard: StatusCardModel = {
    id: "agent",
    title: "micro-ROS Agent",
    tone: agent.tone,
    summary: agent.summary,
    detail: agentOnline && agentStatus
      ? `${agentStatus.activeState}/${agentStatus.subState} · PID ${agentStatus.mainPid || "—"} · ${agentStatus.unitFileState || "—"}`
      : undefined,
    failureReason: agentError
      ? agentError
      : agentStatus && !agentOnline
        ? `服务未运行（${agentStatus.activeState}/${agentStatus.subState}）`
        : undefined,
    rows: agentRows,
    note: agentError || "Agent 重启走 systemctl restart；不刷写固件。",
    actions: [
      {
        id: "agent-restart",
        label: busy("agent-restart") ? "拉起中…" : "重新拉起",
        kind: "restart",
        disabled: !sshOk || busy("agent-restart"),
        disabledReason: !sshOk ? "SSH 未就绪" : busy("agent-restart") ? "操作进行中" : undefined,
      },
    ],
  };

  const hardwareReceived = Boolean(hardwareStatus);
  const faultCode = hardwareStatus?.fault_code;
  const holdNoFault = hardwareReceived && faultCode === 0 && isHardwareHold(hardwareStatus);
  const faultTone: StatusTone = !hardwareReceived
    ? "idle"
    : faultCode == null
      ? "unknown"
      : faultCode === 0
        ? holdNoFault
          ? "warn"
          : "ok"
        : "fail";
  const modeLabel = formatHardwareMode(hardwareStatus);
  let hardwareTone: StatusTone = "idle";
  if (hardwareReceived) {
    hardwareTone = faultCode && faultCode !== 0 ? "fail" : holdNoFault ? "warn" : "ok";
  } else if (bridgeConnected) {
    hardwareTone = "warn";
  }
  const hardwareCard: StatusCardModel = {
    id: "hardware",
    title: "Hardware",
    tone: hardwareTone,
    summary: hardwareReceived ? "已收到 HardwareStatus" : "未收到",
    detail: hardwareReceived && faultCode === 0
      ? (holdNoFault ? `HOLD · ${HOLD_GRAVITY_HINT}` : `无故障 · ${modeLabel}`)
      : hardwareReceived ? `${modeLabel}` : undefined,
    failureReason: faultFailureReason(faultCode),
    warning: holdNoFault ? HOLD_GRAVITY_HINT : undefined,
    rows: [
      { label: "HardwareStatus", value: hardwareReceived ? "已收到" : "未收到", tone: hardwareReceived ? "ok" : "idle" },
      { label: "fault_code", value: formatFaultCode(faultCode), tone: faultTone },
      { label: "mode", value: modeLabel, tone: hardwareReceived ? (holdNoFault ? "warn" : "ok") : "idle" },
      {
        label: "last_command_sequence",
        value: formatLastCommandSequence(hardwareStatus),
        tone: hardwareReceived && hardwareStatus?.last_command_sequence != null ? "ok" : "idle",
      },
      {
        label: "JointState",
        value: rosReady ? "有数据" : "未流动",
        tone: rosReady ? "ok" : "idle",
      },
    ],
  };

  const hz = jointStateSample?.hz;
  const count = jointStateSample?.count;
  const rosReadyCard: StatusCardModel = {
    id: "ros-ready",
    title: "ROS 就绪",
    tone: rosReady ? "ok" : bridgeConnected ? "warn" : "idle",
    summary: rosReady ? "JointState 冒烟通过" : "等待 JointState",
    detail: rosReady ? `${jointStateTopic} · ${formatHz(hz)}` : undefined,
    failureReason: bridgeConnected && !rosReady ? "尚未收到 JointState，Monitor/Motor 与 Teleop/Trajectory 一键启动暂不可用" : undefined,
    rows: [
      { label: "Topic", value: jointStateTopic },
      { label: "冒烟", value: rosReady ? "已收到" : "未收到", tone: rosReady ? "ok" : "idle" },
      { label: "频率", value: formatHz(hz), tone: hz && hz > 0 ? "ok" : "idle" },
      { label: "累计", value: count != null && count > 0 ? String(count) : "—" },
    ],
  };

  const actives = controlStopped ? [] : activeControllers(rosControl);
  const rosControlTone: StatusTone = controlStopped || !rosControl
    ? "idle"
    : !controllerStatusFresh(rosControl)
      ? "fail"
      : actives.length > 0
        ? "ok"
        : "warn";
  const rosControlCard: StatusCardModel = {
    id: "ros2-control",
    title: "ros2_control",
    tone: rosControlTone,
    summary: controlStopped ? "控制环境已退出（预期）" : !rosControl
      ? "检查中…"
      : !controllerStatusFresh(rosControl)
        ? controllerStatusLabel(rosControl)
        : actives.length > 0
          ? `${actives.length} 个 active`
          : "无 active Controller",
    detail: actives.length > 0 ? actives.join(", ") : undefined,
    failureReason: !controlStopped && rosControl && !controllerStatusFresh(rosControl) ? rosControl.message || "Controller Manager 不可用" : undefined,
    rows: [
      { label: "Manager", value: rosControl?.manager ?? "/controller_manager" },
      { label: "可用", value: controlStopped ? "否（已按请求退出）" : rosControl ? (controllerStatusFresh(rosControl) ? "是" : "否") : "—", tone: controlStopped ? "idle" : controllerStatusFresh(rosControl) ? "ok" : rosControl ? "fail" : "idle" },
      { label: "Active", value: actives.length > 0 ? actives.join(", ") : "—", tone: actives.length > 0 ? "ok" : "idle" },
      { label: "全部", value: controllerStatusFresh(rosControl) ? String(rosControl.controllers.length) : "—" },
    ],
    note: controlStopped ? "输出关闭、旧控制环境清理均已核验；Controller Manager 此时离线属预期。" : rosControl?.message || undefined,
  };

  const usbCard = buildUsbCard({ sshOk, usbProbe, usbChecked });


  const modeKnown = controlStopped || controllerStatusFresh(rosControl);
  const teleopControllerActive = isArmTeleopControllerActive(rosControl);
  const teleopActive = !controlStopped && teleopControllerActive;
  const teleopGravityWarn = gravityInactiveWarning(teleopActive, rosControl);
  const teleopCard: StatusCardModel = {
    id: "teleop",
    title: "Teleop",
    tone: !sshOk ? "idle" : teleopActive ? (teleopGravityWarn ? "warn" : "ok") : "idle",
    summary: !sshOk ? "SSH 未就绪" : !modeKnown ? "待确认" : teleopActive ? "运行中" : "未运行",
    detail: teleopActive
      ? (armMode?.teleopPid
        ? `PID ${armMode.teleopPid} · ${ARM_TELEOP_CONTROLLER}`
        : ARM_TELEOP_CONTROLLER)
      : undefined,
    rows: [
      { label: "状态", value: !modeKnown ? "待确认" : teleopActive ? "运行中" : "未运行", tone: teleopActive ? "ok" : "idle" },
      { label: "PID", value: armMode?.teleopPid ? String(armMode.teleopPid) : "—" },
      { label: "脚本", value: "scripts/start_arm_teleop.sh" },
      { label: "控制器", value: ARM_TELEOP_CONTROLLER, tone: teleopControllerActive ? "ok" : teleopActive ? "warn" : "idle" },
      gravityCompensationRow({ rosControl, modeActive: teleopActive }),
    ],
    note: armMode?.message || "由上方模式区启动；切换前安全回零、关闭输出并清理旧控制进程。",
    warning: teleopGravityWarn,
  };


  const preset = !controlStopped && input.trajectoryDrive?.managed ? identificationPreset(input.trajectoryDrive) : undefined;
  const gravityId = preset === "gravity-id" || preset === "gravity-pos-vel-id";
  const controller = gravityId ? "gravity_id_arm_controller" : ARM_TRAJECTORY_CONTROLLER;
  const presetIssue = preset ? identificationIssue(preset, input.trajectoryDrive, rosControl) : "";
  const trajControllerActive = gravityId ? controllerStatusFresh(rosControl) && rosControl.controllers.some(c =>
    c.name.replace(/^\//, "") === controller && c.state === "active") : isArmTrajectoryControllerActive(rosControl);
  const trajActive = !controlStopped && trajControllerActive;
  const driveMode = trajectoryDriveMode(input.trajectoryDrive);
  const posVel = driveMode === "POS_VEL";
  const driveFeedback = trajectoryDriveFeedback(input.trajectoryDrive);
  const trajGravityWarn = preset ? presetIssue || undefined : input.trajectoryDrive?.managed && driveFeedback !== "驱动已就绪" ? driveFeedback : posVel ? (isGravityCompensationActive(rosControl) ? "POS_VEL 不允许同时启用重力补偿" : undefined) : gravityInactiveWarning(trajActive, rosControl);
  const trajectoryCard: StatusCardModel = {
    id: "trajectory",
    title: preset ? identificationNames[preset] : "Trajectory / MoveIt",
    tone: !sshOk ? "idle" : trajActive ? (trajGravityWarn ? "warn" : "ok") : "idle",
    summary: !sshOk ? "SSH 未就绪" : !modeKnown ? "待确认" : trajActive ? "运行中" : "未运行",
    detail: trajActive
      ? `PID ${armMode?.trajectoryPid || "—"} · ${controller}`
      : undefined,
    rows: [
      { label: "状态", value: !modeKnown ? "待确认" : trajActive ? "运行中" : "未运行", tone: trajActive ? "ok" : "idle" },
      { label: "PID", value: armMode?.trajectoryPid ? String(armMode.trajectoryPid) : "—" },
      { label: "启动", value: preset ? (preset === "gravity-pos-vel-id" ? "专用 JTC + POS_VEL + 只读采样" : gravityId ? "专用 JTC + MIT + 重力辨识" : "JTC + MIT + 重力补偿 + MoveIt 模型") : posVel ? "JTC + POS_VEL + MoveIt" : driveMode === "MIT" ? "JTC + MIT + gravity + MoveIt" : "JTC + MoveIt（驱动模式待核验）" },
      { label: "驱动反馈", value: driveFeedback, tone: driveFeedback === "驱动已就绪" ? "ok" : "warn" },
      { label: "控制器", value: controller, tone: trajControllerActive ? "ok" : trajActive ? "warn" : "idle" },
      { label: "互斥", value: "与 Teleop/VLA 互斥" },
      gravityId ? { label: "辨识控制器", value: presetIssue || "gravity_identification_controller", tone: presetIssue ? "warn" : "ok" } :
      posVel ? { label: "重力补偿", value: "POS_VEL 模式停用", tone: "idle" } : gravityCompensationRow({ rosControl, modeActive: trajActive }),
    ],
    note: preset ? "预设仅建立保持，请在辨识页单独确认运动。两类任务均无避障规划。" : "由上方模式区选择 MIT / POS_VEL；核验实际驱动后启动，不续跑旧轨迹。",
    warning: trajGravityWarn,
  };

  const teachingActive = !controlStopped && Boolean(armMode?.teachingRunning) && teachingControllersReady(rosControl);
  const teachingCard: StatusCardModel = {
    id: "teaching", title: "拖动示教", tone: teachingActive ? "ok" : "idle",
    summary: teachingActive ? "六轴柔顺 · 夹爪手动拨动" : "未运行",
    rows: [gravityCompensationRow({ rosControl, modeActive: teachingActive }),
      { label: "六轴", value: "零位置刚度 + 阻尼；不跟踪位置目标" },
      { label: "夹爪", value: "零主动输出 · 米制标定" }],
    note: "可到 Motion 保存当前姿态；不自动录制连续轨迹。退出前必须支撑机械臂，不会主动回零。",
  };
  const rsUsb = usbProbe && !usbProbe.error ? usbProbe.realsensePresent : undefined;
  const rsNode = Boolean(armMode?.realsenseRunning);
  const rsManaged = rsNode && Boolean(armMode?.realsensePid);
  // Reuse a recent Topics sample only. Status never adds a camera subscription.
  const rsFrame = (realsenseTopicSample?.data as { header?: { frame_id?: string } } | null)?.header?.frame_id;
  const rsAge = realsenseTopicSample ? performance.now() - realsenseTopicSample.lastAt : Infinity;
  const rsFresh = rsAge >= 0 && rsAge < 1000;
  const rsTopicOk = rsFresh && rsFrame === D435I_OPTICAL_FRAME;
  const rsSample = !rsFresh ? "无近期采样" : !rsTopicOk ? "光学帧不匹配"
    : realsenseTopicSample && realsenseTopicSample.hz > 0 ? formatHz(realsenseTopicSample.hz) : "已收到";
  const rsBusy = busy("realsense-restart");
  const rsBlocked = !sshOk || stage !== "connected" ? "请先连接 Jetson"
    : hello?.runtimeGateway ? "请在 Jetson Runtime 环境中管理相机"
    : rsBusy ? "操作进行中" : rsNode && !rsManaged ? "外部启动，请在原终端管理" : undefined;
  let rsTone: StatusTone = "idle";
  let rsSummary = "未知";
  let rsFailure: string | undefined;
  if (!sshOk) {
    rsSummary = "SSH 未就绪";
  } else if (rsUsb === undefined) {
    rsTone = "unknown";
    rsSummary = usbProbe?.error ? "USB 检查失败" : "等待 USB 检测";
  } else if (!rsUsb && usbProbe?.rawLsusb.toLowerCase().includes("2bc5:0840")) {
    rsSummary = "未连接外置相机";
  } else if (!rsUsb) {
    rsTone = "fail";
    rsSummary = "未检测到 D435i";
  } else if (rsFresh && !rsTopicOk) {
    rsTone = "warn";
    rsSummary = "RGB 光学帧不匹配";
    rsFailure = "请检查外置相机话题的发布者和 frame_id";
  } else if (rsNode || rsTopicOk) {
    rsTone = "ok";
    rsSummary = rsTopicOk ? "已收到外置 RGB" : "节点运行中";
  } else {
    rsTone = "warn";
    rsSummary = armMode ? "USB 已连接，等待启动" : "USB 已连接，等待节点检查";
  }
  const realsenseCard: StatusCardModel = {
    id: "realsense",
    title: "RealSense D435i · 眼在手外",
    tone: rsTone,
    summary: rsSummary,
    failureReason: rsFailure,
    rows: [
      { label: "USB 8086:0b3a", value: rsUsb === undefined ? "待确认" : rsUsb ? "已识别" : "未连接", tone: rsUsb ? "ok" : "idle" },
      { label: "节点", value: rsNode ? (rsManaged ? `运行中 · PID ${armMode?.realsensePid}` : "外部运行") : armMode ? "未运行" : "待确认", tone: rsNode ? "ok" : "idle" },
      { label: "RGB 话题", value: D435I_RGB_TOPIC },
      { label: "Topics 采样", value: rsSample, tone: rsTopicOk ? "ok" : "idle" },
    ],
    note: "独立启动外置 D435i，保留腕部相机。启动时核验 RGB 和对齐深度。",
    actions: [
      {
        id: "realsense-restart",
        label: rsBusy ? "启动中…" : rsNode ? "重启 D435i" : "启动 D435i",
        kind: "restart",
        disabled: Boolean(rsBlocked),
        disabledReason: rsBlocked,
      },
    ],
  };


  const vlaActive = isVlaControllerActive(rosControl);
  const vlaHz = vlaChunkSample?.hz;
  const vlaChunkOk = Boolean(vlaHz && vlaHz > 0);
  const fwTrack = isHardwareTrack(hardwareStatus);
  const fwHold = isHardwareHold(hardwareStatus);
  let vlaTone: StatusTone = "idle";
  let vlaSummary = "未知";
  let vlaDetail: string | undefined;
  let vlaFailure: string | undefined;
  let vlaWarning: string | undefined = VLA_ONE_CLICK_RISK_WARNING;
  if (controlStopped) {
    vlaTone = "idle";
    vlaSummary = "未运行";
    vlaWarning = undefined;
  } else if (!sshOk) {
    vlaTone = "idle";
    vlaSummary = "SSH 未就绪";
  } else if (!rosControl) {
    vlaTone = "idle";
    vlaSummary = "待确认";
  } else if (!controllerStatusFresh(rosControl)) {
    vlaTone = "fail";
    vlaSummary = controllerStatusLabel(rosControl);
    vlaFailure = rosControl.message || "无法查询控制器，无法判断 VLA 状态";
  } else if (vlaActive) {
    if (fwTrack) {
      vlaTone = "ok";
      vlaSummary = vlaChunkOk ? `TRACK · ${formatHz(vlaHz)}` : "TRACK · 控制器 active";
      vlaDetail = vlaChunkOk
        ? `${VLA_POSITION_CONTROLLER} · TRACK · ${VLA_CHUNK_TOPIC} ${formatHz(vlaHz)}`
        : `${VLA_POSITION_CONTROLLER} active · 固件 TRACK`;
      vlaWarning = undefined;
    } else if (fwHold || hardwareStatus) {
      vlaTone = "warn";
      vlaSummary = "控制器 active · 固件未 TRACK";
      vlaDetail = `固件 ${formatHardwareMode(hardwareStatus)}（期望 TRACK；HOLD/safe_stop 闩锁未解除）`;
      vlaWarning = "VLA 控制器已切换，但固件仍非 TRACK；请确认未卡在 safe_stop/HOLD。";
    } else {
      vlaTone = "ok";
      vlaSummary = vlaChunkOk ? `运行中 · ${formatHz(vlaHz)}` : "控制器 active";
      vlaDetail = vlaChunkOk
        ? `${VLA_POSITION_CONTROLLER} · ${VLA_CHUNK_TOPIC} ${formatHz(vlaHz)}`
        : `${VLA_POSITION_CONTROLLER} active · 等待 ${VLA_CHUNK_TOPIC}`;
    }
  } else {
    vlaTone = "idle";
    vlaSummary = "未运行";
  }
  const vlaGravityWarn = gravityInactiveWarning(vlaActive, rosControl);
  if (vlaActive && vlaGravityWarn && vlaTone === "ok") {
    vlaTone = "warn";
  }
  let mergedVlaWarning = vlaWarning;
  if (vlaActive && vlaGravityWarn) {
    if (!mergedVlaWarning || mergedVlaWarning === VLA_ONE_CLICK_RISK_WARNING) {
      mergedVlaWarning = vlaGravityWarn;
    } else if (!mergedVlaWarning.includes(GRAVITY_COMPENSATION_CONTROLLER)) {
      mergedVlaWarning = `${mergedVlaWarning}；${vlaGravityWarn}`;
    }
  }
  const vlaRows: StatusRow[] = [
    {
      label: "控制器",
      value: vlaActive ? "active" : controllerStatusFresh(rosControl) ? "inactive" : controlStopped ? "inactive" : "待确认",
      tone: vlaActive ? "ok" : "idle",
    },
    { label: "名称", value: VLA_POSITION_CONTROLLER },
    {
      label: "Chunk Topic",
      value: vlaChunkOk ? formatHz(vlaHz) : VLA_CHUNK_TOPIC,
      tone: vlaChunkOk ? "ok" : "idle",
    },
    gravityCompensationRow({ rosControl, modeActive: vlaActive }),
  ];
  if (vlaActive) {
    vlaRows.push({
      label: "固件闩锁",
      value: fwTrack ? "TRACK" : fwHold ? "HOLD / safe_stop" : formatHardwareMode(hardwareStatus),
      tone: fwTrack ? "ok" : "warn",
    });
  }
  const vlaCard: StatusCardModel = {
    id: "vla",
    title: "VLA",
    tone: vlaTone,
    summary: vlaSummary,
    detail: vlaDetail,
    failureReason: vlaFailure,
    rows: vlaRows,
    note: `Scheme B：外部推理 → ${VLA_CHUNK_TOPIC} → ${VLA_POSITION_CONTROLLER}；并行 ${GRAVITY_COMPENSATION_CONTROLLER}。由上方模式条启停。`,
    warning: mergedVlaWarning,
  };

  return [
    sshCard,
    bridgeCard,
    agentCard,
    hardwareCard,
    rosReadyCard,
    rosControlCard,
    usbCard,
    teleopCard,
    trajectoryCard,
    teachingCard,
    vlaCard,
    realsenseCard,
    ...(input.clockSync ? [buildClockSyncCard(input.clockSync)] : []),
  ];
}

export type StatusQuickAction = {
  id: IdentificationMode | "teleop" | "trajectory" | "vla" | "teaching" | "stop" | "disable-stop";
  label: string;
  disabled?: boolean;
  disabledReason?: string;
};

export function buildStatusQuickActions(input: {
  sshOk: boolean;
  rosReady: boolean;
  actionBusy?: string | null;
  vlaActive?: boolean;
  hardwareStatus?: { fault_code?: number } | null;
}): StatusQuickAction[] {
  const fault11Reason = fault11StartBlockReason(input.hardwareStatus);
  const gateOk = input.sshOk && input.rosReady && !fault11Reason;
  const reason = !input.sshOk
    ? "SSH 未就绪"
    : !input.rosReady
      ? "等待 JointState"
      : fault11Reason;
  const busy = input.actionBusy;
  const modeBusy = busy === "teaching-restart" || busy === "teleop-restart" || busy === "trajectory-restart" || busy === "vla-start" || busy === "vla-stop" || busy === "arm-stop";
  return [
    {
      id: "teleop",
      label: "Teleop",
      disabled: !gateOk || modeBusy,
      disabledReason: reason || (modeBusy ? "操作进行中" : undefined),
    },
    {
      id: "trajectory",
      label: "Trajectory",
      disabled: !gateOk || modeBusy,
      disabledReason: reason || (modeBusy ? "操作进行中" : undefined),
    },
    {
      id: "teaching",
      label: "拖动示教",
      disabled: !gateOk || modeBusy,
      disabledReason: reason || (modeBusy ? "操作进行中" : undefined),
    },
    {
      id: "vla",
      label: "VLA",
      disabled: !gateOk || modeBusy,
      disabledReason: reason || (modeBusy ? "操作进行中" : undefined),
    },
    ...(["gravity-id", "gravity-pos-vel-id", "friction-id"] as const).map(id => ({
      id, label: identificationNames[id], disabled: !gateOk || modeBusy,
      disabledReason: reason || (modeBusy ? "操作进行中" : undefined),
    })),
    {
      id: "stop",
      label: busy === "arm-stop" || busy === "vla-stop" ? "停止中…" : "停止",
      disabled: !input.sshOk || modeBusy,
      disabledReason: !input.sshOk ? "SSH 未就绪" : busy === "arm-stop" || busy === "vla-stop" ? "操作进行中" : undefined,
    },
    {
      id: "disable-stop",
      label: "解除输出",
      disabled: !input.sshOk || modeBusy,
      disabledReason: !input.sshOk ? "SSH 未就绪" : modeBusy ? "操作进行中" : "需要现场支撑机械臂，DISABLE 后电机不再输出",
    },
  ];
}

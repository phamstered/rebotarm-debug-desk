import { useBridgeRecovery } from "./bridgeRecoveryLogic";
import { terminalPublish } from "./terminalLogLogic";
import {useOperationNotice} from "./useOperationNotice";
import { Terminal } from "./Terminal";
import { TerminalLink } from "./TerminalLink";
import { operationFailureSummary, reportOperationFailure, useTerminalMessage, useTerminalLines } from "./terminalLogLogic";
import { IconButton, ActionButton } from "./ActionButton";
import { NativePageActions, NativePageActionsContext } from "./NativePageActions";
import { ownsPagePreference, usePagePreference } from "./pagePreferences";
import { NativeWorkspaceHost, NativeOfflineWorkspace } from "./NativeWorkspace";
import { useMotionNavigation, pageWindowVisible, nativeDesktop, useNativeWorkspace, useNativePageSession, useNativeMainRecovery } from "./nativeWorkspaceLogic";
import { sharedBagStatus } from "./nativeRosbagLogic";
import { useNativeObservations, observationValue } from "./nativeObservationsLogic";
import { UrdfInspectorPage } from "./UrdfInspectorPage";
import { ARM_ERROR_CONTROLLER_TOPIC, EMPTY_MOTION_ERROR_STATUS, MotionErrorSampler, clearMotionErrorPoints, hasMotionErrorPanels, type MotionErrorStatus } from "./motionErrorMonitorLogic";
import { captureTeachingPose, TEACHING_FEEDBACK_TOPIC, teachingControllersReady } from "./teachingLogic";
import { MotionPage, type RobotViewMode } from "./MotionPage";
import { TopicsPage } from "./TopicsPage";
import { ControllerList } from "./ControllerList";
import { MotionControllersPanel } from "./MotionControllersPanel";
import { ControllerManagerPanel } from "./ControllerManagerPanel";
import { RobotRuntimePanel } from "./RobotRuntimePanel";
import { useRosControllers } from "./useRosControllers";
import { controllerStatusFresh, controllerStatusLabel } from "./controllersInfoLogic";
import { MotionGroupsPage } from "./MotionGroupsPage";
import { useMotionGroups } from "./useMotionGroups";
import { MotionLayoutProvider } from "./MotionLayout";
import { loadAppPage, loadMotionTab, loadMotionSidebar } from "./appNavigationLogic";
import type { MotionTab } from "./appNavigationLogic";
import { appendDeployLog } from "./deployLogLogic";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { BridgeClient, type BridgeHello } from "./bridge";
import { bridgeReceivedAt } from "./nativeBridgeLogic";
import robotConsoleIcon from "./assets/robot-console-icon.png";
import { AppNav } from "./AppNav";
import { HandeyeCalibrationPage, useHandeyeSession } from "./HandeyeCalibrationPage";
import { DataCollectionPage } from "./DataCollectionPage";
import type { AppPage } from "./AppNav";
import { identificationControllers, isIdentification, type IdentificationMode } from "./identificationModeLogic";
import { GravityIdentificationPage } from "./GravityIdentificationPage";
import { MotorPage } from "./MotorPage";
import { MonitorPage } from "./MonitorPage";
import { useNativeMonitor } from "./useNativeMonitor";
import { useBrowserMonitorSubscriptions } from "./useBrowserMonitorSubscriptions";
import { useMonitorWorkspace, clearMonitorSamples } from "./useMonitorWorkspace";
import { monitorCaptureConfig, MonitorReplay, applyMonitorReplay } from "./nativeMonitorLogic";
import { PositionPage } from "./PositionPage";
import { useWorkspacePreference } from "./workspacePreferences";
import { SavePoseDialog } from "./SavePoseDialog";
import { useClockSync } from "./clockSyncLogic";
import { positionMotionBusy, usePositionMotion } from "./positionMotionLogic";
import { captureCurrentArmPose, nextCapturedPoseName, profileKeyFor, type PositionDraft } from "./positionLogic";
import { usePositions } from "./usePositions";
import previewUrdf from "./testFixtures/rebotarm-kinematics.urdf?raw";
import type { TrajectoryDriveRequest } from "./TrajectoryDriveControl";
import { StatusPage } from "./StatusPage";
import { useArmModeWorkflow } from "./armModeWorkflowLogic";
import type { BridgeHelloInfo, StatusCardAction, StatusCardModel } from "./statusLogic";
import { D435I_RGB_TOPIC } from "./imageTopicLogic";
import { formatHardwareMode, isFault11Latched } from "./statusLogic";
import { createCommandPayload, motorFaultText } from "./motorLogic";
import { hardwareFaultEvent } from "./motorModeLogLogic";
import { TopicInspector } from "./TopicInspector";
import { addFieldsToSeries } from "./dataGraphLogic";
import type { AgentServiceStatus, ArmModeStatus, BridgeEnvelope, ConnectionProfile, HardwareStatus, RemoteActionResult, RosbagPlayStatus, RosbagStatus, TopicInfo, UsbProbeStatus } from "./types";
import {
  addMonitorDashboard,
  addSeriesToDashboardPanel,
  clearDashboardPanels,
  deleteMonitorDashboard,
  loadMonitorWorkspace,
  removePanelFromDashboard,
  renameMonitorDashboard,
  resetDashboardPanelLayouts,
  selectMonitorDashboard,
  setMonitorCompactType,
  setMonitorLayoutLocked,
  updateDashboardLayout,
  updatePanelChart,
  updateMonitorFromMessage,
} from "./monitorLogic";
import type { MonitorWorkspace } from "./monitorLogic";
import { resolveMonitorSampleTimeMs } from "./monitorTimeline";
import { createTrajectoryPayload, findActiveTrajectoryController, trajectoryJointNames, trajectoryStateTopic, TRAJECTORY_FEEDBACK_MAX_AGE_MS } from "./trajectoryLogic";
import { UrdfViewer } from "./UrdfViewer";
import type { RgbdColorMode } from "./RgbdPointCloud";
import { supportsDetectionSource, useRgbdStream } from "./rgbdStreamLogic";
import { OBJECT_PREVIEW_RATE_HINT } from "./objectDetectionLogic";
import type { TrajectorySendRequest } from "./UrdfViewer";
import {
  applyRecentHostToProfile,
  bridgeVersionBadgeLabel,
  bridgeVersionBadgeTone,
  checkBridgeVersion,
  CONNECT_STEPS,
  connectStepStatus,
  defaultPanelState,
  defaultSidebarState,
  deriveConnectStatusLights,
  domainMismatchHint,
  formatBridgeVersionLabel,
  formatConnectError,
  formatConnectHistoryLine,
  isAgentOnline,
  isRosReady,
  loadConnectHistory,
  loadLastKnownDomainId,
  loadNavigateStatusOnConnect,
  loadPanelState,
  loadProfile,
  loadRecentHosts,
  loadSidebarState,
  nextTopicSample,
  rememberConnectHistory,
  rememberLastKnownDomainId,
  rememberSuccessfulHost,
} from "./appLogic";
import type { BridgeVersionCheck, CollapsiblePanel, ConnectHistory, ConnectStepId, PanelState, RecentHost, TopicSample } from "./appLogic";
import { clamp, defaultLayoutSizes, loadLayoutSizes, resizeColumn, resizeSplit } from "./layoutLogic";
import type { LayoutSizes } from "./layoutLogic";
import { buildDiagnosticsSnapshot, loadToolbarSettings } from "./toolbarLogic";
import type { ToolbarSettings } from "./toolbarLogic";
import {
  VLA_CHUNK_MESSAGE_TYPE,
  VLA_CHUNK_TOPIC,
  VLA_POSITION_CONTROLLER,
  isVlaControllerActive,
  isArmTeleopControllerActive,
  isArmTrajectoryControllerActive,
  vlaStartVerificationFailure,
} from "./vlaLogic";

type Stage = "idle" | "ssh" | "tunnel" | "bridge" | "upgrading" | "connected" | "failed";
const TopicGraph = lazy(() => import("./TopicGraph").then((module) => ({ default: module.TopicGraph })));

const stageNames: Record<Stage, string> = {
  idle: "未连接",
  ssh: "检查 SSH",
  tunnel: "建立会话",
  bridge: "连接 Bridge",
  upgrading: "升级 Bridge",
  connected: "已连接",
  failed: "连接失败",
};

const STATUS_LIGHT_LABELS = {
  ssh: "SSH",
  bridge: "Bridge",
  agent: "Agent",
  hardware: "HardwareStatus",
} as const;

function ConnectStatusStrip({
  lights,
  domainHint,
  rosReady,
  compact = false,
  versionCheck = null,
  onVersionClick,
  faultCode,
  faultMode,
  onFaultClick,
}: {
  lights: ReturnType<typeof deriveConnectStatusLights>;
  domainHint: string;
  rosReady?: boolean;
  compact?: boolean;
  versionCheck?: BridgeVersionCheck | null;
  onVersionClick?(): void;
  faultCode?: number | null;
  faultMode?: string | number | null;
  onFaultClick?(): void;
}) {
  const versionLabel = bridgeVersionBadgeLabel(versionCheck);
  const versionTone = bridgeVersionBadgeTone(versionCheck);
  const showFault = typeof faultCode === "number" && Number.isFinite(faultCode) && faultCode !== 0;
  const faultTitle = showFault
    ? `fault_code=${motorFaultText(faultCode)}${faultMode != null && faultMode !== "" ? ` · mode=${faultMode}` : ""} · 点击查看 Status Hardware`
    : "";
  return (
    <div className={`connect-status-strip ${compact ? "compact" : ""}`} role="group" aria-label="连接状态灯">
      {(Object.keys(STATUS_LIGHT_LABELS) as Array<keyof typeof STATUS_LIGHT_LABELS>).map((key) => (
        <span key={key} className={`status-light ${lights[key]}`} title={`${STATUS_LIGHT_LABELS[key]}：${lights[key]}`}>
          <i aria-hidden="true" />
          <span>{STATUS_LIGHT_LABELS[key]}{lights[key] === "ok" ? " OK" : lights[key] === "fail" ? " 失败" : lights[key] === "warn" ? " 异常" : lights[key] === "pending" ? "…" : ""}</span>
        </span>
      ))}
      {typeof rosReady === "boolean" && (
        <span className={`status-light ${rosReady ? "ok" : "pending"}`} title={rosReady ? "JointState 已收到，ROS 就绪" : "等待 JointState"}>
          <i aria-hidden="true" />
          <span>{rosReady ? "ROS 就绪" : "等待 JointState"}</span>
        </span>
      )}
      {versionLabel && (
        onVersionClick && versionCheck && versionCheck.status !== "match" ? (
          <button
            type="button"
            className={`status-light bridge-version-badge ${versionTone} clickable`}
            title={`${versionLabel} · 点击查看升级提示`}
            onClick={onVersionClick}
          >
            <i aria-hidden="true" />
            <span>{versionLabel}</span>
          </button>
        ) : (
          <span className={`status-light bridge-version-badge ${versionTone}`} title={versionLabel}>
            <i aria-hidden="true" />
            <span>{versionLabel}</span>
          </span>
        )
      )}
      {showFault && (
        onFaultClick ? (
          <button
            type="button"
            className="status-light fault-chip fail clickable"
            title={faultTitle}
            onClick={onFaultClick}
          >
            <i aria-hidden="true" />
            <span>Fault {faultCode}{faultMode != null && faultMode !== "" ? ` · mode ${faultMode}` : ""}</span>
          </button>
        ) : (
          <span className="status-light fault-chip fail" title={faultTitle}>
            <i aria-hidden="true" />
            <span>Fault {faultCode}</span>
          </span>
        )
      )}
      {domainHint && <span className="domain-hint" title={domainHint}>⚠ {domainHint}</span>}
    </div>
  );
}

function ConnectStepProgress({
  stage,
  failedStep,
  agentChecked,
}: {
  stage: Stage;
  failedStep: ConnectStepId | null;
  agentChecked: boolean;
}) {
  return (
    <ol className="connect-step-progress" aria-label="连接步骤">
      {CONNECT_STEPS.map((step, index) => {
        const status = connectStepStatus(step.id, stage, failedStep, agentChecked);
        return (
          <li key={step.id} className={`connect-step ${status}`} aria-current={status === "current" ? "step" : undefined}>
            <span className="connect-step-index">{index + 1}</span>
            <span className="connect-step-label">{step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function PanelTitle({
  title,
  meta,
  expanded,
  onToggle,
  onRefresh,
  onCollapseSidebar,
  collapseSidebarLabel,
  refreshing = false,
  className = "",
}: {
  title: string;
  meta: string;
  expanded: boolean;
  onToggle(): void;
  onRefresh?(): void;
  onCollapseSidebar?(): void;
  collapseSidebarLabel?: string;
  refreshing?: boolean;
  className?: string;
}) {
  return (
    <div className={`panel-title ${className}`}>
      <strong>{title}</strong>
      <div className="panel-title-actions">
        <span className="panel-meta">{meta}</span>
        {onCollapseSidebar && <button className="sidebar-rail-toggle" type="button" aria-label={collapseSidebarLabel} title={collapseSidebarLabel} onClick={onCollapseSidebar}>{collapseSidebarLabel === "收起右侧栏" ? "›" : "‹"}</button>}
        {onRefresh && (
          <IconButton icon="refresh" label={`刷新${title}`} busy={refreshing}
            size="compact" className={`panel-refresh ${refreshing ? "refreshing" : ""}`}
            type="button"
            title={`刷新 ${title}`}
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={onRefresh}
          />
        )}
        <button
          className="panel-toggle"
          type="button"
          aria-expanded={expanded}
          aria-label={`${expanded ? "收起" : "展开"}${title}`}
          title={`${expanded ? "收起" : "展开"} ${title}`}
          onClick={onToggle}
        >
          {expanded ? "−" : "+"}
        </button>
      </div>
    </div>
  );
}

function ResizeHandle({
  orientation,
  label,
  value,
  minimum = 0,
  maximum = 100,
  className,
  onPointerDown,
  onKeyDown,
}: {
  orientation: "horizontal" | "vertical";
  label: string;
  value: number;
  minimum?: number;
  maximum?: number;
  className: string;
  onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void;
  onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void;
}) {
  return (
    <div
      className={`resize-handle ${className}`}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={Math.round(value)}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
   />
  );
}

function ModalShell({ title, onClose, children, actions }: { title: string; onClose(): void; children: ReactNode; actions: ReactNode }) {
  return (
    <div className="modal-backdrop">
      <section className="toolbar-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="toolbar-modal-title"><strong>{title}</strong><IconButton icon="close" label={`关闭${title}`} type="button" onClick={onClose} /></div>
        <div className="toolbar-modal-content">{children}</div>
        <div className="toolbar-modal-actions">{actions}</div>
      </section>
    </div>
  );
}

function ProfileForm({ profile, onChange }: { profile: ConnectionProfile; onChange(profile: ConnectionProfile): void }) {
  const field = <K extends keyof ConnectionProfile>(key: K, value: ConnectionProfile[K]) =>
    onChange({ ...profile, [key]: value });
  return (
    <div className="profile-form">
      <div className="profile-grid">
        <label>SSH 主机<input value={profile.host} onChange={(e) => field("host", e.target.value)} placeholder="jetson 或 user@192.168.x.x" /></label>
        <label>SSH 用户名<input value={profile.username} onChange={(e) => field("username", e.target.value)} placeholder="使用 ~/.ssh/config" /></label>
        <label>SSH 端口<input type="number" value={profile.sshPort} onChange={(e) => field("sshPort", Number(e.target.value))} /></label>
        <label>私钥路径<input value={profile.identityFile} onChange={(e) => field("identityFile", e.target.value)} placeholder="使用 SSH Agent / config" /></label>
      </div>
      <details className="profile-advanced">
        <summary>高级</summary>
        <div className="profile-grid profile-advanced-grid">
          <label>远端 Bridge 端口<input type="number" min="1" max="65535" value={profile.remotePort} onChange={(e) => field("remotePort", Number(e.target.value))} /></label>
          <label>连接时启动 host Bridge<input type="checkbox" checked={profile.bridgeAutoStart !== false} onChange={(e) => field("bridgeAutoStart", e.target.checked)} /></label>
          <label>ROS_DOMAIN_ID<input type="number" value={profile.rosDomainId} onChange={(e) => field("rosDomainId", Number(e.target.value))} /></label>
          <label>ROS 环境脚本<input value={profile.rosSetupScript} onChange={(e) => field("rosSetupScript", e.target.value)} placeholder="/path/to/install/setup.bash" /></label>
          <div className="profile-preview-options">
            <label>RGBD 启用<input type="checkbox" checked={profile.rgbdEnabled} onChange={(e) => field("rgbdEnabled", e.target.checked)} /></label>
            <label title="仅用于可信内网。图像、点云预览和三维框通过明文 WebSocket 直连，失败时回退 SSH 隧道。控制仍经 SSH，重连生效。">内网直连预览（明文）<input type="checkbox" checked={profile.lanPreview !== false} onChange={e => field("lanPreview", e.target.checked)} /></label>
            <label title="需 Jetson 另行启用。普通 RGBD 优先使用加密 QUIC，三维框与回退走所选 WebSocket 链路，重连生效。">QUIC 预览（实验性）<input type="checkbox" checked={profile.quicPreview === true} onChange={e => field("quicPreview", e.target.checked)} /></label>
          </div>
          <label>RGB Topic<input value={profile.rgbdRgbTopic} onChange={(e) => field("rgbdRgbTopic", e.target.value)} placeholder="/cameras/left_arm/wrist/color/image_raw" /></label>
          <label>Depth Topic<input value={profile.rgbdDepthTopic} onChange={(e) => field("rgbdDepthTopic", e.target.value)} placeholder="/cameras/left_arm/wrist/aligned_depth_to_color/image_raw" /></label>
          <label>CameraInfo Topic<input value={profile.rgbdCameraInfoTopic} onChange={(e) => field("rgbdCameraInfoTopic", e.target.value)} placeholder="/cameras/left_arm/wrist/color/camera_info" /></label>
          <label>RGBD 目标 TF<input value={profile.rgbdTargetFrame} onChange={(e) => field("rgbdTargetFrame", e.target.value)} placeholder="base_link" /></label>
          <label>RGBD 最大宽<input type="number" value={profile.rgbdMaxWidth} onChange={(e) => field("rgbdMaxWidth", Number(e.target.value))} /></label>
          <label>RGBD 最大高<input type="number" value={profile.rgbdMaxHeight} onChange={(e) => field("rgbdMaxHeight", Number(e.target.value))} /></label>
          <label title={OBJECT_PREVIEW_RATE_HINT}>RGBD 预览帧率上限（FPS）<input type="number" value={profile.rgbdMaxFps} onChange={(e) => field("rgbdMaxFps", Number(e.target.value))} /></label>
        </div>
      </details>
    </div>
  );
}

export default function App({ hostedPage }: { hostedPage?: AppPage } = {}) {
  const nativeMain = nativeDesktop() && !hostedPage;
  const workspace = useNativeWorkspace(nativeDesktop());
  const [appPage, setLocalAppPage] = useState<AppPage>(() => hostedPage ?? loadAppPage());
  const setAppPage = useCallback((page: AppPage) => {
    if (hostedPage) { void workspace.action("workspace_select", page); return; }
    setLocalAppPage(page);
  }, [hostedPage]);
  useEffect(() => { if (nativeMain) setLocalAppPage(workspace.snapshot.selected); }, [nativeMain, workspace.snapshot.selected]);
  const [handeyeBusy, setHandeyeBusy] = useState("");
  const [pageBusy, setPageBusy] = useState("");
  const [navExpanded, setNavExpanded] = useState(() => localStorage.getItem("robot-console-nav-expanded") !== "false");
  const [profile, setProfile] = useState(loadProfile);
  const handeyeSession = useHandeyeSession(profile);
  const [offlineIdentification, setOfflineIdentification] = useState(false);
  const [manageHandeye, setManageHandeye] = useState(false);
  const [offlineWorkspace, setOfflineWorkspace] = useState(false);
  const offlineEntry = useRef(false);
  const [openingOffline, setOpeningOffline] = useState(false);
  const [stage, setStage] = useState<Stage>("idle");
  const [failedStep, setFailedStep] = useState<ConnectStepId | null>(null);
  const [sshOk, setSshOk] = useState(false);
  const [bridgeUp, setBridgeUp] = useState(false);
  const [agentChecked, setAgentChecked] = useState(false);
  const [error, setError] = useState("");
  const [errorCopied, setErrorCopied] = useState(false);
  const [recentHosts, setRecentHosts] = useState<RecentHost[]>(() => loadRecentHosts());
  const [bridgeVersionCheck, setBridgeVersionCheck] = useState<BridgeVersionCheck | null>(null);
  const [versionDialogOpen, setVersionDialogOpen] = useState(false);
  const [deployProgress, setDeployProgress] = useState<string[]>([]);
  const [lastKnownDomainId, setLastKnownDomainId] = useState<number | null>(() => loadLastKnownDomainId());
  const [navigateStatusOnConnect, setNavigateStatusOnConnect] = useState(() => loadNavigateStatusOnConnect());
  const [connectHistory, setConnectHistory] = useState<ConnectHistory | null>(() => loadConnectHistory());
  const [statusHighlightCardId, setStatusHighlightCardId] = useState<string | null>(null);
  const [topics, setTopics] = useState<TopicInfo[]>([]);
  const [topicFilter, setTopicFilter] = useState("");
  const [selected, setSelected] = useState<string>("");
  const [selectedGraphType, setSelectedGraphType] = useState("");
  const [selectedNode, setSelectedNode] = useState("");
  const [topicSubscribeError, setTopicSubscribeError] = useState("");
  const [messages, setMessages] = useState<Record<string, TopicSample>>({});
  const [positionEditRequest,setPositionEditRequest] = useState<{id:string;intent?:"edit"|"delete"}|undefined>();
  const [poseToSave, setPoseToSave] = useState<PositionDraft | null>(null);
  const [poseSaveError, setPoseSaveError] = useState("");
  const [urdf, setUrdf] = useState("");
  const [jointState, setJointState] = useState<{ name?: string[]; position?: number[]; velocity?: number[] } | null>(null);
  const [rgbdColorMode, setRgbdColorMode] = useState<RgbdColorMode>("rgb");

  const [hardwareStatus, setHardwareStatus] = useState<HardwareStatus | null>(null);
  const previousFault = useRef<number | undefined>(undefined);
  const hardwareStatusRef = useRef<HardwareStatus | null>(null);
  useEffect(() => { hardwareStatusRef.current = hardwareStatus; }, [hardwareStatus]);
  const [bridgeHello, setBridgeHello] = useState<BridgeHelloInfo | null>(null);
  const scopedTopics = bridgeHello?.topicUnsubscribeSupported === true;
  const [agentStatus, setAgentStatus] = useState<AgentServiceStatus | null>(null);
  const [agentError, setAgentError] = useState("");
  const [usbProbe, setUsbProbe] = useState<UsbProbeStatus | null>(null);
  const [usbChecked, setUsbChecked] = useState(false);
  const [armMode, setArmMode] = useState<ArmModeStatus | null>(null);
  const [statusActionBusy, setStatusActionBusy] = useState<string | null>(null);
  const [d435iBusy, setD435iBusy] = useState(false);
  const d435iInFlight = useRef(false);
  const [statusActionNotice, setStatusActionNotice] = useOperationNotice("Controller");
  const bridge = useMemo(() => new BridgeClient(), []);
  const sharedObservations = useNativeObservations(nativeDesktop() && stage === "connected",
    JSON.stringify([profile.id, profile.host, profile.username, profile.sshPort, profile.localPort, profile.remotePort, profile.rosDomainId, profile.rosSetupScript]));
  const controllerBlockRef = useRef("");
  const getControllerBlockReason = useCallback(() => controllerBlockRef.current, []);
  const controllers = useRosControllers({ profile, bridge, supported: bridgeHello?.controllersInfoSupported, connected: stage === "connected",
    connectionKey: JSON.stringify([profile.id, profile.host, profile.username, profile.sshPort, profile.localPort, profile.remotePort, profile.rosDomainId, profile.rosSetupScript]),
    getBlockReason: getControllerBlockReason, shared: nativeDesktop() ? sharedObservations : undefined });
  const { status: rosControl, refreshing: rosControlRefreshing, action: controllerAction,

    refresh: refreshRosControllers, fetchStatus: fetchRosControllers } = controllers;
  const [trajectoryStateError, setTrajectoryStateError] = useState("");
  const [topicRefreshing, setTopicRefreshing] = useState(false);
  const [topicRefreshError, setTopicRefreshError] = useState("");
  const [gravitySessionActive, setGravitySessionActive] = useState(false);
  const [controlStreaming, setControlStreaming] = useState(false);
  const [effectiveLocalPort, setEffectiveLocalPort] = useState<number | null>(null);
  const [otherMotionFocus, setOtherMotionFocus] = useState(false);
  const [robotMode, setRobotMode] = useState<RobotViewMode>("normal");
  const [motionNav, setMotionNav] = useWorkspacePreference<boolean>("motion-nav", false, undefined, ownsPagePreference("robot-console-workspace-motion-nav", hostedPage));
  const [motionTab, setMotionTab] = useState<MotionTab>(loadMotionTab);
  const motionFocus = motionTab === "robot" ? robotMode !== "normal" : otherMotionFocus;
  const [motionControllersOpen, setMotionControllersOpen] = useState(loadMotionSidebar);
  const [motionLayoutReset, setMotionLayoutReset] = useState(0);
  const [managePositions, setManagePositions] = useState(false);
  const [manageMotionGroups, setManageMotionGroups] = useState(false);
  const [topicsVisited, setTopicsVisited] = useState(false);
  const [robotVisited, setRobotVisited] = useState(false);
  const [documentVisible, setDocumentVisible] = useState(!document.hidden);
  const windowVisible = pageWindowVisible(documentVisible, hostedPage, workspace.snapshot);
  const [inspectorDataVisible, setInspectorDataVisible] = useState(true);
  const [inspectorSubscriptionRevision, setInspectorSubscriptionRevision] = useState(0);
  const monitorEditor = useMonitorWorkspace(profile.jointStateTopic, nativeDesktop(), hostedPage === "monitor" || hostedPage === "dashboard");
  const { workspace: monitorWorkspace, change: setMonitorWorkspace, setData: setMonitorData } = monitorEditor;
  const motionErrorSampler = useRef(new MotionErrorSampler());
  const [motionErrorStatus, setMotionErrorStatus] = useState<MotionErrorStatus>(EMPTY_MOTION_ERROR_STATUS);
  const [motionErrorSubscriptionError, setMotionErrorSubscriptionError] = useState("");
  const monitorOwner = !nativeDesktop() || hostedPage === "monitor";
  const motionErrorsEnabled = monitorOwner && monitorWorkspace.dashboards.some(hasMotionErrorPanels);
  const motionErrorsEnabledRef = useRef(motionErrorsEnabled);
  motionErrorsEnabledRef.current = motionErrorsEnabled;
  const [localRosbagPlayStatus, setRosbagPlayStatus] = useState<RosbagPlayStatus | null>(null);
  const bagObservations = sharedBagStatus(sharedObservations);
  const rosbagPlayStatus = nativeDesktop() ? bagObservations.play.status : localRosbagPlayStatus;
  const [bagBusy, setBagBusy] = useState(false);
  const [bagNotice, setBagNotice] = useOperationNotice("Rosbag");
  const [bagClockMs, setBagClockMs] = useState<number | null>(null);
  const [bagOriginMs, setBagOriginMs] = useState<number | null>(null);
  const [bagWallStartedAtMs, setBagWallStartedAtMs] = useState<number | null>(null);
  const bagPlayingRef = useRef(false);
  const bagClockMsRef = useRef<number | null>(null);
  useEffect(() => {
    if (!nativeDesktop()) return;
    const playing = Boolean(rosbagPlayStatus?.playing);
    bagPlayingRef.current = playing;
    bagClockMsRef.current = null; setBagClockMs(null); setBagOriginMs(null);
    setBagWallStartedAtMs(playing ? performance.now() : null);
  }, [rosbagPlayStatus?.playing, rosbagPlayStatus?.pid, rosbagPlayStatus?.bagPath, sharedObservations.epoch]);
  const [panels, setPanels] = useState<PanelState>(loadPanelState);
  const [sidebars, setSidebars] = useState(loadSidebarState);
  const [focusController, setFocusController] = useState("");
  const [layout, setLayout] = useState<LayoutSizes>(loadLayoutSizes);
  const [liveUpdates, setLiveUpdates] = useState(true);
  const nativeMonitor = nativeDesktop() && monitorOwner;
  const monitorReplay = useRef(new MonitorReplay());
  const [monitorHistoryNotice,setMonitorHistoryNotice] = useState("");
  const monitorCapture = monitorCaptureConfig(monitorWorkspace,topics,profile.jointStateTopic,!liveUpdates,Boolean(rosbagPlayStatus?.playing));
  const monitorHistoryError = useNativeMonitor({bridge,enabled:nativeMonitor,connected:stage==="connected",visible:windowVisible,config:monitorCapture.config,
    onPage:page=>{
      const batch=monitorReplay.current.accept(page,profile.jointStateTopic,motionErrorsEnabled);
      setMonitorData(current=>applyMonitorReplay(current,batch));
      setMotionErrorStatus(batch.status);
      if(batch.notice)setMonitorHistoryNotice(batch.notice);
      if(page.config.bag_playing){setBagClockMs(batch.bagClockMs);setBagOriginMs(origin=>origin??batch.bagClockMs);}
    }});
  useEffect(()=>{if(stage!=="connected"){monitorReplay.current=new MonitorReplay();setMonitorHistoryNotice("");}},[stage]);
  const [localRosbagStatus, setRosbagStatus] = useState<RosbagStatus | null>(null);
  const rosbagStatus = nativeDesktop() ? bagObservations.record.status : localRosbagStatus;
  const [toolbarBusy, setToolbarBusy] = useState<"record" | "diagnostics" | "">("");
  const [toolbarNotice, setToolbarNotice] = useOperationNotice("System");
  const [connectionDialogOpen, setConnectionDialogOpen] = useState(false);
  const [profileDraft, setProfileDraft] = useState<ConnectionProfile>(profile);
  const [pendingProfile, setPendingProfile] = useState<ConnectionProfile | null>(null);
  const [settings, setSettings] = useState<ToolbarSettings>(loadToolbarSettings);
  const [settingsDraft, setSettingsDraft] = useState<ToolbarSettings>(settings);
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const topicSidebarRef = useRef<HTMLElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const connectionGenerationRef = useRef(0);
  const topicRefreshInFlightRef = useRef(false);
  const liveUpdatesRef = useRef(true);
  const filteredTopics = useMemo(() => {
    const query = topicFilter.trim().toLocaleLowerCase();
    if (!query) return topics;
    return topics.filter((topic) =>
      topic.name.toLocaleLowerCase().includes(query)
      || topic.types.some((type) => type.toLocaleLowerCase().includes(query)),
    );
  }, [topicFilter, topics]);
  const selectedTopicType = useMemo(
    () => topics.find((topic) => topic.name === selected)?.types[0] ?? selectedGraphType,
    [selected, topics, selectedGraphType],
  );
  const imageTopicNamesRef = useRef(new Set<string>());
  imageTopicNamesRef.current = new Set(topics.filter((topic) => topic.types[0] === "sensor_msgs/msg/Image").map((topic) => topic.name));
  const imageInterestRef = useRef("");
  imageInterestRef.current = stage === "connected" && appPage === "dashboard" && windowVisible && liveUpdates
    && panels.inspector && sidebars.right && inspectorDataVisible && !selectedNode && selectedTopicType === "sensor_msgs/msg/Image" ? selected : "";
  useEffect(() => {
    if (stage !== "connected") return;
    if (appPage === "dashboard") setTopicsVisited(true);
    if (appPage === "motion" && motionTab === "robot") setRobotVisited(true);
  }, [stage, appPage, motionTab]);
  usePagePreference("robot-console-motion-tab", motionTab, hostedPage);
  usePagePreference("robot-console-motion-controllers", String(motionControllersOpen), hostedPage);
  useEffect(() => {
    const changed = () => setDocumentVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    const image = selectedTopicType === "sensor_msgs/msg/Image";
    if (stage !== "connected" || appPage !== "dashboard" || !windowVisible || !liveUpdates || !panels.inspector || !sidebars.right || !inspectorDataVisible || selectedNode || !selectedTopicType || (!image && !scopedTopics)) return;
    let disposed = false;
    const generation = connectionGenerationRef.current;
    const subscription = { op: "subscribe", topic: selected, type: selectedTopicType };
    // An Inspector release must never remove a default status or controller consumer.
    const pending = image ? bridge.request(subscription) : bridge.request(subscription, 10000, undefined, "inspector");
    void pending.catch((reason: unknown) => {
      if (!disposed && generation === connectionGenerationRef.current) setTopicSubscribeError(String(reason));
    });
    return () => {
      disposed = true;
      if (!image) {
        void bridge.request({ op: "unsubscribe", topic: selected }, 10000, undefined, "inspector").catch(() => {});
        return;
      }
      void bridge.request({ op: "unsubscribe", topic: selected }).catch(() => {});
      setMessages((current) => { const next = { ...current }; delete next[selected]; return next; });
    };
  }, [bridge, stage, appPage, windowVisible, liveUpdates, panels.inspector, sidebars.right, inspectorDataVisible, selected, selectedNode, selectedTopicType, inspectorSubscriptionRevision, scopedTopics]);

  const [objectsEnabled, setObjectsEnabled] = useState(false);
  const objectsSupported = bridgeHello?.objectDetectionSupported === true &&
    supportsDetectionSource(profile, bridgeHello.runtimeGateway === true);
  const [rgbdSession, setRgbdSession] = useRgbdStream(bridge,
    !nativeMain && appPage === "motion" && motionTab === "robot" && windowVisible && liveUpdates && profile.rgbdEnabled,
    stage === "connected", profile, bridgeHello?.rgbdSubscriptionIdSupported === true,
    JSON.stringify([profile.id, profile.host, profile.username, profile.sshPort, effectiveLocalPort, profile.remotePort, profile.rosDomainId]),
    objectsEnabled && objectsSupported, bridgeHello?.runtimeGateway === true, robotMode === "ai", topics);

  // 只有 active 的轨迹控制器才允许在 Robot View 拖拽 TCP 并下发轨迹。
  const activeTrajectoryController = useMemo(
    () => controllerStatusFresh(rosControl) ? findActiveTrajectoryController(rosControl!.controllers) : null,
    [rosControl],
  );
  const controllerStateTopic = activeTrajectoryController ? trajectoryStateTopic(activeTrajectoryController, topics) : "";
  const controllerStateSample = messages[controllerStateTopic];
  const controllerJointNames = trajectoryJointNames(controllerStateSample?.data);
  const trajectoryController = activeTrajectoryController ? {
    ...activeTrajectoryController,
    jointNames: controllerJointNames ?? undefined,
    readinessError: trajectoryStateError || (controllerStateSample && !controllerJointNames ? "控制器反馈关节列表无效" : ""),
  } : null;

  useEffect(() => {
    setTrajectoryStateError("");
    if (stage !== "connected" || !controllerStateTopic) return;
    let disposed = false;
    const request = { op: "subscribe", topic: controllerStateTopic, type: "control_msgs/msg/JointTrajectoryControllerState" };
    const pending = scopedTopics ? bridge.request(request, 10000, undefined, "controller-state") : bridge.request(request);
    void pending.catch((reason: unknown) => {
      if (!disposed) setTrajectoryStateError(`无法读取轨迹控制器反馈：${reason instanceof Error ? reason.message : String(reason)}`);
    });
    return () => {
      disposed = true;
      if (scopedTopics) void bridge.request({ op: "unsubscribe", topic: controllerStateTopic }, 10000, undefined, "controller-state").catch(() => {});
    };
  }, [bridge, stage, controllerStateTopic, scopedTopics]);

  useEffect(() => {
    motionErrorSampler.current.reset();
    setMotionErrorStatus(EMPTY_MOTION_ERROR_STATUS);
  }, [liveUpdates, profile.jointStateTopic, motionErrorsEnabled]);

  useEffect(() => {
    setMotionErrorSubscriptionError("");
    if (stage !== "connected" || !motionErrorsEnabled || nativeMonitor || scopedTopics) return;
    let disposed = false;
    void bridge.request({ op: "subscribe", topic: ARM_ERROR_CONTROLLER_TOPIC, type: "control_msgs/msg/JointTrajectoryControllerState" })
      .catch((reason: unknown) => { if (!disposed) setMotionErrorSubscriptionError(`控制器反馈订阅失败：${String(reason)}`); });
    // The subscription is shared with Robot View / Inspector until disconnect.
    return () => { disposed = true; };
  }, [bridge, stage, motionErrorsEnabled, nativeMonitor, scopedTopics]);

  useBrowserMonitorSubscriptions(bridge,
    !nativeDesktop() && scopedTopics && stage === "connected" ? monitorCapture.config.topics : null,
    setMotionErrorSubscriptionError);

  const sendTrajectory = useCallback(async (request: TrajectorySendRequest) => {
    if (controllers.action) throw new Error("Controller 切换进行中，请等待完成");
    const controller = activeTrajectoryController;
    if (!controller) throw new Error("没有激活的轨迹控制器");
    if (!liveUpdatesRef.current) throw new Error("实时显示已暂停，请恢复后再下发轨迹");
    const now = performance.now();
    const fresh = (at?: number) => at != null && now - at >= 0 && now - at < TRAJECTORY_FEEDBACK_MAX_AGE_MS;
    if (!fresh(messages[profile.jointStateTopic]?.lastAt)) throw new Error("JointState 反馈缺失或已过期，未下发轨迹");
    if (!fresh(controllerStateSample?.lastAt)) throw new Error("轨迹控制器反馈缺失或已过期，未下发轨迹");
    const names = trajectoryJointNames(controllerStateSample.data);
    if (!names || names.length !== request.jointNames.length || names.some((name, index) => name !== request.jointNames[index])) {
      throw new Error("轨迹关节列表与当前控制器不匹配，请重新拖拽规划");
    }
    await bridge.request({
      ...createTrajectoryPayload(request.jointNames, request.points),
      command_id: crypto.randomUUID(),
      topic: controller.topic,
    }, 30_000);
  }, [bridge, activeTrajectoryController, controllerStateSample, messages, profile.jointStateTopic, controllers.action]);

  const addToMonitor = async (fieldPath: string, dashboardId: string, panelId: string | null) => {
    if (!selected) return;
    const sample = messages[selected];
    if (!sample) return;
    const saved = await setMonitorWorkspace((current) => {
      const dashboard = current.dashboards.find((entry) => entry.id === dashboardId);
      if (!dashboard) return current;
      const series = addFieldsToSeries([], selected, fieldPath, sample.data);
      return addSeriesToDashboardPanel(current, dashboard.id, panelId, series);
    });
    if (saved) setAppPage("monitor");
  };

  usePagePreference("easy-debug-panels", JSON.stringify(panels), hostedPage);
  usePagePreference("easy-debug-sidebars", JSON.stringify(sidebars), hostedPage);
  usePagePreference("easy-debug-layout", JSON.stringify(layout), hostedPage);
  usePagePreference("robot-console-page", appPage, hostedPage);
  usePagePreference("robot-console-nav-expanded", String(navExpanded), hostedPage);

  const positionProfileKey = profileKeyFor(profile);
  const positionsEditor = usePositions(positionProfileKey, !nativeDesktop() || nativeMain || hostedPage === "motion" || hostedPage === "status" || hostedPage === "control");
  useMotionNavigation(hostedPage, workspace.snapshot.motion_navigation, positionProfileKey, setMotionTab);
  const positionStore = positionsEditor.store;
  const createPosition = positionsEditor.create, editPosition = positionsEditor.update, removePosition = positionsEditor.remove;
  const motionGroups = useMotionGroups(positionProfileKey, !nativeDesktop() || nativeMain || hostedPage === "motion");
  useEffect(() => { setPoseToSave(null); }, [positionProfileKey]);
  const clockSync = useClockSync(bridge, stage === "connected", JSON.stringify([positionProfileKey, effectiveLocalPort, profile.remotePort, profile.rosDomainId, profile.jointStateTopic]), nativeDesktop() ? sharedObservations : undefined);
  const positionMotion = usePositionMotion(bridge, stage === "connected", positionProfileKey,
    controllerAction ? "Controller 切换进行中，请等待完成" : statusActionBusy ? "控制模式操作进行中，请等待完成" : !liveUpdates ? "实时显示已暂停，请恢复后执行" : controlStreaming || gravitySessionActive ? "其他控制任务正在运行，请先停止" :
      activeTrajectoryController?.name.replace(/^\//, "") !== "arm_trajectory_controller" ? "请先激活 arm_trajectory_controller 轨迹控制" : "", scopedTopics);
  const controllerDisabledReason = positionMotion.busy ? "运动任务尚未结束，请先取消并确认停止" :
    statusActionBusy ? "控制模式操作进行中，请等待完成" : controlStreaming || gravitySessionActive ? "其他控制任务正在运行，请先停止" :
    !liveUpdates ? "实时显示已暂停，请恢复后操作" : "";
  controllerBlockRef.current = controllerDisabledReason;
  const captureSamples = [
    {
      topic: profile.jointStateTopic,
      state: jointState,
      receivedAt: messages[profile.jointStateTopic]?.lastAt ?? null,
    },
  ];
  if (profile.jointStateTopic !== "/joint_states") {
    const sample = messages["/joint_states"];
    const data = sample?.data;
    captureSamples.push({
      topic: "/joint_states",
      state: data && typeof data === "object" ? data as { name?: string[]; position?: number[] } : null,
      receivedAt: sample?.lastAt ?? null,
    });
  }
  const captureError = (() => {
    const captured = captureCurrentArmPose(captureSamples, performance.now(), profile.jointStateTopic);
    return "error" in captured ? captured.error : "";
  })();

  useEffect(() => {
    if (stage !== "connected" || !bridge || !armMode?.teachingRunning) return;
    const abort = new AbortController();
    void bridge.request({ op: "subscribe", topic: TEACHING_FEEDBACK_TOPIC, type: "sensor_msgs/msg/JointState" }, 3000, abort.signal, "teaching").catch(() => {});
    return () => {
      abort.abort();
      if (scopedTopics) void bridge.request({op: "unsubscribe", topic: TEACHING_FEEDBACK_TOPIC}, 3000, undefined, "teaching").catch(() => {});
    };
  }, [bridge, stage, armMode?.teachingRunning, scopedTopics]);

  function openSavePose() {
    if (armMode?.teachingRunning) {
      const captured = captureTeachingPose(messages[TEACHING_FEEDBACK_TOPIC], performance.now());
      if ("error" in captured) { setPoseSaveError(captured.error); setStatusActionNotice(captured.error,true); return; }
      setPoseSaveError("");
      setPoseToSave({ name: nextCapturedPoseName(positionStore.profiles[positionProfileKey]?.positions ?? []),
        ...captured, source: "feedback", note: "拖动示教：同一帧六轴与标定夹爪" });
      return;
    }
    const captured = captureCurrentArmPose(captureSamples, performance.now(), profile.jointStateTopic);
    if ("error" in captured) { setPoseSaveError(captured.error); return; }
    const gripper = positionMotion.gripper;
    setPoseSaveError("");
    setPoseToSave({ name: nextCapturedPoseName(positionStore.profiles[positionProfileKey]?.positions ?? []),
      positions: [...captured.positions], source: "feedback", note: "",
      gripperPosition: gripper?.fresh ? gripper.position : undefined });
  }

  usePagePreference("easy-debug-navigate-status-on-connect", String(navigateStatusOnConnect), hostedPage);

  useEffect(() => {
    if (!statusHighlightCardId) return;
    const timer = window.setTimeout(() => setStatusHighlightCardId(null), 4500);
    return () => window.clearTimeout(timer);
  }, [statusHighlightCardId]);

  useEffect(() => {
    liveUpdatesRef.current = liveUpdates;
  }, [liveUpdates]);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const togglePanel = (panel: CollapsiblePanel) => {
    setPanels((current) => ({ ...current, [panel]: !current[panel] }));
  };

  const beginResize = (
    cursor: "col-resize" | "row-resize",
    onMove: (event: PointerEvent) => void,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    dragCleanupRef.current?.();
    document.body.classList.add("resizing-panels");
    document.body.style.cursor = cursor;
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.classList.remove("resizing-panels");
      document.body.style.removeProperty("cursor");
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const beginColumnResize = (side: "left" | "right", event: ReactPointerEvent<HTMLDivElement>) => {
    beginResize("col-resize", (pointer) => {
      setLayout((current) => resizeColumn(side, pointer.clientX, window.innerWidth, current));
    }, event);
  };

  const beginSplitResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const container = topicSidebarRef.current;
    if (!container) return;
    beginResize("row-resize", (pointer) => {
      const bounds = container.getBoundingClientRect();
      const ratio = resizeSplit(pointer.clientY, bounds.top, bounds.height);
      setLayout((current) => ({ ...current, leftTopRatio: ratio }));
    }, event);
  };

  const nudgeColumn = (side: "left" | "right", delta: number) => {
    setLayout((current) => {
      const targetX = side === "left"
        ? current.leftWidth + delta
        : window.innerWidth - (current.rightWidth + delta);
      return resizeColumn(side, targetX, window.innerWidth, current);
    });
  };

  const nudgeSplit = (delta: number) => {
    setLayout((current) => ({ ...current, leftTopRatio: clamp(current.leftTopRatio + delta, 0.18, 0.82) }));
  };

  const layoutStyle = {
    "--left-width": `${sidebars.left ? layout.leftWidth : 30}px`,
    "--right-width": `${sidebars.right ? layout.rightWidth : 30}px`,
    "--left-top-size": `${Math.round(layout.leftTopRatio * 10_000) / 100}%`,
  } as CSSProperties;

  const refreshTopics = useCallback(async (manual = true) => {
    if (topicRefreshInFlightRef.current) return;
    const generation = connectionGenerationRef.current;
    topicRefreshInFlightRef.current = true;
    if (manual) setTopicRefreshing(true);
    try {
      const discovered = await bridge.listTopics(manual);
      if (generation !== connectionGenerationRef.current) return;
      setTopics(discovered);
      setTopicRefreshError("");
    } catch (reason) {
      if (generation !== connectionGenerationRef.current) return;
      setTopicRefreshError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (generation === connectionGenerationRef.current) {
        topicRefreshInFlightRef.current = false;
        setTopicRefreshing(false);
      }
    }
  }, [bridge]);

  useEffect(() => {
    return bridge.onMessage((message: BridgeEnvelope) => {
      if (message.op === "topic_message" && message.topic) {
        if (!liveUpdatesRef.current) return;
        const data = message.data as { data_bytes?: unknown; encoding?: unknown; width?: unknown } | null;
        if ((imageTopicNamesRef.current.has(message.topic) || (data && typeof data === "object" && data.data_bytes != null)) && message.topic !== imageInterestRef.current) return;
        const wallNow = bridgeReceivedAt(message);
        const resolved = resolveMonitorSampleTimeMs({
          bagPlaying: bagPlayingRef.current,
          topic: message.topic,
          data: message.data,
          wallNowMs: wallNow,
          bagClockMs: bagClockMsRef.current,
        });
        if (bagPlayingRef.current && !nativeMonitor) {
          bagClockMsRef.current = resolved.bagClockMs;
          if (resolved.bagClockMs != null) {
            setBagClockMs(resolved.bagClockMs);
            setBagOriginMs((origin) => origin ?? resolved.bagClockMs);
          }
        }
        const now = resolved.sampleMs;
        setMessages((current) => {
          const previous = current[message.topic!];
          return {
            ...current,
            [message.topic!]: nextTopicSample(previous, message.data, wallNow),
          };
        });
        const diagnostic = motionErrorsEnabledRef.current && !nativeMonitor
          ? motionErrorSampler.current.accept(message.topic, message.data, wallNow, profile.jointStateTopic, bagPlayingRef.current) : null;
        if (diagnostic) setMotionErrorStatus(diagnostic.status);
        const diagnosticBagPlaying = bagPlayingRef.current;
        if (monitorOwner && !nativeMonitor) setMonitorData((current) => {
          let next = updateMonitorFromMessage(diagnostic?.reset ? clearMotionErrorPoints(current) : current, message.topic!, message.data, now);
          for (const frame of diagnostic?.frames ?? []) next = updateMonitorFromMessage(next, frame.topic, frame.data, diagnosticBagPlaying ? frame.sourceTimeMs ?? now : now);
          return next;
        });
        if (message.topic === profile.urdfTopic && typeof message.data === "string") setUrdf(message.data);
        if (message.topic === profile.jointStateTopic) {
          // Never pair the previous velocity with the receive time of a malformed sample.
          setJointState(message.data && typeof message.data === "object"
            ? message.data as { name?: string[]; position?: number[]; velocity?: number[] } : null);
        }
        if (message.topic === profile.statusTopic && message.data && typeof message.data === "object") {
          const status = message.data as HardwareStatus;
          // Record transitions before React can batch a transient fault with its clear.
          if (!hostedPage && stage === "connected") {
            const event = hardwareFaultEvent(previousFault.current, status);
            if (event || status.fault_code === 0) previousFault.current = status.fault_code;
            if (event?.notify) {
              reportOperationFailure("Motor", event.message, { title: "Motor · 新硬件故障", summary: event.summary });
            } else if (event) {
              terminalPublish({ source: "Motor", level: status.fault_code === 0 ? "info" : "error", message: event.message });
            }
          }
          setHardwareStatus(status);
        }
      }
      if (message.op === "hello") {
        setBridgeHello({
          bridgeVersion: message.bridge_version,
          runtimeGateway: message.runtime_gateway,
          frictionSweepSupported: message.friction_sweep_supported,
          frictionDirectionSupported: message.friction_direction_supported,
          frictionTripleSupported: message.friction_triple_supported,
          wideIdentificationSupported: message.wide_identification_supported,
          managedGravitySupported: message.managed_gravity_supported,
          gravityProfilesSupported: message.gravity_profiles_supported,
          gravityTableSupported: message.gravity_table_supported,
          bridgeBuildId: message.bridge_build_id,
          rosDistro: message.ros_distro,
          topicUnsubscribeSupported: message.topic_unsubscribe_supported,
          rgbdSubscriptionIdSupported: message.rgbd_subscription_id_supported,
          objectDetectionSupported: message.object_detection_supported,
          visualPickSupported: message.visual_pick_supported,
          controllersInfoSupported: message.controllers_info_supported,
        });
      }
      if (message.op === "disconnected" && !nativeDesktop()) {
        setFailedStep("bridge");
        setBridgeUp(false);
        setError(message.message || "Bridge WebSocket 意外关闭");
        setStage("failed");
      }
    });
  }, [bridge, profile.jointStateTopic, profile.statusTopic, profile.urdfTopic, monitorOwner, nativeMonitor, hostedPage, stage]);

  useEffect(() => {
    if (stage !== "connected" || nativeDesktop()) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const status = await invoke<AgentServiceStatus>("check_micro_ros_agent", { profile });
        if (!disposed) {
          setAgentStatus(status);
          setAgentError("");
          setAgentChecked(true);
        }
      } catch (reason) {
        if (!disposed) {
          setAgentStatus(null);
          setAgentError(reason instanceof Error ? reason.message : String(reason));
          setAgentChecked(true);
        }
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [profile, stage]);

  const refreshUsbAndArm = useCallback(async () => {
    if (stage !== "connected" && !sshOk) return;
    if (nativeDesktop() && stage === "connected") {
      await Promise.allSettled([sharedObservations.refresh("usb", true), sharedObservations.refresh("arm", true)]);
      return;
    }
    try {
      const usb = await invoke<UsbProbeStatus>("probe_jetson_usb", { profile });
      setUsbProbe(usb);
      setUsbChecked(true);
    } catch (reason) {
      setUsbProbe({
        mcuPresent: false,
        mcuVidPid: "",
        realsensePresent: false,
        realsenseLines: [],
        rawLsusb: "",
        error: reason instanceof Error ? reason.message : String(reason),
      });
      setUsbChecked(true);
    }
    try {
      setArmMode(await invoke<ArmModeStatus>("probe_arm_mode", { profile }));
    } catch {
      // keep previous arm mode on transient probe failure
    }
  }, [profile, stage, sshOk, sharedObservations.refresh]);


  useEffect(() => {
    if (stage !== "connected" || nativeDesktop()) return;
    let disposed = false;
    const refresh = async () => {
      if (disposed) return;
      await refreshUsbAndArm();
    };
    void refresh();
    const timer = window.setInterval(refresh, 10000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [refreshUsbAndArm, stage]);

  useEffect(() => {
    if (!nativeDesktop() || stage !== "connected") return;
    const entry = sharedObservations.entries.agent;
    if (!entry) { setAgentStatus(null); setAgentChecked(false); return; }
    try { setAgentStatus(observationValue<AgentServiceStatus>(entry)); setAgentError(""); }
    catch (reason) { setAgentStatus(null); setAgentError(String(reason)); }
    setAgentChecked(true);
  }, [stage, sharedObservations.epoch, sharedObservations.entries.agent?.sequence, sharedObservations.entries.agent?.expired, sharedObservations.connected]);
  useEffect(() => {
    if (!nativeDesktop() || stage !== "connected") return;
    const entry = sharedObservations.entries.usb;
    if (!entry) { setUsbProbe(null); setUsbChecked(false); return; }
    try { setUsbProbe(observationValue<UsbProbeStatus>(entry)); }
    catch (reason) { setUsbProbe({ mcuPresent: false, mcuVidPid: "", realsensePresent: false, realsenseLines: [], rawLsusb: "", error: String(reason) }); }
    setUsbChecked(true);
  }, [stage, sharedObservations.epoch, sharedObservations.entries.usb?.sequence, sharedObservations.entries.usb?.expired, sharedObservations.connected]);
  useEffect(() => {
    if (!nativeDesktop() || stage !== "connected") return;
    try { setArmMode(observationValue<ArmModeStatus>(sharedObservations.entries.arm)); }
    catch { setArmMode(null); }
  }, [stage, sharedObservations.epoch, sharedObservations.entries.arm?.sequence, sharedObservations.entries.arm?.expired, sharedObservations.connected]);
  useEffect(() => {
    if (!nativeDesktop() || stage !== "connected") return;
    const entry = sharedObservations.entries.topics;
    if (!entry) return;
    try { setTopics(observationValue<BridgeEnvelope>(entry).topics ?? []); setTopicRefreshError(""); }
    catch (reason) { setTopicRefreshError(String(reason)); }
  }, [stage, sharedObservations.epoch, sharedObservations.entries.topics?.sequence, sharedObservations.entries.topics?.expired]);
  useEffect(() => {
    if (nativeMain) void invoke("native_observation_interval", { seconds: settings.refreshIntervalSeconds }).catch(reason => setTopicRefreshError(String(reason)));
  }, [nativeMain, settings.refreshIntervalSeconds]);

  async function switchVlaControllers(activate: string[], deactivate: string[]) {
    const message = await invoke<string>("switch_ros_controllers", {
      profile,
      activate,
      deactivate,
    });
    const verified = await fetchRosControllers(true, true);
    if (!controllerStatusFresh(verified) || activate.some(name => verified.controllers.find(c => c.name === name)?.state !== "active") || deactivate.some(name => verified.controllers.find(c => c.name === name)?.state === "active")) throw new Error(`VLA Controller 切换后状态未确认：${verified.message}`);
    return message;
  }

  const statusActionInFlightRef = useRef(false);
  const armWorkflow = useArmModeWorkflow(profile, stage === "connected");

  async function checkControllerQueryForRestore(generation: number) {
    const status = await fetchRosControllers(true, true);
    if (generation !== connectionGenerationRef.current) throw new Error("连接已改变，模式操作已失效");
    if (status.supported !== true) throw new Error(status.message || "请升级 Bridge 后再启动控制模式");
    // A stopped stack has no manager yet. Its existing confirmed safe startup remains available.
    if (!controllerStatusFresh(status) && !["waiting", "unavailable"].includes(status.queryState ?? "")) throw new Error(status.message || "Controller 查询状态未确认，请重试");
    return status;
  }

  async function runVlaStart() {
    if (controllerAction) { setStatusActionNotice("Controller 切换进行中，请等待完成"); return; }
    if (statusActionBusy || statusActionInFlightRef.current) return;
    const actionGeneration = connectionGenerationRef.current;
    if (isFault11Latched(hardwareStatus)) {
      setStatusActionNotice("需先安全回零/托住，再重启 STM32（无软恢复）");
      return;
    }
    statusActionInFlightRef.current = true;
    setStatusActionBusy("vla-start");
    setStatusActionNotice("");
    try {
      await checkControllerQueryForRestore(actionGeneration);
      setStatusActionNotice("正在安全回零并清理旧模式，再初始化 VLA 控制环境…");
      const reset = await armWorkflow.run("vla");
      if (actionGeneration !== connectionGenerationRef.current) return;
      if (!reset.ok) throw new Error(`${reset.message}：${reset.detail || reset.exitCode}`);
      await refreshUsbAndArm();
      const verified = await fetchRosControllers(true, true);
      if (actionGeneration !== connectionGenerationRef.current) return;
      let latestHardware = hardwareStatusRef.current;
      if (latestHardware != null) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          latestHardware = hardwareStatusRef.current;
          if (latestHardware && (latestHardware.mode_name?.toUpperCase() === "TRACK" || latestHardware.mode === 1)) break;
          await new Promise((resolve) => window.setTimeout(resolve, 150));
        }
        latestHardware = hardwareStatusRef.current;
      }
      const verifyFailure = vlaStartVerificationFailure(verified, latestHardware);
      if (actionGeneration !== connectionGenerationRef.current) return;
      if (verifyFailure) throw new Error(verifyFailure);
      const notice = reset.message || `已激活 ${VLA_POSITION_CONTROLLER}`;
      setStatusActionNotice(`已重新初始化控制环境；${notice}`);
    } catch (reason) {
      if (actionGeneration !== connectionGenerationRef.current) return;
      setStatusActionNotice(reason instanceof Error ? reason.message : String(reason),true);
      try { await refreshRosControllers(); } catch { /* ignore */ }
    } finally {
      if (actionGeneration === connectionGenerationRef.current) {
        statusActionInFlightRef.current = false;
        setStatusActionBusy(null);
      }
    }
  }

  async function runVlaStop(alsoStopArm = false, disable = false, forceExit = false) {
    if (!disable && controllerAction) { setStatusActionNotice("Controller 切换进行中，请等待完成"); return; }
    if (statusActionBusy || statusActionInFlightRef.current) return;
    const actionGeneration = connectionGenerationRef.current;
    statusActionInFlightRef.current = true;
    setStatusActionBusy(alsoStopArm ? "arm-stop" : "vla-stop");
    setStatusActionNotice("");
    try {
      const latestControllers = alsoStopArm ? null : await fetchRosControllers(true, true);
      if (actionGeneration !== connectionGenerationRef.current) return;
      if (!alsoStopArm && !controllerStatusFresh(latestControllers)) throw new Error(latestControllers?.message || "Controller 状态未确认，无法判断 VLA 是否运行");
      if (alsoStopArm) {
        const stopResult = await armWorkflow.run(forceExit ? "force-exit" : disable ? "disable-stop" : "stop", true);
        if (actionGeneration !== connectionGenerationRef.current) return;
        if (!stopResult.ok) throw new Error(`${stopResult.message}：${stopResult.detail || stopResult.exitCode}`);
        // Explicit shutdown already reports the native verification result in ArmModeWorkflow.
        if (!disable) setStatusActionNotice("已回零并关闭输出，控制环境已退出");
      } else if (isVlaControllerActive(latestControllers)) {
        try {
          const message = await switchVlaControllers([], [VLA_POSITION_CONTROLLER]);
          if (actionGeneration !== connectionGenerationRef.current) return;
          setStatusActionNotice((current) => {
            const vlaMsg = message || `已停用 ${VLA_POSITION_CONTROLLER}`;
            return current ? `${current}；${vlaMsg}` : vlaMsg;
          });
        } catch (reason) {
          if (actionGeneration !== connectionGenerationRef.current) return;
          // If VLA was not loaded, deactivation may fail — surface but continue.
          const err = reason instanceof Error ? reason.message : String(reason);
          setStatusActionNotice((current) => (current ? `${current}；VLA 停止：${err}` : `VLA 停止：${err}`),true);
        }
      } else if (!alsoStopArm) {
        setStatusActionNotice("VLA 未运行");
      } else {
        setStatusActionNotice((current) => current || "已停止 Teleop/Trajectory");
      }
      await refreshRosControllers();
      await refreshUsbAndArm();
    } catch (reason) {
      if (actionGeneration !== connectionGenerationRef.current) return;
      setStatusActionNotice(reason instanceof Error ? reason.message : String(reason),true);
    } finally {
      if (actionGeneration === connectionGenerationRef.current) {
        statusActionInFlightRef.current = false;
        setStatusActionBusy(null);
      }
    }
  }

  // Camera startup must not occupy the controller UI or delay its stop action.
  async function restartD435i() {
    if (d435iInFlight.current || stage !== "connected" || !sshOk) return;
    if (controllerAction || statusActionInFlightRef.current) {
      terminalPublish({ source: "Camera", level: "warn", message: "请等待当前操作完成后再启动 D435i" });
      return;
    }
    const generation = connectionGenerationRef.current;
    d435iInFlight.current = true;
    setD435iBusy(true);
    try {
      const result = await armWorkflow.run("realsense");
      if (generation !== connectionGenerationRef.current) return;
      terminalPublish({ source: "Camera", level: result.ok ? "info" : "error",
        message: result.ok ? result.message : `${result.message}：${result.detail || result.exitCode}` });
    } catch (reason) {
      if (generation === connectionGenerationRef.current)
        terminalPublish({ source: "Camera", level: "error", message: `D435i 启动失败：${String(reason)}` });
    } finally {
      if (generation === connectionGenerationRef.current) {
        d435iInFlight.current = false;
        setD435iBusy(false);
        void refreshUsbAndArm();
      }
    }
  }

  async function runStatusRestart(actionId: string, mode: IdentificationMode | "teaching" | "teleop" | "trajectory" | "stop" | "agent" | "moveit", trajectoryDrive?: TrajectoryDriveRequest) {
    if (controllerAction && mode !== "stop") { setStatusActionNotice("Controller 切换进行中，请等待完成"); return; }
    if (statusActionBusy || statusActionInFlightRef.current) return;
    const actionGeneration = connectionGenerationRef.current;
    statusActionInFlightRef.current = true;
    setStatusActionBusy(actionId);
    setStatusActionNotice("");
    try {
      if (mode === "agent") {
        const result = await invoke<RemoteActionResult>("restart_micro_ros_agent", { profile });
        if (actionGeneration !== connectionGenerationRef.current) return;
        setStatusActionNotice(result.ok ? result.message : `${result.message}：${result.detail || result.exitCode}`,!result.ok);
        try {
          const agent = nativeDesktop() ? observationValue<AgentServiceStatus>(await sharedObservations.refresh("agent", true)) : await invoke<AgentServiceStatus>("check_micro_ros_agent", { profile });
          if (actionGeneration !== connectionGenerationRef.current) return;
          setAgentStatus(agent);
          setAgentError("");
        } catch (reason) {
          if (actionGeneration !== connectionGenerationRef.current) return;
          setAgentStatus(null);
          setAgentError(reason instanceof Error ? reason.message : String(reason));
        }
        return;
      }
      if (isIdentification(mode) || ["teleop", "trajectory", "teaching", "moveit"].includes(mode)) await checkControllerQueryForRestore(actionGeneration);
      if (isIdentification(mode) || mode === "teleop" || mode === "trajectory" || mode === "teaching") {
        if (isFault11Latched(hardwareStatus)) {
          throw new Error("需先安全回零/托住，再重启 STM32（无软恢复）");
        }
        // Teleop/Trajectory use SSH safe_stop (fail closed); do not publish one-shot Bridge HOLD.
        // Native lifecycle safely stops the owning hardware before removing any controller.
        setStatusActionNotice(trajectoryDrive ? "保持并核验静止 → 核验输出关闭 → 配置驱动并核验新会话…" : "安全回零 → 清理旧进程 → 启动并核验目标模式…");
      }
      const result = await armWorkflow.run(mode, mode === "teaching" || Boolean(trajectoryDrive), trajectoryDrive);
      if (actionGeneration !== connectionGenerationRef.current) return;
      setStatusActionNotice(result.ok ? result.message : `${result.message}：${result.detail || result.exitCode}`,!result.ok);
      await refreshUsbAndArm();
      if (result.ok && (isIdentification(mode) || ["teleop", "trajectory", "teaching", "moveit"].includes(mode))) {
        const verified = await fetchRosControllers(true, true);
        if (actionGeneration !== connectionGenerationRef.current) return;
        if (!controllerStatusFresh(verified)) throw new Error(`模式启动后 Controller 状态未确认：${verified.message}`);
        const confirmed = isIdentification(mode)
          ? identificationControllers(mode, verified, mode !== "friction-id" || verified.controllers.some(c => c.name === "gripper_trajectory_controller") ? 127 : 63)
          : mode === "teaching" ? teachingControllersReady(verified)
          : mode === "teleop" ? isArmTeleopControllerActive(verified) : isArmTrajectoryControllerActive(verified);
        if (!confirmed) throw new Error("模式启动后目标 Controller 未确认 active");
      } else await refreshRosControllers();
    } catch (reason) {
      if (actionGeneration !== connectionGenerationRef.current) return;
      setStatusActionNotice(reason instanceof Error ? reason.message : String(reason),true);
    } finally {
      if (actionGeneration === connectionGenerationRef.current) {
        statusActionInFlightRef.current = false;
        setStatusActionBusy(null);
      }
    }
  }

  function handleStatusCardAction(action: StatusCardAction, _card: StatusCardModel) {
    if (action.id === "usb-refresh") {
      setStatusActionNotice("正在刷新 USB / 运行态…");
      void refreshUsbAndArm().then(() => setStatusActionNotice("USB / 运行态已刷新"));
      return;
    }
    if (action.id === "agent-restart") {
      void runStatusRestart("agent-restart", "agent");
      return;
    }
    if (action.id === "teleop-restart") {
      void runStatusRestart("teleop-restart", "teleop");
      return;
    }
    if (action.id === "trajectory-restart") {
      setAppPage("control");
      setStatusActionNotice("请在 Trajectory 中选择驱动模式并确认切换");
      return;
    }
    if (action.id === "realsense-restart") {
      void restartD435i();
      return;
    }
    if (action.id === "vla-start") {
      void runVlaStart();
      return;
    }
    if (action.id === "vla-stop") {
      void runVlaStop(false);
    }
  }

  function handleStatusQuickAction(id: IdentificationMode | "teleop" | "trajectory" | "vla" | "teaching" | "stop" | "disable-stop" | "force-exit", trajectoryDrive?: TrajectoryDriveRequest) {
    if (id === "teaching") void runStatusRestart("teaching-restart", "teaching");
    else if (id === "teleop") void runStatusRestart("teleop-restart", "teleop");
    else if (id === "trajectory" || isIdentification(id)) void runStatusRestart("trajectory-restart", id, trajectoryDrive);
    else if (id === "vla") void runVlaStart();
    else void runVlaStop(true, id === "disable-stop" || id === "force-exit", id === "force-exit");
  }

  useEffect(() => {
    if (stage !== "connected" || nativeDesktop()) return;
    const timer = window.setInterval(() => void refreshTopics(false), settings.refreshIntervalSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [refreshTopics, settings.refreshIntervalSeconds, stage]);



  function clearConnectionData() {
    motionErrorSampler.current.reset();
    setMotionErrorStatus(EMPTY_MOTION_ERROR_STATUS);
    setMotionErrorSubscriptionError("");
    setPoseToSave(null);
    setPositionEditRequest(undefined);
    setPoseSaveError("");
    connectionGenerationRef.current += 1;
    setTopicsVisited(false);
    setRobotVisited(false);
    topicRefreshInFlightRef.current = false;
    setSshOk(false);
    setBridgeUp(false);
    setAgentChecked(false);
    setFailedStep(null);
    setErrorCopied(false);
    setTopics([]);
    setTopicFilter("");
    setSelected("");
    setSelectedGraphType("");
    setSelectedNode("");
    setTopicSubscribeError("");
    setMessages({});
    setUrdf("");
    setJointState(null);
    setHardwareStatus(null);
    previousFault.current = undefined;
    setBridgeHello(null);
    setBridgeVersionCheck(null);
    setVersionDialogOpen(false);
    setDeployProgress([]);
    setAgentStatus(null);
    setAgentError("");
    setUsbProbe(null);
    setUsbChecked(false);
    setArmMode(null);
    d435iInFlight.current = false;
    setD435iBusy(false);
    statusActionInFlightRef.current = false;
    setStatusActionBusy(null);
    setStatusActionNotice("");
    controllers.reset();
    setFocusController("");
    setTopicRefreshing(false);
    setTopicRefreshError("");
    setControlStreaming(false);
    setGravitySessionActive(false);
    setEffectiveLocalPort(null);
    setLiveUpdates(true);
    setRosbagStatus(null);
    setRosbagPlayStatus(null);
    setBagClockMs(null);
    setBagOriginMs(null);
    setBagWallStartedAtMs(null);
    bagPlayingRef.current = false;
    bagClockMsRef.current = null;
    setBagBusy(false);
    setBagNotice("");
    setToolbarBusy("");
    setToolbarNotice("");
    // Keep Monitor panel config; clear live points by reloading persisted configs without points.
    setMonitorData(current => nativeDesktop() ? clearMonitorSamples(current) : loadMonitorWorkspace(profile.jointStateTopic));
  }

  function acceptSharedSession(sharedProfile: ConnectionProfile, hello: BridgeHello, discovered: TopicInfo[]) {
      setProfile(sharedProfile);
      setEffectiveLocalPort(sharedProfile.localPort);
      setSshOk(true); setBridgeUp(true); setError("");
      setBridgeHello({ bridgeVersion: hello.bridge_version, bridgeBuildId: hello.bridge_build_id,
        runtimeGateway: hello.runtime_gateway, frictionSweepSupported: hello.friction_sweep_supported,
        frictionDirectionSupported: hello.friction_direction_supported,
        frictionTripleSupported: hello.friction_triple_supported,
        wideIdentificationSupported: hello.wide_identification_supported,
        managedGravitySupported: hello.managed_gravity_supported,
        gravityProfilesSupported: hello.gravity_profiles_supported,
        gravityTableSupported: hello.gravity_table_supported,
        rosDistro: hello.ros_distro, controllersInfoSupported: hello.controllers_info_supported,
        topicUnsubscribeSupported: hello.topic_unsubscribe_supported,
        rgbdSubscriptionIdSupported: hello.rgbd_subscription_id_supported,
        objectDetectionSupported: hello.object_detection_supported, visualPickSupported: hello.visual_pick_supported });
      setTopics(discovered);
      bridge.send({ op: "subscribe", topic: sharedProfile.urdfTopic, type: "std_msgs/msg/String" });
      bridge.send({ op: "subscribe", topic: sharedProfile.jointStateTopic, type: "sensor_msgs/msg/JointState" });
      if (sharedProfile.jointStateTopic !== "/joint_states") bridge.send({ op: "subscribe", topic: "/joint_states", type: "sensor_msgs/msg/JointState" });
      bridge.send({ op: "subscribe", topic: sharedProfile.statusTopic, type: "microros_stm32h723_bridge/msg/HardwareStatus" });
      bridge.send({ op: "subscribe", topic: VLA_CHUNK_TOPIC, type: VLA_CHUNK_MESSAGE_TYPE });
      setStage("connected");
      setOfflineWorkspace(false);
      const versionCheck = checkBridgeVersion(hello);
      setBridgeVersionCheck(versionCheck);
      if (nativeMain && versionCheck.status === "mismatch") setVersionDialogOpen(true);
  }
  const recovery = useBridgeRecovery({
    bridge, main: nativeMain, connected: stage === "connected", profile, port: effectiveLocalPort,
    reset: () => { clearConnectionData(); setStage("bridge"); setError(""); },
    restored: (active, hello, topics) => {
      acceptSharedSession(active, hello, topics);
      setProfile(profile); // Keep the preferred port for subsequent manual connections.
    },
    failed: reason => { setFailedStep("bridge"); setError(reason); setStage("failed"); },
  });
  const mainRecovery = useNativeMainRecovery({
    enabled: nativeMain, bridge, reset: clearConnectionData, connected: acceptSharedSession,
  });
  useNativePageSession({
    page: hostedPage, bridge, reset: () => { clearConnectionData(); setStage("bridge"); },
    profile: setProfile, connected: acceptSharedSession,
    disconnected: message => { setStage("idle"); setError(message); },
  });
  const migrationBusyReason = handeyeBusy ? `标定${handeyeBusy}中，请完成后移动页面` :
    positionsEditor.saving || motionGroups.saving ? "正在保存编辑内容，请稍后移动页面" :
    statusActionBusy ? "控制模式操作中，请完成后移动页面" : controllerAction ? "Controller 切换中，请完成后移动页面" :
    controlStreaming ? "电机指令发送中，请先停止" : gravitySessionActive ? "重力辨识中，请结束后移动页面" :
    hostedPage === "motion" && positionMotion.busy ? "运动任务尚未结束，请确认停止后移动页面" : pageBusy ? pageBusy : bagBusy ? "录制或回放操作中，请稍后移动页面" : "";
  useEffect(() => {
    if (!hostedPage) return;
    void invoke("workspace_page_ready", { busyReason: migrationBusyReason }).catch(reason => setError(String(reason)));
  }, [hostedPage, migrationBusyReason]);

  async function connect() {
    if (offlineEntry.current || mainRecovery.pending || mainRecovery.error) return;
    clearConnectionData();
    setError("");
    setErrorCopied(false);
    setStatusHighlightCardId(null);
    localStorage.setItem("easy-debug-profile", JSON.stringify(profile));
    const startedAt = Date.now();
    let activeStep: ConnectStepId = "ssh";
    try {
      setStage("ssh");
      activeStep = "ssh";
      await invoke("check_ssh", { profile });
      setSshOk(true);
      setRecentHosts(rememberSuccessfulHost(profile));

      setStage("tunnel");
      activeStep = "session";
      const localPort = await invoke<number>("start_session", { profile });
      setEffectiveLocalPort(localPort);

      setStage("bridge");
      activeStep = "bridge";
      const hello = await bridge.connect({ ...profile, localPort });
      setBridgeUp(true);
      setBridgeHello(current => ({ ...current, bridgeVersion: hello.bridge_version, bridgeBuildId: hello.bridge_build_id,
        rosDistro: hello.ros_distro, controllersInfoSupported: hello.controllers_info_supported,
        frictionSweepSupported: hello.friction_sweep_supported,
        frictionDirectionSupported: hello.friction_direction_supported,
        frictionTripleSupported: hello.friction_triple_supported,
        wideIdentificationSupported: hello.wide_identification_supported,
        managedGravitySupported: hello.managed_gravity_supported,
        gravityProfilesSupported: hello.gravity_profiles_supported,
        gravityTableSupported: hello.gravity_table_supported,
        topicUnsubscribeSupported: hello.topic_unsubscribe_supported }));
      const versionCheck = checkBridgeVersion(hello);
      setBridgeVersionCheck(versionCheck);
      if (versionCheck.status === "mismatch") {
        setVersionDialogOpen(true);
      } else if (versionCheck.status === "unknown") {
        setToolbarNotice(
          `${versionCheck.message}：远端 ${formatBridgeVersionLabel(versionCheck.remote)}，本地期望 ${formatBridgeVersionLabel(versionCheck.local)}`,
        );
      }
      const discovered = await bridge.listTopics();
      setTopics(discovered);
      setTopicRefreshError("");
      bridge.send({ op: "subscribe", topic: profile.urdfTopic, type: "std_msgs/msg/String" });
      bridge.send({ op: "subscribe", topic: profile.jointStateTopic, type: "sensor_msgs/msg/JointState" });
      if (profile.jointStateTopic !== "/joint_states") {
        bridge.send({ op: "subscribe", topic: "/joint_states", type: "sensor_msgs/msg/JointState" });
      }
      bridge.send({ op: "subscribe", topic: profile.statusTopic, type: "microros_stm32h723_bridge/msg/HardwareStatus" });
      // VlaJointChunk (positions[]); Bridge runtime decode required for Hz/Monitor sampling.
      bridge.send({ op: "subscribe", topic: VLA_CHUNK_TOPIC, type: VLA_CHUNK_MESSAGE_TYPE });

      setStage("connected");
      activeStep = "agent";
      if (!nativeDesktop()) {
      try {
        setAgentStatus(await invoke<AgentServiceStatus>("check_micro_ros_agent", { profile }));
        setAgentError("");
      } catch (reason) {
        setAgentStatus(null);
        setAgentError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setAgentChecked(true);
      }
      void invoke<UsbProbeStatus>("probe_jetson_usb", { profile })
        .then((usb) => { setUsbProbe(usb); setUsbChecked(true); })
        .catch((reason) => {
          setUsbProbe({
            mcuPresent: false,
            mcuVidPid: "",
            realsensePresent: false,
            realsenseLines: [],
            rawLsusb: "",
            error: reason instanceof Error ? reason.message : String(reason),
          });
          setUsbChecked(true);
        });
      void invoke<ArmModeStatus>("probe_arm_mode", { profile })
        .then(setArmMode)
        .catch(() => undefined);
      }
      rememberLastKnownDomainId(profile.rosDomainId);
      setLastKnownDomainId(profile.rosDomainId);
      const successHistory = rememberConnectHistory({
        outcome: "success",
        host: profile.host,
        finishedAt: Date.now(),
        durationMs: Date.now() - startedAt,
      });
      setConnectHistory(successHistory);
      if (navigateStatusOnConnect) {
        setAppPage("status");
      }

      if (!nativeDesktop()) {
      void invoke<RosbagStatus>("get_rosbag_status", { profile })
        .then(setRosbagStatus)
        .catch((reason) => setToolbarNotice(`无法读取 rosbag 状态：${reason instanceof Error ? reason.message : String(reason)}`,true));
      const playbackGeneration = connectionGenerationRef.current;
      void invoke<RosbagPlayStatus>("get_rosbag_play_status", { profile })
        .then(status => { if (connectionGenerationRef.current === playbackGeneration) setRosbagPlayStatus(status); })
        .catch(() => undefined);
      }
    } catch (reason) {
      const raw = reason instanceof Error ? reason.message : String(reason);
      const formatted = formatConnectError(raw, activeStep);
      setFailedStep(activeStep);
      setError(formatted);
      setStage("failed");
      const failureHistory = rememberConnectHistory({
        outcome: "failure",
        host: profile.host,
        finishedAt: Date.now(),
        durationMs: Date.now() - startedAt,
        failedStep: activeStep,
        reason: formatted,
      });
      setConnectHistory(failureHistory);
      await invoke("stop_session").catch(() => undefined);
    }
  }

  function pickRecentHost(host: RecentHost) {
    setProfile((current) => applyRecentHostToProfile(current, host));
  }

  async function copyConnectError() {
    if (!error) return;
    try {
      await navigator.clipboard.writeText(error);
      setErrorCopied(true);
      window.setTimeout(() => setErrorCopied(false), 1600);
    } catch {
      setErrorCopied(false);
    }
  }

  async function upgradeBridge() {
    setVersionDialogOpen(false);
    setDeployProgress(["准备升级 Bridge…"]);
    setStage("upgrading");
    setError("");
    bridge.close();
    await invoke("stop_session").catch(() => undefined);
    let unlisten: (() => void) | undefined;
    let receiving = true;
    try {
      unlisten = await listen<string>("bridge-deploy-progress", (event) => {
        if (receiving) setDeployProgress((lines) => appendDeployLog(lines, event.payload));
      });
    } catch {
      // Browser / test environments without the event plugin still show stage text.
    }
    try {
      const result = await invoke<{ ok: boolean; message: string; log: string }>("deploy_bridge", { profile });
      receiving = false;
      setDeployProgress((lines) => appendDeployLog(lines, result.message || "Bridge 升级完成"));
      setToolbarNotice(result.message || "Bridge 已升级");
      await connect();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setStage("failed");
      receiving = false;
      setDeployProgress((lines) => appendDeployLog(lines, `[error] ${reason instanceof Error ? reason.message : String(reason)}`));
    } finally {
      receiving = false;
      unlisten?.();
    }
  }

  function skipBridgeUpgrade() {
    setVersionDialogOpen(false);
    if (bridgeVersionCheck?.status === "mismatch") {
      setToolbarNotice(
        `已跳过 Bridge 升级：远端 ${formatBridgeVersionLabel(bridgeVersionCheck.remote)}，本地期望 ${formatBridgeVersionLabel(bridgeVersionCheck.local)}`,
      );
    }
  }

  async function disconnect() {
    if (controlStreaming) {
      await bridge.request({
        op: "joint_command", mode: 3, position: 0, velocity: 0, kp: 0, kd: 0, effort: 0,
      }).catch(() => undefined);
    }
    bridge.close();
    await invoke("stop_session").catch(() => undefined);
    clearConnectionData();
    if (pendingProfile) {
      setProfile(pendingProfile);
      setPendingProfile(null);
    }
    setStage("idle");
  }

  function openConnectionSettings() {
    setProfileDraft(pendingProfile ?? profile);
    setConnectionDialogOpen(true);
  }

  function saveConnectionSettings() {
    localStorage.setItem("easy-debug-profile", JSON.stringify(profileDraft));
    setPendingProfile(profileDraft);
    setConnectionDialogOpen(false);
    setToolbarNotice("连接配置已保存，将在下次重连时生效");
  }

  function openToolbarSettings() {
    setSettingsDraft(settings);
    setSettingsDialogOpen(true);
  }

  function saveToolbarSettings() {
    const next = {
      refreshIntervalSeconds: Math.min(300, Math.max(5, Math.round(settingsDraft.refreshIntervalSeconds || 30))),
      includeMessagePreviews: settingsDraft.includeMessagePreviews,
    };
    setSettings(next);
    localStorage.setItem("robot-console-toolbar-settings", JSON.stringify(next));
    setSettingsDialogOpen(false);
    setToolbarNotice(`设置已保存：每 ${next.refreshIntervalSeconds} 秒自动刷新`);
  }

  function resetWorkspaceLayout() {
    if (appPage === "motion") { setRobotMode("normal");setOtherMotionFocus(false);setMotionNav(false);setMotionLayoutReset((value) => value + 1); setMotionControllersOpen(false); setToolbarNotice("Motion 布局已恢复默认值"); return; }
    setLayout({ ...defaultLayoutSizes });
    setPanels({ ...defaultPanelState });
    setSidebars({ ...defaultSidebarState });
    setToolbarNotice("工作区布局已恢复默认值");
  }

  async function toggleRosbagRecording(forceStop = false) {
    const generation = connectionGenerationRef.current;
    if (toolbarBusy || (nativeDesktop() && !rosbagStatus && !forceStop)) return;
    setToolbarBusy("record");
    setToolbarNotice("");
    try {
      const command = forceStop || rosbagStatus?.recording ? "stop_rosbag_recording" : "start_rosbag_recording";
      const status = await invoke<RosbagStatus>(command, { profile });
      if (generation !== connectionGenerationRef.current) return;
      if (nativeDesktop()) await sharedObservations.refresh("bag_record", true);
      else setRosbagStatus(status);
      if (generation !== connectionGenerationRef.current) return;
      setToolbarNotice(`${status.message}${status.outputPath ? `：${status.outputPath}` : ""}`);
    } catch (reason) {
      if (generation !== connectionGenerationRef.current) return;
      setToolbarNotice(`rosbag 操作失败：${reason instanceof Error ? reason.message : String(reason)}`,true);
    } finally {
      if (generation === connectionGenerationRef.current) setToolbarBusy("");
    }
  }


  async function refreshBagPlayStatus() {
    const generation = connectionGenerationRef.current;
    try {
      const status = nativeDesktop()
        ? observationValue<RosbagPlayStatus>(await sharedObservations.refresh("bag_play", true))
        : await invoke<RosbagPlayStatus>("get_rosbag_play_status", { profile });
      if (generation !== connectionGenerationRef.current) return;
      if (nativeDesktop()) { setBagNotice(status.message); return; }
      setRosbagPlayStatus(status);
      setBagNotice(status.message);
      bagPlayingRef.current = Boolean(status.playing);
      if (!status.playing) {
        bagClockMsRef.current = null;
        setBagClockMs(null);
        setBagOriginMs(null);
        setBagWallStartedAtMs(null);
      } else if (bagWallStartedAtMs == null) {
        setBagWallStartedAtMs(performance.now());
      }
    } catch (reason) {
      if (generation !== connectionGenerationRef.current) return;
      setBagNotice(`无法读取 bag 回放状态：${reason instanceof Error ? reason.message : String(reason)}`,true);
    }
  }

  async function startBagPlay(bagPath: string) {
    const generation = connectionGenerationRef.current;
    setBagBusy(true);
    setBagNotice("");
    try {
      const status = await invoke<RosbagPlayStatus>("start_rosbag_playback", { profile, bagPath });
      if (generation !== connectionGenerationRef.current) return;
      if (nativeDesktop()) {
        await sharedObservations.refresh("bag_play", true);
        if (generation === connectionGenerationRef.current) setBagNotice(status.message);
        return;
      }
      setRosbagPlayStatus(status);
      setBagNotice(status.message);
      bagPlayingRef.current = Boolean(status.playing);
      bagClockMsRef.current = null;
      setBagClockMs(null);
      setBagOriginMs(null);
      setBagWallStartedAtMs(status.playing ? performance.now() : null);
      // On capable Bridges Monitor owns /clock for exactly the playback interval.
      if (status.playing && !scopedTopics) {
        try {
          await bridge.request({
            op: "subscribe",
            topic: "/clock",
            type: "rosgraph_msgs/msg/Clock",
          });
        } catch (reason) {
          setBagNotice(
            `${status.message}（/clock 订阅未成功：${reason instanceof Error ? reason.message : String(reason)}；将回退消息 stamp / 墙钟）`,
          );
        }
      }
    } catch (reason) {
      if (generation !== connectionGenerationRef.current) return;
      if (!nativeDesktop()) { bagPlayingRef.current = false; setBagWallStartedAtMs(null); }
      setBagNotice(`bag 回放失败：${reason instanceof Error ? reason.message : String(reason)}`,true);
    } finally {
      if (generation === connectionGenerationRef.current) setBagBusy(false);
    }
  }

  async function stopBagPlay() {
    const generation = connectionGenerationRef.current;
    setBagBusy(true);
    setBagNotice("");
    try {
      const status = await invoke<RosbagPlayStatus>("stop_rosbag_playback", { profile });
      if (generation !== connectionGenerationRef.current) return;
      if (nativeDesktop()) {
        await sharedObservations.refresh("bag_play", true);
        if (generation === connectionGenerationRef.current) setBagNotice(status.message);
        return;
      }
      setRosbagPlayStatus(status);
      setBagNotice(status.message);
    } catch (reason) {
      if (generation !== connectionGenerationRef.current) return;
      setBagNotice(`停止 bag 回放失败：${reason instanceof Error ? reason.message : String(reason)}`,true);
    } finally {
      if (generation === connectionGenerationRef.current) {
        if (!nativeDesktop()) {
          bagPlayingRef.current = false; bagClockMsRef.current = null;
          setBagClockMs(null); setBagOriginMs(null); setBagWallStartedAtMs(null);
        }
        setBagBusy(false);
      }
    }
  }

  async function saveDiagnostics() {
    if (toolbarBusy) return;
    const localPath = await save({
      title: "保存 Robot Console 诊断快照",
      defaultPath: `robot-console-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!localPath) return;
    setToolbarBusy("diagnostics");
    setToolbarNotice("");
    try {
      await invoke("save_diagnostics_snapshot", {
        localPath,
        content: buildDiagnosticsSnapshot({
          profile,
          topics,
          rosControl,
          agentStatus,
          agentError,
          hardwareStatus,
          selectedTopic: selected,
          messages,
          liveUpdates,
          includeMessagePreviews: settings.includeMessagePreviews,
        }),
      });
      setToolbarNotice(`诊断快照已保存：${localPath}`);
    } catch (reason) {
      setToolbarNotice(`诊断快照保存失败：${reason instanceof Error ? reason.message : String(reason)}`,true);
    } finally {
      setToolbarBusy("");
    }
  }

  function inspectController(name: string) {
    setFocusController(name);
    setSelectedNode(`/${name.replace(/^\/+/, "")}`);
    setAppPage("dashboard");
  }
  function manageController(name: string) {
    setFocusController(name);
    setAppPage("control");
  }

  async function selectTopic(topic: TopicInfo) {
    const generation = connectionGenerationRef.current;
    setSelected(topic.name);
    setSelectedGraphType(topic.types[0] ?? "");
    setSelectedNode("");
    setFocusController("");
    setTopicSubscribeError("");
    if (!topic.types[0]) {
      setTopicSubscribeError("该 Topic 没有可用消息类型");
      return;
    }
    if (scopedTopics || topic.types[0] === "sensor_msgs/msg/Image") { setInspectorSubscriptionRevision((current) => current + 1); return; }
    try {
      await bridge.request({ op: "subscribe", topic: topic.name, type: topic.types[0] });
    } catch (reason) {
      if (generation === connectionGenerationRef.current) {
        setTopicSubscribeError(reason instanceof Error ? reason.message : String(reason));
      }
    }
  }

  const statusLights = deriveConnectStatusLights({
    stage,
    failedStep,
    sshOk,
    bridgeUp: bridgeUp || stage === "connected",
    agentOnline: isAgentOnline(agentStatus),
    agentChecked,
    agentError,
    hardwareReceived: Boolean(hardwareStatus),
  });
  const domainHint = domainMismatchHint(profile.rosDomainId, lastKnownDomainId);
  const rosReady = isRosReady(jointState);
  const connectBusy = mainRecovery.pending || Boolean(mainRecovery.error) || openingOffline || ["ssh", "tunnel", "bridge", "upgrading"].includes(stage);
  const historyLine = formatConnectHistoryLine(connectHistory);
  const faultCode = hardwareStatus?.fault_code;
  const faultModeLabel = hardwareStatus ? formatHardwareMode(hardwareStatus) : "";
  const faultMode = faultModeLabel && faultModeLabel !== "—" ? faultModeLabel : null;

  function openFaultOnStatus() {
    setAppPage("status");
    setStatusHighlightCardId("hardware");
  }

  function openVersionPrompt() {
    if (bridgeVersionCheck?.status === "mismatch") {
      setVersionDialogOpen(true);
    } else if (bridgeVersionCheck?.status === "unknown") {
      setToolbarNotice(
        `${bridgeVersionCheck.message}：远端 ${formatBridgeVersionLabel(bridgeVersionCheck.remote)}，本地期望 ${formatBridgeVersionLabel(bridgeVersionCheck.local)}`,
      );
    }
  }

  function handleConnectShellKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === "Escape" && error) {
      event.preventDefault();
      setError("");
      setErrorCopied(false);
      return;
    }
    if (event.key !== "Enter" || connectBusy || stage === "connected") return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "TEXTAREA" || target.tagName === "BUTTON" || target.isContentEditable)) return;
    if (target?.closest("details.profile-advanced") && !(target instanceof HTMLInputElement)) return;
    event.preventDefault();
    void connect();
  }

  async function openOfflineHandeye() {
    if (!nativeMain) { setManageHandeye(true); return; }
    await openNativeOffline("handeye");
  }

  async function openNativeOffline(page: "handeye" | "gravity" | "motion", tab?: "positions" | "groups") {
    if (offlineEntry.current || connectBusy) return;
    offlineEntry.current = true; setOpeningOffline(true); setError("");
    try {
      await invoke("native_offline_profile", {profile});
      localStorage.setItem("easy-debug-profile", JSON.stringify(profile));
      if (tab) await invoke("workspace_open_motion", {tab, profileKey: positionProfileKey});
      else await invoke("workspace_select", {page});
      setLocalAppPage(page); setOfflineWorkspace(true);
    } catch (reason) { setError(String(reason)); }
    finally { offlineEntry.current = false; setOpeningOffline(false); }
  }

  async function openRobotMotion() {
    if (!nativeDesktop()) { setMotionTab("robot"); setAppPage("motion"); return; }
    try {
      await invoke("workspace_open_motion", {tab: "robot", profileKey: positionProfileKey});
    } catch (reason) { setError(String(reason)); }
  }

  async function openOfflineMotion(tab: "positions" | "groups") {
    if (!nativeMain) { if (tab === "positions") setManagePositions(true); else setManageMotionGroups(true); return; }
    await openNativeOffline("motion", tab);
  }

  const renderGroupEditor = (offline = false) => <MotionGroupsPage active={offline || appPage === "motion" && motionTab === "groups" && windowVisible} profileKey={positionProfileKey} groups={motionGroups.groups}
    positions={positionStore.profiles[positionProfileKey]?.positions ?? []}
    ready={motionGroups.ready} saving={motionGroups.saving} error={motionGroups.error}
    urdfXml={urdf || previewUrdf} homePositions={positionMotion.homePositions}
    onSave={motionGroups.saveGroup} onDelete={motionGroups.deleteGroup} motion={positionMotion}
    onBack={offline ? () => setManageMotionGroups(false) : undefined}
    onOpenPoseLibrary={(id,intent) => { if(id)setPositionEditRequest({id,intent}); if (offline) { setManageMotionGroups(false); setManagePositions(true); } else setMotionTab("positions"); }} />;

  useTerminalLines("Deploy",nativeDesktop()?[]:deployProgress);
  useTerminalMessage("Connection", hostedPage ? "" : error, "error");
  useTerminalMessage("Connection", hostedPage ? "" : agentError, "error");
  useTerminalMessage("Connection", hostedPage ? "" : stageNames[stage]);
  useTerminalMessage("Topics", [topicSubscribeError,topicRefreshError].filter(Boolean).join("\n"), "error");
  useTerminalMessage("Motion", [trajectoryStateError,poseSaveError].filter(Boolean).join("\n"), "error");
  useTerminalMessage("Monitor", [monitorHistoryError,motionErrorSubscriptionError].filter(Boolean).join("\n"), "error");
  useTerminalMessage("Monitor", [monitorCapture.notice,monitorHistoryNotice].filter(Boolean).join("；"));
  useTerminalMessage("Rosbag", rosbagPlayStatus?.message === bagNotice ? "" : rosbagPlayStatus?.message);
  useTerminalMessage("Window", workspace.error, "error");
  useTerminalMessage("Connection", mainRecovery.error, "error");
  const terminal = <Terminal windowKey={hostedPage??"main"} profile={stage === "connected" ? profile : undefined} visible={!hostedPage || Boolean(workspace.snapshot.pages[hostedPage]?.detached || workspace.snapshot.pages[hostedPage]?.recovery_required)} />;

  if (nativeMain && stage !== "connected" && offlineWorkspace) {
    return <div className="terminal-host"><NativeOfflineWorkspace page={appPage} snapshot={workspace.snapshot} onSelect={setAppPage}
      onConnection={() => setOfflineWorkspace(false)} onError={setError} error={workspace.error || error}
      onDismissError={() => { workspace.dismissError(); setError(""); }} />{terminal}</div>;
  }
  if (!hostedPage && stage !== "connected" && offlineIdentification) {
    return <div className="terminal-host">
      <GravityIdentificationPage bridge={bridge} connected={false} onBack={() => setOfflineIdentification(false)} />
      {terminal}
    </div>;
  }
  if (!hostedPage && stage !== "connected" && manageHandeye) {
    return <div className="terminal-host"><main className="handeye-offline"><ActionButton onClick={() => setManageHandeye(false)}>返回连接</ActionButton><HandeyeCalibrationPage session={handeyeSession} profile={profile} bridge={bridge} connected={false} active={windowVisible} onMotion={() => { setManageHandeye(false); setManagePositions(true); }} /></main>{terminal}</div>;
  }

  if (!hostedPage && stage !== "connected" && manageMotionGroups) {
    return <div className="terminal-host"><main className="connect-shell"><section className="offline-motion-groups">
      <MotionLayoutProvider active>{renderGroupEditor(true)}</MotionLayoutProvider>
    </section></main>{terminal}</div>;
  }

  if (!hostedPage && stage !== "connected" && managePositions) {
    return (
      <div className="terminal-host"><main className="connect-shell">
        <PositionPage
          profileKey={positionProfileKey}
          editRequest={positionEditRequest}
          store={positionStore} ready={positionsEditor.ready} saving={positionsEditor.saving} error={positionsEditor.error}
          urdfXml={urdf || previewUrdf}
          onUpdate={editPosition}
          onDelete={removePosition}
          motion={positionMotion}
          onBack={() => setManagePositions(false)}
       />
      </main>{terminal}</div>
    );
  }

  if (!hostedPage && stage !== "connected") {
    return (
      <div className="terminal-host"><main className="connect-shell" onKeyDown={handleConnectShellKeyDown}>
        <section className="connect-card">
          <div className="brand"><img className="brand-mark" src={robotConsoleIcon} alt="" /><div><h1>Robot Console</h1><p>ROS 2 机器人调试工作台</p></div></div>
          {historyLine && (
            <p className="connect-history" aria-label="上次连接记录" title={historyLine}>{historyLine}</p>
          )}
          {recentHosts.length > 0 && (
            <div className="recent-hosts" aria-label="最近主机">
              <span className="recent-hosts-label">最近主机</span>
              <div className="recent-hosts-list">
                {recentHosts.map((host) => (
                  <button
                    key={`${host.host}:${host.sshPort}:${host.username}`}
                    type="button"
                    className="recent-host-chip"
                    title={`${host.host}${host.username ? ` · ${host.username}` : ""} · 端口 ${host.sshPort}`}
                    onClick={() => pickRecentHost(host)}
                  >
                    {host.host}{host.username ? `@${host.username}` : ""}
                  </button>
                ))}
              </div>
            </div>
          )}
          <ProfileForm profile={profile} onChange={setProfile} />
          {(stage !== "idle" || error) && (
            <ConnectStepProgress stage={stage} failedStep={failedStep} agentChecked={agentChecked} />
          )}
          <ConnectStatusStrip lights={statusLights} domainHint={domainHint} versionCheck={bridgeVersionCheck} />
          <div className="connect-actions">
            <span className={`status ${stage}`}>{stageNames[stage]}</span>
            <div className="connect-action-buttons">
              {stage === "failed" && (
                <ActionButton type="button" className="ghost retry-connect" onClick={() => void connect()} disabled={connectBusy} title="从检查 SSH 起重新连接（非整步断点续传）">
                  重试
                </ActionButton>
              )}
              <ActionButton type="button" className="primary" onClick={() => void connect()} disabled={connectBusy}>连接 Jetson</ActionButton>
              {nativeMain && Object.values(workspace.snapshot.pages).some(page => page?.ready) && <ActionButton type="button" className="ghost" onClick={() => {
                const retained = (Object.keys(workspace.snapshot.pages) as AppPage[]).find(page => workspace.snapshot.pages[page]?.ready);
                if (retained && !workspace.snapshot.pages[appPage]?.ready) setAppPage(retained);
                setOfflineWorkspace(true);
              }}>返回已打开页面</ActionButton>}
              <ActionButton type="button" className="ghost" disabled={connectBusy} onClick={() => void openOfflineMotion("positions")}>管理姿态库</ActionButton>
              <ActionButton type="button" className="ghost" disabled={connectBusy} onClick={() => nativeMain ? void openNativeOffline("gravity") : setOfflineIdentification(true)}>重力与摩擦力辨识</ActionButton>
              <ActionButton type="button" className="ghost" disabled={connectBusy} onClick={() => void openOfflineHandeye()}>手眼标定 / 离线样本</ActionButton>
              <ActionButton type="button" className="ghost" disabled={connectBusy} onClick={() => void openOfflineMotion("groups")}>管理动作组</ActionButton>
            </div>
          </div>
          {recovery.recovering && <div role="status">正在恢复 Bridge 连接…
            <ActionButton type="button" onClick={() => { recovery.cancel(); void disconnect(); }}>取消重连</ActionButton>
          </div>}
          {mainRecovery.pending && <p role="status">正在恢复共享会话…</p>}
          {mainRecovery.error && <div role="alert">{mainRecovery.error}<ActionButton type="button" onClick={mainRecovery.retry}>重试恢复共享会话</ActionButton></div>}
          {openingOffline && <p role="status">正在同步离线配置…</p>}
          {deployProgress.length > 0 && <TerminalLink source="Deploy">查看部署日志</TerminalLink>}
          {error && (
            <div className="error-panel" role="alert">
              <p className="error-box">{operationFailureSummary(error)}</p>
              <TerminalLink source="Connection">查看连接日志</TerminalLink>
              <div className="error-panel-actions">
                <IconButton icon="copy" label={errorCopied ? "已复制" : "复制错误"} type="button" className="copy-error" onClick={() => void copyConnectError()} />
                <IconButton icon="close" label="关闭" type="button" className="dismiss-error" onClick={() => { setError(""); setErrorCopied(false); }} title="Esc 也可关闭" />
              </div>
            </div>
          )}
        </section>
      </main>{terminal}</div>
    );
  }

  const connectionPanel = hostedPage ? <span>{profile.host} · {stage === "connected" ? "共享会话" : "未连接"}</span> : <div className="connection-panel">
        <ActionButton
          type="button"
          className="toolbar-action switch-host"
          aria-label="断开并重连…"
          onClick={() => void disconnect()}
          title="断开当前会话并返回连接页；不会保留本会话，可再选主机重连"
        >
          <span aria-hidden="true">⇄</span>断开并重连…
        </ActionButton>
        <IconButton icon="link" label="连接配置" type="button" className="toolbar-action" onClick={openConnectionSettings} title="编辑 SSH 与 ROS 连接配置；重连后生效" />
        <IconButton icon="settings" label="设置" type="button" className="toolbar-action" onClick={openToolbarSettings} title="配置自动刷新、诊断快照与连接后导航" />
        {toolbarNotice && <TerminalLink source="System">查看操作结果</TerminalLink>}
        <ConnectStatusStrip
          lights={statusLights}
          domainHint={domainHint}
          rosReady={rosReady}
          compact
          versionCheck={bridgeVersionCheck}
          onVersionClick={openVersionPrompt}
          faultCode={typeof faultCode === "number" ? faultCode : null}
          faultMode={faultMode}
          onFaultClick={openFaultOnStatus}
       />
        <span className="toolbar-spacer" />
        <span className="connected-dot" />
        <span className="connected-host-name">{profile.name || profile.host}</span>
        <span className="tunnel-port" title="SSH 本地转发端口">localhost:{effectiveLocalPort ?? profile.localPort}</span>
        <span
          className={`agent-badge ${isAgentOnline(agentStatus) ? "running" : agentError ? "unknown" : "stopped"}`}
          title={agentError || (agentStatus ? `${agentStatus.description}\n${agentStatus.activeState}/${agentStatus.subState}\nPID ${agentStatus.mainPid}\n开机状态：${agentStatus.unitFileState}` : "正在检查 systemd 状态")}
        >
          <span /> micro-ROS Agent：{isAgentOnline(agentStatus) ? "运行中" : agentError ? "检查失败" : agentStatus ? "未运行" : "检查中"}
        </span>
        <ActionButton className="ghost disconnect-btn" onClick={() => void disconnect()} title="断开 SSH 隧道与 Bridge">断开</ActionButton>
</div>;
  const workspaceTools = <>        <div className="toolbar-actions" role="group" aria-label="全局操作">
        <IconButton icon="refresh" label="刷新全部状态" busy={topicRefreshing || rosControlRefreshing}
          type="button"
          className="toolbar-action"
          title="刷新 Topics 与 Controller 列表"
          disabled={topicRefreshing || rosControlRefreshing}
          onClick={() => {
            void refreshTopics();
            void refreshRosControllers();
          }}
        />
          <IconButton icon={liveUpdates ? "pause" : "play"} label={liveUpdates ? "暂停显示" : "继续显示"}
            type="button"
            className={`toolbar-action ${liveUpdates ? "" : "active"}`}
            aria-pressed={!liveUpdates}
            onClick={() => {
              setLiveUpdates((current) => !current);
              setToolbarNotice(liveUpdates ? "实时数据显示已暂停；连接和 rosbag 录制不受影响" : "实时数据显示已恢复");
            }}
            title="暂停或恢复 Topic、JointState 与状态消息的界面更新"
          />
          <ActionButton
            type="button"
            className={`toolbar-action record ${rosbagStatus?.recording ? "active" : ""}`}
            aria-pressed={Boolean(rosbagStatus?.recording)}
            disabled={Boolean(toolbarBusy) || (nativeDesktop() && !rosbagStatus)}
            onClick={() => void toggleRosbagRecording()}
            title={(nativeDesktop() && bagObservations.record.error) || rosbagStatus?.outputPath || "在 Jetson 上录制全部 ROS Topics"}
          ><span>{rosbagStatus?.recording ? "■" : "●"}</span>{toolbarBusy === "record" ? "处理中…" : nativeDesktop() && !rosbagStatus ? "录制状态待确认" : rosbagStatus?.recording ? "停止录制" : "开始录制"}</ActionButton>
          {nativeDesktop() && !rosbagStatus && <ActionButton type="button" className="toolbar-action" disabled={Boolean(toolbarBusy)} onClick={() => void toggleRosbagRecording(true)}>尝试停止录制</ActionButton>}
          <IconButton icon="download" label="诊断快照" busy={toolbarBusy === "diagnostics"} type="button" className="toolbar-action" disabled={Boolean(toolbarBusy)} onClick={() => void saveDiagnostics()} title="导出连接、Topics、Controller、Fault 和消息统计" />
          <IconButton icon="layout" label="重置布局" type="button" className="toolbar-action" onClick={resetWorkspaceLayout} title={appPage === "motion" ? "恢复 Motion 默认布局，保留当前 Tab 与编辑内容" : "恢复面板尺寸并展开全部面板"} />
        </div>
</>;
  const aiView = motionTab === "robot" && robotMode === "ai";
  const aiJog = aiView && positionMotion.state.jog && positionMotionBusy(positionMotion.state.phase);
  const aiSettling = aiView && positionMotion.armSettling;
  const motionProgress = aiJog ? "点动进行中" : aiSettling ? "等待停稳" : "";
  const cancelOwnedMotion = positionMotionBusy(positionMotion.state.phase) && positionMotion.state.commandId
    ? <ActionButton type="button" className="toolbar-action danger motion-cancel-action"
        title={`${positionMotion.state.label || "运动任务"} · ${positionMotion.state.phase} · ${positionMotion.state.message}`}
        onClick={() => void positionMotion.cancel("user")}>取消运动</ActionButton>
    : null;
  const motionWarning = typeof faultCode === "number" && faultCode !== 0 ? `硬件故障 ${faultCode}` : agentError || (!rosReady ? "ROS 反馈未就绪" : "") ||
    (!controllerStatusFresh(rosControl) ? "Controller 状态待确认" : "") ||
    (aiJog && positionMotion.state.phase === "stop_failed" ? "停止未确认" : "") ||
    (!aiSettling && positionMotion.reason) || captureError ||
    (clockSync.state !== "synchronized" ? `时钟：${clockSync.message || clockSync.state}` : "");


  return (
    <NativePageActionsContext.Provider value={hostedPage ? { page: hostedPage, profileName: profile.host, state: workspace.snapshot.pages[hostedPage], connected: stage === "connected", busyReason: migrationBusyReason, onAction: workspace.action } : null}>
    <div className={`app-shell ${hostedPage ? "native-hosted-page" : ""} ${appPage === "motion" ? `motion-shell${motionFocus ? " motion-focus" : motionNav ? "" : " nav-icons"}` : navExpanded ? "" : "nav-collapsed"}`}>
      {!hostedPage && <AppNav
        page={appPage}
        expanded={appPage === "motion" ? motionNav && !motionFocus : navExpanded}
        iconRail={appPage === "motion" && !motionFocus}
        rosReady={rosReady}
        onSelect={(next) => {
          setAppPage(next);
          if (next !== "status") setStatusHighlightCardId(null);
        }}
        onToggle={() => appPage === "motion" ? setMotionNav(v => !v) : setNavExpanded((current) => !current)}
        detachedPages={nativeMain ? workspace.snapshot.pages : undefined}
      />}
      {!hostedPage && appPage !== "motion" && !navExpanded && <button className="nav-reopen" aria-label="展开主工具栏" onClick={() => setNavExpanded(true)}>›</button>}
      <div className="app-main-column">
      {!hostedPage && (nativeMain || appPage !== "motion") && <header className="connected-topbar" role="banner" aria-label="已连接工具条">{connectionPanel}{cancelOwnedMotion}</header>}
      {workspace.error && <div className="native-workspace-error" role="alert">{workspace.error}<IconButton icon="close" label="关闭提示" onClick={workspace.dismissError} /></div>}
      {monitorEditor.error && <div className="native-workspace-error" role="alert">{monitorEditor.error}</div>}
      {hostedPage && stage !== "connected" && error && <div className="native-workspace-error" role="status">{error}</div>}
      <div className="app-page-content">
      {nativeMain ? <NativeWorkspaceHost page={appPage} snapshot={workspace.snapshot}
        covered={connectionDialogOpen || settingsDialogOpen || versionDialogOpen || Boolean(poseToSave)} onError={setError} /> : <>
      {(!hostedPage || hostedPage === "handeye") && <div className="handeye-viewport" role="region" aria-label="手眼标定内容" tabIndex={0} hidden={appPage !== "handeye"}><HandeyeCalibrationPage session={handeyeSession} profile={profile} bridge={bridge} connected={stage === "connected"} active={appPage === "handeye" && windowVisible} onBusyChange={setHandeyeBusy} onMotion={() => void openRobotMotion()} /></div>}
      {appPage === "handeye" ? null : (appPage === "status" || appPage === "control") ? (
        <StatusPage
          controlView={appPage === "control"}
          controlActive={windowVisible}
          onManageControllers={() => setAppPage("control")}
          onCheckControllers={() => fetchRosControllers(true, true)}
          onCheckProcesses={async () => {
            if (nativeDesktop()) return observationValue<ArmModeStatus>(await sharedObservations.refresh("arm", true));
            const value = await invoke<ArmModeStatus>("probe_arm_mode", {profile}); setArmMode(value); return value;
          }}
          renderControl={(presets, manager, stateReason) => <main className="status-page"><header className="status-page-header native-window-header"><div><h1>控制模式</h1><span>{bridgeHello?.runtimeGateway ? "Jetson · Robot Runtime" : "Controller Manager · 模式预设与按需启停"}</span></div><NativePageActions /></header>{stage === "connected" && bridgeHello?.runtimeGateway ? <RobotRuntimePanel bridge={bridge} active={appPage === "control" && windowVisible} /> : <ControllerManagerPanel manager={manager} profile={profile} connected={stage === "connected"} active={appPage === "control" && windowVisible} disabledReason={stateReason || controllerDisabledReason || (armMode?.teachingRunning ? "拖动示教运行中，请在模式预设中支撑并退出示教后再管理 Controller" : nativeDesktop() && !armMode ? "等待新鲜控制进程状态后再管理 Controller" : "")} presets={presets}/>}</main>}
          clockSync={clockSync}
          workflow={armWorkflow.workflow}
          trajectoryDrive={positionMotion.trajectoryDrive}
          stage={stage}
          sshOk={sshOk}
          bridgeUp={bridgeUp || stage === "connected"}
          localPort={effectiveLocalPort}
          profile={profile}
          hello={bridgeHello}
          agentStatus={agentStatus}
          agentError={agentError}
          agentChecked={agentChecked}
          hardwareStatus={hardwareStatus}
          jointState={jointState}
          jointStateSample={messages[profile.jointStateTopic]}
          rosControl={rosControl}
          lastKnownDomainId={lastKnownDomainId}
          highlightCardId={statusHighlightCardId}
          onClearHighlight={() => setStatusHighlightCardId(null)}
          usbProbe={usbProbe}
          usbChecked={usbChecked}
          armMode={armMode}
          realsenseTopicSample={messages[D435I_RGB_TOPIC]}
          vlaChunkSample={messages[VLA_CHUNK_TOPIC]}
          onSaveTeachingPose={openSavePose}
          actionBusy={appPage === "status" && d435iBusy ? "realsense-restart" : statusActionBusy}
          onCameraReport={(message, error) => terminalPublish({ source: "Camera", message, level: error ? "error" : "info" })}
          actionNotice={statusActionNotice}
          onCardAction={handleStatusCardAction}
          onQuickAction={handleStatusQuickAction}
          onIdentify={() => setAppPage("gravity")}
       />
      ) : appPage === "collection" ? (
        <DataCollectionPage observations={nativeDesktop() ? sharedObservations : undefined} connected={stage === "connected"} onBusyChange={setPageBusy} profile={profile} topics={topics} rosReady={rosReady} hardwareStatus={hardwareStatus} topicSamples={messages} />
      ) : appPage === "gravity" ? (
        <GravityIdentificationPage
          bridge={bridge}
          connected={stage === "connected"}
          urdf={urdf}
          topic={profile.jointStateTopic}
          connectionKey={JSON.stringify([positionProfileKey, profile.identityFile, profile.remotePort, profile.rosDomainId,
            profile.rosSetupScript, profile.commandTopic, profile.statusTopic, profile.jointStateTopic])}
          liveBlocked={!rosReady ? "等待 JointState" : !liveUpdates ? "实时显示已暂停" :
            rosbagPlayStatus?.playing ? "回放时禁止采样和运动" :
            nativeDesktop() && !rosbagPlayStatus ? "等待回放状态核验" :
            clockSync.state !== "synchronized" ? "等待反馈时钟同步" :
            clockSync.source_topic !== profile.jointStateTopic ? "关节反馈与时钟诊断来源不一致" :
            !hardwareStatus || hardwareStatus.fault_code !== 0 ? "硬件反馈缺失或有故障" :
            !(performance.now() - messages[profile.statusTopic]?.lastAt < 500) ? "硬件反馈已过期" : ""}
          sweepSupported={bridgeHello?.frictionSweepSupported === true}
          sweepModelReady={positionMotion.homePositions.length === 6}
          directionSupported={bridgeHello?.frictionDirectionSupported === true}
          tripleSupported={bridgeHello?.frictionTripleSupported === true}
          wideSupported={bridgeHello?.wideIdentificationSupported === true}
          managedSupported={bridgeHello?.managedGravitySupported === true}
          profilesSupported={bridgeHello?.gravityProfilesSupported === true}
          tableSupported={bridgeHello?.gravityTableSupported === true}
          trajectoryDrive={positionMotion.trajectoryDrive}
          controllers={rosControl}
          hardwareMode={hardwareStatus?.mode}
          onControl={() => setAppPage("control")}
          onSessionActiveChange={setGravitySessionActive}
          onBusyChange={setPageBusy}
       />
      ) : appPage === "monitor" ? (
        <MonitorPage externalMessagesLogged
          workspace={monitorWorkspace}
          historyNotice={nativeMonitor ? [monitorCapture.notice,monitorHistoryError,monitorHistoryNotice].filter(Boolean).join("；") : ""}
          active={windowVisible}
          motionErrorStatus={motionErrorStatus}
          motionErrorSubscriptionError={motionErrorSubscriptionError}
          jointStateTopic={profile.jointStateTopic}
          liveUpdates={liveUpdates}
          bagStatus={rosbagPlayStatus}
          bagBusy={bagBusy}
          bagNotice={(nativeDesktop() && bagObservations.play.error) || bagNotice}
          bagStateUnknown={nativeDesktop() && !rosbagPlayStatus}
          bagClockMs={bagClockMs}
          bagOriginMs={bagOriginMs}
          bagWallStartedAtMs={bagWallStartedAtMs}
          onSelectDashboard={(dashboardId) => setMonitorWorkspace((current) => selectMonitorDashboard(current, dashboardId))}
          onAddDashboard={(dashboard) => setMonitorWorkspace((current) => addMonitorDashboard(current, dashboard))}
          onRenameDashboard={(dashboardId, name) => setMonitorWorkspace((current) => renameMonitorDashboard(current, dashboardId, name))}
          onDeleteDashboard={(dashboardId) => setMonitorWorkspace((current) => deleteMonitorDashboard(current, dashboardId, profile.jointStateTopic))}
          onLayoutChange={(dashboardId, layout) => setMonitorWorkspace((current) => updateDashboardLayout(current, dashboardId, layout))}
          onRemovePanel={(dashboardId, panelId) => setMonitorWorkspace((current) => removePanelFromDashboard(current, dashboardId, panelId))}
          onUpdatePanelChart={(dashboardId, panelId, chart) => setMonitorWorkspace((current) => updatePanelChart(current, dashboardId, panelId, chart))}
          onClearPanels={(dashboardId) => setMonitorWorkspace((current) => clearDashboardPanels(current, dashboardId))}
          onResetLayout={(dashboardId) => setMonitorWorkspace((current) => resetDashboardPanelLayouts(current, dashboardId))}
          onApplyWorkspace={(next) => setMonitorWorkspace(next)}
          onToggleLiveUpdates={() => {
            setLiveUpdates((current) => !current);
            setToolbarNotice(liveUpdates ? "Monitor / 实时显示已暂停：采样与时间窗冻结" : "已恢复跟随实时尾部");
          }}
          onSetLayoutLocked={(locked) => setMonitorWorkspace((current) => setMonitorLayoutLocked(current, locked))}
          onSetCompactType={(compactType) => setMonitorWorkspace((current) => setMonitorCompactType(current, compactType))}
          onRefreshBagStatus={() => void refreshBagPlayStatus()}
          onStartBagPlay={(bagPath) => void startBagPlay(bagPath)}
          onStopBagPlay={() => void stopBagPlay()}
       />
      ) : appPage === "motor" ? (
        <MotorPage
          bridge={bridge}
          active={stage === "connected" && windowVisible}
          jointState={jointState}
          urdfXml={urdf}
          status={hardwareStatus}
          commandTopic={profile.commandTopic}
          statusTopic={profile.statusTopic}
          onStreamingChange={setControlStreaming}
          controlLocked={Boolean(armMode?.teachingRunning) || gravitySessionActive || Boolean(controllerAction)}
          controlLockedReason={armMode?.teachingRunning ? "拖动示教运行中：禁止直接电机命令，请使用示教夹爪入口" : controllerAction ? "Controller 切换进行中，请等待完成" : gravitySessionActive ? "重力辨识运行中：禁用 Motor 滑块下发（Abort 重力辨识后恢复）" : ""}
       />
      ) : null}
      {appPage === "dashboard" && <header className="app-toolbar native-window-header" role="toolbar" aria-label="应用工具栏">{workspaceTools}<NativePageActions /></header>}
      {(appPage === "dashboard" || topicsVisited) && (
      <TopicsPage active={appPage === "dashboard" && windowVisible} className={sidebars.right ? "" : "right-sidebar-collapsed"} style={layoutStyle}>
      <aside
        ref={topicSidebarRef}
        className={`topic-sidebar ${sidebars.left ? "" : "sidebar-collapsed"} ${panels.topics ? "" : "topics-pane-collapsed"} ${panels.rosControl ? "" : "control-pane-collapsed"}`}
      >
        {!sidebars.left && <button type="button" className="sidebar-rail-toggle" aria-label="展开左侧栏" title="展开左侧栏" onClick={() => setSidebars((current) => ({ ...current, left: true }))}>›</button>}
        <section className={`sidebar-section topics-section ${panels.topics ? "expanded" : "collapsed"}`}>
          <PanelTitle
            title="Topics"
            meta={topicFilter ? `${filteredTopics.length}/${topics.length}` : String(topics.length)}
            expanded={panels.topics}
            onRefresh={() => void refreshTopics()}
            refreshing={topicRefreshing}
            onCollapseSidebar={() => setSidebars((current) => ({ ...current, left: false }))}
            collapseSidebarLabel="收起左侧栏"
            onToggle={() => togglePanel("topics")}
         />
          <div className="section-content topic-filter">
            <input
              type="search"
              aria-label="过滤 Topics"
              placeholder="搜索 Topic 或消息类型"
              value={topicFilter}
              onChange={(event) => setTopicFilter(event.target.value)}
           />
            <span>{filteredTopics.length}/{topics.length}</span>
          </div>
          <div className="section-content topic-list">
            {topicRefreshError && <div className="topic-list-error">刷新失败：{topicRefreshError}</div>}
            {filteredTopics.map((topic) => <button key={topic.name} className={!selectedNode && selected === topic.name ? "active" : ""} title={`${topic.name}\n${topic.types.join(", ")}`} onClick={() => void selectTopic(topic)}><strong>{topic.name}</strong><small>{topic.types.join(", ")}</small></button>)}
            {topics.length > 0 && filteredTopics.length === 0 && <div className="topic-filter-empty">没有匹配的 Topic</div>}
          </div>
        </section>
        {panels.topics && panels.rosControl && (
          <ResizeHandle
            orientation="horizontal"
            label="调整 Topics 和 ROS Control 高度"
            value={layout.leftTopRatio * 100}
            className="row-resizer"
            onPointerDown={beginSplitResize}
            onKeyDown={(event) => {
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                nudgeSplit(event.key === "ArrowUp" ? -0.03 : 0.03);
              }
            }}
         />
        )}
        <section className={`sidebar-section ros-control-panel ${panels.rosControl ? "expanded" : "collapsed"}`} aria-label="ROS Control Controllers">
          <PanelTitle
            title="ROS Control"
            meta={controllerStatusLabel(rosControl)}
            expanded={panels.rosControl}
            onRefresh={() => void refreshRosControllers()}
            refreshing={rosControlRefreshing}
            onToggle={() => togglePanel("rosControl")}
         />
          <div className="section-content ros-control-content">
            <ControllerList status={rosControl} onInspect={inspectController} onManage={manageController} focusController={focusController} />
          </div>
        </section>
      </aside>
      <section className="urdf-panel">
        <div className="panel-title"><strong>Topic Graph</strong><span>ROS Node / Topic topology</span></div>
        {appPage === "dashboard" && <Suspense fallback={<div className="graph-loading">正在加载 Topic Graph…</div>}><TopicGraph bridge={bridge} onSelectTopic={selectTopic} onSelectNode={setSelectedNode} selectedTopic={selected} selectedNode={selectedNode} focusController={focusController} onClearControllerFocus={() => setFocusController("")} /></Suspense>}
      </section>
      <section className={`data-panel ${sidebars.right ? "" : "sidebar-collapsed"}`}>
        {!sidebars.right && <button type="button" className="sidebar-rail-toggle" aria-label="展开右侧栏" title="展开右侧栏" onClick={() => setSidebars((current) => ({ ...current, right: true }))}>‹</button>}
        <section className={`data-section inspector-section ${panels.inspector ? "expanded" : "collapsed"}`}>
          <PanelTitle
            title="Inspector"
            meta={selectedNode ? "已选择 Node" : selected ? (messages[selected] ? `${messages[selected].hz.toFixed(1)} Hz · ${messages[selected].count} 条` : "已选择 Topic") : "请选择 Topic / Node"}
            expanded={panels.inspector}
            onCollapseSidebar={() => setSidebars((current) => ({ ...current, right: false }))}
            collapseSidebarLabel="收起右侧栏"
            onToggle={() => togglePanel("inspector")}
         />
          {appPage === "dashboard" && panels.inspector && sidebars.right && <TopicInspector onDataVisibilityChange={setInspectorDataVisible} bridge={bridge} selected={selected} selectedNode={selectedNode} topicType={selectedTopicType} sample={messages[selected]} subscribeError={topicSubscribeError} monitorPanels={monitorWorkspace.dashboards} selectedMonitorPanelId={monitorWorkspace.selectedDashboardId} onAddToDataGraph={addToMonitor} />}
        </section>
      </section>
      {sidebars.left && <ResizeHandle
        orientation="vertical"
        label="调整 Topics 侧栏宽度"
        value={layout.leftWidth}
        minimum={180}
        maximum={480}
        className="column-resizer left-column-resizer"
        onPointerDown={(event) => beginColumnResize("left", event)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            nudgeColumn("left", event.key === "ArrowLeft" ? -12 : 12);
          }
        }}
      />}
      {sidebars.right && <ResizeHandle
        orientation="vertical"
        label="调整数据侧栏宽度"
        value={layout.rightWidth}
        minimum={260}
        maximum={560}
        className="column-resizer right-column-resizer"
        onPointerDown={(event) => beginColumnResize("right", event)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            nudgeColumn("right", event.key === "ArrowLeft" ? 12 : -12);
          }
        }}
      />}
      </TopicsPage>
      )}
      {(!hostedPage || hostedPage === "motion") && <MotionPage compact focusMode={motionFocus}
        robotMode={robotMode} onRobotModeChange={setRobotMode}
        onToggleFocus={() => motionTab === "robot" ? setRobotMode("normal") : setOtherMotionFocus(v => !v)} connection={connectionPanel}
        connectionLabel={<span className={motionWarning ? "motion-health-warning" : motionProgress ? undefined : "motion-health-ready"}>● {profile.name || profile.host} · {motionWarning || motionProgress || "就绪"}</span>}
        tools={workspaceTools} indicators={<>
          {appPage === "motion" && cancelOwnedMotion}
          {!liveUpdates && <span className="motion-active-indicator">显示已暂停</span>}
          {rosbagStatus?.recording && <ActionButton className="motion-recording-indicator" disabled={!!toolbarBusy} onClick={() => void toggleRosbagRecording()}>● 录制中 · 停止</ActionButton>}
          {toolbarNotice && <TerminalLink source="System">查看操作结果</TerminalLink>}
        </>}
        resetVersion={motionLayoutReset} visible={appPage === "motion"} active={appPage === "motion" && windowVisible} tab={motionTab} onTabChange={setMotionTab}
        controllersOpen={motionControllersOpen} onToggleControllers={() => setMotionControllersOpen((current) => !current)}
        controllers={<MotionControllersPanel active={appPage === "motion" && motionControllersOpen} status={rosControl} refreshing={rosControlRefreshing} onRefresh={() => void refreshRosControllers()}
          onSwitch={() => {}} action={controllerAction} message="" error="" disabledReason={controllerDisabledReason}
          focusController={focusController} onInspect={inspectController} onManage={()=>setAppPage("control")} />}
        readiness={<>
          <span>机械臂：{(controllerStatusFresh(rosControl) ? rosControl!.controllers.find((controller) => controller.name === "arm_trajectory_controller")?.state : undefined) ?? "未知"}</span>
          <span>夹爪：{(controllerStatusFresh(rosControl) ? rosControl!.controllers.find((controller) => controller.name === "gripper_trajectory_controller")?.state : undefined) ?? "未知"}</span>
          <span>MoveIt：{positionMotion.reason || "已就绪"}</span>
          <span>关节反馈：{captureError || "新鲜"}</span>
          <span>时钟：{{ waiting: "等待同步", synchronized: "已对齐", unsynchronized: "失步", stale: "已过期", unsupported: "诊断不支持", disconnected: "未连接" }[clockSync.state]}</span>
        </>}
        robot={<>          {(robotVisited || (appPage === "motion" && motionTab === "robot")) && (
            <UrdfViewer
              mode={robotMode}
              auxState={nativeMain || stage !== "connected" ? "disconnected" : !liveUpdates ? "paused"
                : bridgeHello?.runtimeGateway ? "unsupported" : "live"}
              clockSync={clockSync}
              active={appPage === "motion" && motionTab === "robot" && windowVisible}
              xml={urdf}
              jointState={jointState}
              jointAt={messages[profile.jointStateTopic]?.lastAt}
              controllerAt={controllerStateSample?.lastAt}
              bridge={bridge}
              tcpLink={profile.tcpLink}
              trajectoryController={positionMotion.busy && trajectoryController ? { ...trajectoryController, readinessError: "点位运动尚未结束，请先取消或等待完成" } : trajectoryController}
              motionInfo={positionMotion.state.phase !== "idle" ? {
                state: "position", ...positionMotion.state,
              } : positionMotion.busy ? { state: "position", label: "点位运动", phase: "validating", message: "已有会话的点位任务尚未结束" } : { state: "idle" }}
              onSendTrajectory={sendTrajectory}
              jointMotion={positionMotion}
              onSavePose={openSavePose}
              savePoseDisabledReason={captureError}
              savePoseError={poseSaveError}
              visualPickSupported={bridgeHello?.visualPickSupported === true}
              objectsEnabled={objectsEnabled && objectsSupported}
              objectsSupported={objectsSupported}
              onObjectsEnabledChange={setObjectsEnabled}
              rgbdSubscriptionId={rgbdSession.subscriptionId}
              rgbdCloud={rgbdSession.cloud}
              rgbdVisible={rgbdSession.visible}
              rgbdPointSize={rgbdSession.pointSize}
              rgbdColorMode={rgbdColorMode}
              rgbdNearM={rgbdSession.nearM}
              rgbdFarM={rgbdSession.farM}
              rgbdStatus={{
                rgbOnly: rgbdSession.rgbOnly,
                expiresAt: rgbdSession.expiresAt,
                enabled: profile.rgbdEnabled,
                stale: rgbdSession.stale,
                tfOk: rgbdSession.tfOk,
                tfError: rgbdSession.tfError,
                waitingReason: rgbdSession.waitingReason,
                fps: rgbdSession.fps,
                stampDiffNs: rgbdSession.cloud?.stampDiffNs,
                pointCount: rgbdSession.cloud?.count ?? 0,
              }}
              onRgbdVisibleChange={(visible) => setRgbdSession((c) => ({ ...c, visible }))}
              onRgbdPointSizeChange={(pointSize) => setRgbdSession((c) => ({ ...c, pointSize }))}
              onRgbdColorModeChange={setRgbdColorMode}
              onRgbdNearFarChange={(nearM, farM) => setRgbdSession((c) => ({ ...c, nearM, farM }))}
           />
          )}
</>}
        urdf={<UrdfInspectorPage active={appPage === "motion" && motionTab === "urdf" && windowVisible} xml={urdf} bridge={bridge} jointState={jointState} receivedAt={messages[profile.jointStateTopic]?.lastAt} topic={profile.urdfTopic} liveUpdates={liveUpdates} />}
        positions={<>          <PositionPage
            profileKey={positionProfileKey}
            editRequest={positionEditRequest}
            store={positionStore} ready={positionsEditor.ready} saving={positionsEditor.saving} error={positionsEditor.error}
            urdfXml={urdf || previewUrdf}
            liveUrdf={stage === "connected" ? urdf : ""}
            onUpdate={editPosition}
            onDelete={removePosition}
            motion={positionMotion}
         />
</>}
        groups={renderGroupEditor()}
      />}
      </>}
      </div>
      {terminal}
      </div>
      {poseToSave && <SavePoseDialog key={positionProfileKey} initial={poseToSave} urdfXml={urdf || previewUrdf}
        onClose={() => setPoseToSave(null)} onSave={createPosition} />}
      {versionDialogOpen && bridgeVersionCheck?.status === "mismatch" && (
        <ModalShell
          title="Bridge 版本不匹配"
          onClose={skipBridgeUpgrade}
          actions={(
            <>
              <ActionButton type="button" onClick={skipBridgeUpgrade}>跳过</ActionButton>
              <ActionButton type="button" className="primary" onClick={() => void upgradeBridge()}>升级</ActionButton>
            </>
          )}
        >
          <p className="modal-hint">远端 Bridge 与本机期望版本不一致。升级将执行 deploy:bridge（rsync + colcon + 重启），不会烧录 STM32，也不会同步 ros2-stack。</p>
          <div className="version-compare">
            <p><strong>本地期望：</strong>{formatBridgeVersionLabel(bridgeVersionCheck.local)}</p>
            <p><strong>远端当前：</strong>{formatBridgeVersionLabel(bridgeVersionCheck.remote)}</p>
          </div>
        </ModalShell>
      )}
      {connectionDialogOpen && (
        <ModalShell
          title="连接配置"
          onClose={() => setConnectionDialogOpen(false)}
          actions={<><ActionButton type="button" className="ghost" onClick={() => setConnectionDialogOpen(false)}>取消</ActionButton><ActionButton type="button" className="primary" onClick={saveConnectionSettings}>保存配置</ActionButton></>}
        >
          <p className="modal-hint">当前连接不会被中断；保存的配置将在下次重连时生效。</p>
          <ProfileForm profile={profileDraft} onChange={setProfileDraft} />
        </ModalShell>
      )}
      {settingsDialogOpen && (
        <ModalShell
          title="应用设置"
          onClose={() => setSettingsDialogOpen(false)}
          actions={<><ActionButton type="button" className="ghost" onClick={() => setSettingsDialogOpen(false)}>取消</ActionButton><ActionButton type="button" className="primary" onClick={saveToolbarSettings}>保存设置</ActionButton></>}
        >
          <div className="settings-form">
            <p>Controller 固定每 1 秒读取 Bridge 缓存；手动刷新会查询最新状态。</p>
            <label>Topics 自动刷新间隔（秒）<input type="number" min="5" max="300" value={settingsDraft.refreshIntervalSeconds} onChange={(event) => setSettingsDraft((current) => ({ ...current, refreshIntervalSeconds: Number(event.target.value) }))} /></label>
            <label className="settings-check"><input type="checkbox" checked={settingsDraft.includeMessagePreviews} onChange={(event) => setSettingsDraft((current) => ({ ...current, includeMessagePreviews: event.target.checked }))} />诊断快照包含最新消息摘要（单条最多 4 KiB）</label>
            <label className="settings-check"><input type="checkbox" checked={navigateStatusOnConnect} onChange={(event) => setNavigateStatusOnConnect(event.target.checked)} />连接成功后打开 Status（默认开启）</label>
          </div>
        </ModalShell>
      )}
    </div>
    </NativePageActionsContext.Provider>
  );
}

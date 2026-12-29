import { GeminiCameraCard } from "./GeminiCameraCard";
import { useControlDiagnostics } from "./controlDiagnosticsLogic";
import { trajectoryPresetStatus, useStableTrajectoryFeedback } from "./trajectoryDriveDisplayLogic";
import { identificationNames, isIdentification, identificationIssue, type IdentificationMode } from "./identificationModeLogic";
import { TrajectoryDriveControl, type TrajectoryDriveRequest } from "./TrajectoryDriveControl";
import { useTerminalMessage } from "./terminalLogLogic";
import { useControllerManager } from "./controllerManagerLogic";
import { reconcileControlState, controlTaskReason } from "./controlStateLogic";
import { useNativeTaskSnapshot } from "./nativeTaskSnapshotLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import { ActionButton, IconButton } from "./ActionButton";
import { NativePageActions } from "./NativePageActions";
import { controllerStatusFresh } from "./controllersInfoLogic";
import type { ClockSyncStatus as ClockStatus } from "./clockSyncLogic";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentServiceStatus,
  ArmModeStatus,
  ConnectionProfile,
  HardwareStatus,
  TrajectoryDriveStatus,
  RosControlStatus,
  UsbProbeStatus,
} from "./types";
import type { TopicSample } from "./appLogic";
import { isRosReady } from "./appLogic";
import {
  buildHardwareStickyAlert,
  buildStatusCards,
  buildStatusQuickActions,
  groupStatusZones,
  resolveActiveControlMode,
  toneLabel,
  statusZoneForCard,
  summarizeStatusZone,
  type StatusZoneId,
  type BridgeHelloInfo,
  type StatusCardAction,
  type StatusCardModel,
  type StatusTone,
} from "./statusLogic";
import { ControlPageGuidance } from "./ControlPageGuidance";
import { ArmModeWorkflow } from "./ArmModeWorkflow";
import { isExplicitDisable, type ArmWorkflow } from "./armModeWorkflowLogic";
import { isArmTeleopControllerActive, isArmTrajectoryControllerActive, isVlaControllerActive } from "./vlaLogic";

function ToneBadge({ tone }: { tone: StatusTone }) {
  return <span className={`status-card-tone ${tone}`}>{toneLabel(tone)}</span>;
}

function StatusCard({
  card,
  highlighted,
  onAction,
  compact,
  diagnosticsInTerminal,
}: {
  card: StatusCardModel;
  highlighted: boolean;
  onAction?: (action: StatusCardAction, card: StatusCardModel) => void;
  compact?: boolean;
  diagnosticsInTerminal?: boolean;
}) {
  useTerminalMessage("Controller",diagnosticsInTerminal ? card.failureReason : "","error");
  useTerminalMessage("Controller",diagnosticsInTerminal ? card.detail : "");
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!highlighted || !ref.current) return;
    ref.current.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [highlighted]);

  return (
    <article
      ref={ref}
      id={`status-card-${card.id}`}
      className={`status-card tone-${card.tone}${highlighted ? " highlighted" : ""}${compact ? " compact" : ""}`}
      aria-label={card.title}
      data-highlighted={highlighted ? "true" : undefined}
    >
      <header className="status-card-header">
        <div>
          <h2>{card.title}</h2>
          <p>{card.summary}</p>
        </div>
        <ToneBadge tone={card.tone} />
      </header>
      {card.detail && !diagnosticsInTerminal && <p className="status-card-detail" data-testid={`status-detail-${card.id}`}>{card.detail}</p>}
      {card.failureReason && !diagnosticsInTerminal && (
        <p className="status-card-failure" role="alert" data-testid={`status-failure-${card.id}`}>
          {card.failureReason}
        </p>
      )}
      <dl className="status-card-rows">
        {card.rows.map((row) => (
          <div key={row.label} className="status-card-row">
            <dt>{row.label}</dt>
            <dd className={row.tone ? `tone-${row.tone}` : undefined}>{row.value}</dd>
          </div>
        ))}
      </dl>
      {card.warning && !diagnosticsInTerminal && (
        <p className="status-card-warning" role="note" data-testid={`status-warning-${card.id}`}>
          {card.warning}
        </p>
      )}
      {card.note && <p className="status-card-note">{card.note}</p>}
      {card.actions && card.actions.length > 0 && (
        <div className="status-card-actions" aria-label={`${card.title} 操作`}>
          {card.actions.map((action) => (
            <div key={action.id} className="status-card-action-wrap">
              {action.kind === "refresh" ? <IconButton icon="refresh" label={action.label}
                disabled={action.disabled} title={action.disabledReason || action.label}
                onClick={() => onAction?.(action, card)} /> : <ActionButton
                type="button"
                className={`status-card-action ${action.kind}`}
                disabled={action.disabled}
                title={action.disabledReason || action.label}
                onClick={() => onAction?.(action, card)}
              >
                {action.label}
              </ActionButton>}
              {action.disabled && action.disabledReason && (
                <p className="status-disabled-hint" data-testid={`status-disabled-${card.id}-${action.id}`}>
                  {action.disabledReason}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function StatusPage({
  controlView = false, controlActive = true, renderControl, onManageControllers,
  clockSync,
  stage,
  sshOk,
  bridgeUp,
  localPort,
  profile,
  hello,
  agentStatus,
  agentError,
  agentChecked,
  hardwareStatus,
  jointState,
  jointStateSample,
  rosControl,
  lastKnownDomainId,
  highlightCardId = null,
  usbProbe = null,
  usbChecked = false,
  armMode = null,
  realsenseTopicSample,
  vlaChunkSample,
  actionBusy = null,
  workflow = null,
  trajectoryDrive,
  onCameraReport,
  onCheckProcesses,
  onCheckControllers,
  onCardAction,
  onQuickAction,
  onIdentify,
  onSaveTeachingPose,
  onClearHighlight,
}: {
  controlView?: boolean;
  controlActive?: boolean;
  renderControl?: (presets: import("react").ReactNode, manager: ReturnType<typeof useControllerManager>, stateReason: string) => import("react").ReactNode;
  onManageControllers?: () => void;
  clockSync?: ClockStatus;
  stage: string;
  sshOk: boolean;
  bridgeUp: boolean;
  localPort: number | null;
  profile: ConnectionProfile;
  hello: BridgeHelloInfo | null;
  agentStatus: AgentServiceStatus | null;
  agentError: string;
  agentChecked: boolean;
  hardwareStatus: HardwareStatus | null;
  jointState: unknown;
  jointStateSample: TopicSample | undefined;
  rosControl: RosControlStatus | null;
  lastKnownDomainId: number | null;
  highlightCardId?: string | null;
  usbProbe?: UsbProbeStatus | null;
  usbChecked?: boolean;
  armMode?: ArmModeStatus | null;
  realsenseTopicSample?: TopicSample | undefined;
  vlaChunkSample?: TopicSample | undefined;
  actionBusy?: string | null;
  actionNotice?: string;
  workflow?: ArmWorkflow | null;
  trajectoryDrive?: TrajectoryDriveStatus;
  onCameraReport?: (message: string, error: boolean) => void;
  onCheckProcesses?: () => Promise<ArmModeStatus>;
  onCheckControllers?: () => Promise<RosControlStatus>;
  onClearHighlight?: () => void;
  onCardAction?: (action: StatusCardAction, card: StatusCardModel) => void;
  onSaveTeachingPose?: () => void;
  onIdentify?(): void;
  onQuickAction?: (id: IdentificationMode | "teleop" | "trajectory" | "vla" | "teaching" | "stop" | "disable-stop" | "force-exit", drive?: TrajectoryDriveRequest) => void;
}) {
  const managedView = controlView && Boolean(renderControl);
  const manager = useControllerManager(profile, stage === "connected" && managedView, managedView && controlActive, false);
  const sharedTask = useNativeTaskSnapshot(controlView && nativeDesktop());
  const reconciled = reconcileControlState(manager.snapshot, manager.fresh, rosControl);
  const taskReason = sharedTask.error || (!sharedTask.loaded ? "正在核验共享任务状态" : controlTaskReason(sharedTask.task));
  const modeBlock = taskReason || (rosControl?.supported === false ? "当前 Bridge 不支持 Controller 查询" : ""); // Native launch performs its own fresh command admission.
  const [selectedTab, setSelectedTab] = useState<StatusZoneId>(() => controlView ? "control" : statusZoneForCard(highlightCardId) ?? "connection");
  useEffect(() => {
    const zone = statusZoneForCard(highlightCardId);
    if (zone) setSelectedTab(zone);
  }, [highlightCardId]);
  const selectTab = (id: StatusZoneId) => { setSelectedTab(id); onClearHighlight?.(); };
  const [confirmTeaching, setConfirmTeaching] = useState(false);
  const [forceExit, setForceExit] = useState(false);
  const [confirmHome, setConfirmHome] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [supported, setSupported] = useState(false);
  useEffect(() => { setConfirmHome(false); setConfirmTeaching(false); setConfirmDisable(false); setForceExit(false); setSupported(false); }, [stage, profile.host, profile.rosDomainId, profile.rosSetupScript]);
  const controlStopped = Boolean(workflow && workflow.stage === "ready" && !workflow.failed && !workflow.running &&
    hardwareStatus?.mode === 3 && hardwareStatus.fault_code === 0 &&
    (workflow.mode === "stop" || (isExplicitDisable(workflow.mode) && (hardwareStatus.last_command_sequence ?? 0) > 0)));
  const displayFresh = useStableTrajectoryFeedback(trajectoryDrive, `${stage}:${profile.host}:${profile.rosDomainId}:${profile.rosSetupScript}`);
  const cards = buildStatusCards({
    clockSync,
    trajectoryDrive: trajectoryDrive ? { ...trajectoryDrive, fresh: displayFresh } : undefined,
    controlStopped,
    stage,
    sshOk,
    bridgeUp,
    localPort,
    remotePort: profile.remotePort,
    profile,
    hello,
    agentStatus,
    agentError,
    agentChecked,
    hardwareStatus,
    jointState,
    jointStateSample,
    jointStateTopic: profile.jointStateTopic,
    rosControl,
    lastKnownDomainId,
    usbProbe,
    usbChecked,
    armMode,
    realsenseTopicSample,
    vlaChunkSample,
    actionBusy,
  });
  const zones = useMemo(() => groupStatusZones(cards).filter(zone => !controlView || zone.id === "control"), [cards, controlView]);
  const stickyAlert = useMemo(() => buildHardwareStickyAlert(hardwareStatus), [hardwareStatus]);
  const observedMode = useMemo(
    () => resolveActiveControlMode({ armMode, rosControl, trajectoryDrive }),
    [armMode, rosControl, trajectoryDrive],
  );
  const activeMode = controlStopped || (managedView && (reconciled.state === "offline" || !reconciled.modeKnown)) ? null : observedMode;
  const presetEnvironment = activeMode === "teaching" ? Boolean(armMode?.teachingRunning) :
    activeMode === "teleop" ? Boolean(armMode?.teleopRunning && armMode.teleopOwnsRos2Control) :
    isIdentification(activeMode) || activeMode === "trajectory" || activeMode === "vla" ? Boolean(armMode?.trajectoryRunning && armMode.trajectoryOwnsRos2Control) : false;
  const gravityActive = Boolean(rosControl?.controllers.some(c => c.name === "gravity_compensation_controller" && c.state === "active"));
  const trajectoryStatus = activeMode === "trajectory" && presetEnvironment
    ? trajectoryPresetStatus(trajectoryDrive, gravityActive) : null;
  const presetProblem = isIdentification(activeMode) ? identificationIssue(activeMode, trajectoryDrive, rosControl) : "";
  const presetConfirmed = presetEnvironment && (isIdentification(activeMode) ? !presetProblem :
    activeMode === "trajectory" ? trajectoryStatus === "ready" : gravityActive);
  const awaitingProcesses = !armMode && !controlStopped && controllerStatusFresh(rosControl);
  const customCombination = (!managedView || reconciled.state === "ready") && controllerStatusFresh(rosControl)
    && !presetConfirmed && !trajectoryStatus && !isIdentification(activeMode) && rosControl.controllers.some(c => c.state === "active") && !controlStopped;
  const modeConfirmed = managedView ? reconciled.modeKnown : controllerStatusFresh(rosControl) || controlStopped;
  type TargetMode = NonNullable<typeof activeMode>;
  const [targetMode, setTargetMode] = useState<TargetMode>("teleop");
  const userSelected = useRef(false);
  const connection = JSON.stringify([stage, profile]);
  useEffect(() => {
    userSelected.current = false;
    setTargetMode("teleop");
  }, [connection]);
  useEffect(() => {
    if (!userSelected.current && modeConfirmed && activeMode) setTargetMode(activeMode);
  }, [activeMode, modeConfirmed, connection]);
  const modeNames = { ...identificationNames, teleop: "Teleop", trajectory: "Trajectory", vla: "VLA", teaching: "拖动示教" };
  const disabledSession = Boolean(activeMode && hardwareStatus?.mode === 3);
  const returningSession = Boolean(activeMode && hardwareStatus?.mode === 2);
  const outputSuffix = disabledSession ? "（DISABLE · 关闭待核验）" : returningSession ? "（回零中）" : "";
  const trajectoryDetail = isIdentification(activeMode)
    ? !presetEnvironment ? " · 等待进程核验" : presetProblem ? ` · ${presetProblem}` : ""
    : trajectoryStatus === "mismatch" ? " · 驱动与重力补偿配置不一致"
    : trajectoryStatus === "unverified" && !disabledSession && !returningSession ? " · 驱动待核验"
    : trajectoryStatus === "ready" ? ` · ${trajectoryDrive?.drive_mode}` : "";
  const modeConflict = !controlStopped && [isArmTeleopControllerActive(rosControl), isArmTrajectoryControllerActive(rosControl), isVlaControllerActive(rosControl)].filter(Boolean).length > 1;
  const quickActions = buildStatusQuickActions({
    sshOk,
    rosReady: isRosReady(jointState),
    actionBusy,
    vlaActive: isVlaControllerActive(rosControl),
    hardwareStatus,
  });

  const targetAction = quickActions.find((action) => action.id === targetMode)!;
  // Teaching ownership is a process observation, independent of the Controller
  // list used to label the current mode. An expired list cannot authorize a switch.
  const teachingRunning = armMode?.teachingRunning === true;
  const preset = isIdentification(targetMode) ? targetMode : undefined;
  const gravityPreset = preset === "gravity-id" || preset === "gravity-pos-vel-id";
  const presetUnavailable = preset && (!hello?.managedGravitySupported ||
    (preset === "gravity-pos-vel-id" && !hello.gravityProfilesSupported)) ? "需要配套的 Bridge 和 Jetson 控制栈，请更新后重连" :
    gravityPreset && !hello?.gravityTableSupported ? "需要桌面净空检查 V2，请更新 Bridge 和控制栈后重连" : "";
  const exitIdentification = !controlStopped && !preset && targetMode !== "trajectory" &&
    (isIdentification(activeMode) || trajectoryDrive?.identification === "gravity" || trajectoryDrive?.identification === "gravity_pos_vel" || trajectoryDrive?.identification === "friction");
  const startReason = modeBlock || targetAction.disabledReason || presetUnavailable ||
    (exitIdentification ? "请先支撑并退出辨识模式" : "") || (actionBusy ? "切换中" :
    teachingRunning ? "请先支撑并退出示教" : nativeDesktop() && !armMode ? "等待控制进程状态" :
    hardwareStatus?.mode === 2 ? "等待回零完成" : "");
  useEffect(() => {
    if (startReason && confirmTeaching) { setConfirmTeaching(false); setSupported(false); }
  }, [startReason, confirmTeaching]);
  const diagnostics = useControlDiagnostics(profile, stage === "connected", cards, onCheckProcesses,
    onCheckControllers);
  const content = (
    <main className="status-page">

      {!controlView && <header className="status-page-header native-window-header">
        <div>
          <h1>Status</h1>
          <span>连接、硬件与控制环境总览</span>
        </div>
        <div className="status-page-meta" title="不刷写固件；Bridge 升级仍走既有 mismatch 提示">
          <span>NO FLASH</span>
          <strong>{profile.name || profile.host}</strong>
        </div>
        <NativePageActions />
      </header>}
      {!controlView && <p className="status-page-banner" role="note">
        控制环境启停与 Controller 管理位于「控制模式」，操作日志统一显示在底部 Terminal。
        <ActionButton onClick={onManageControllers}>打开控制模式</ActionButton>
      </p>}
      {!controlView && stickyAlert && (
        <div
          className={`status-sticky-alert tone-${stickyAlert.tone}`}
          role="alert"
          data-testid="status-sticky-alert"
          data-kind={stickyAlert.kind}
        >
          <strong>{stickyAlert.title}</strong>
          <span>{stickyAlert.message}</span>
        </div>
      )}
      {!controlView && <div className="status-tabs" role="tablist" aria-label="状态分区">
        {zones.map((zone, index) => {
          const summary = summarizeStatusZone(zone.cards);
          return <button key={zone.id} type="button" role="tab" id={`status-tab-${zone.id}`}
            aria-controls={`status-panel-${zone.id}`} aria-selected={selectedTab === zone.id}
            tabIndex={selectedTab === zone.id ? 0 : -1} className={`status-tab tone-${summary.tone}`}
            title={summary.detail} onClick={() => selectTab(zone.id)} onKeyDown={(event) => {
              const next = event.key === "ArrowRight" ? (index + 1) % zones.length : event.key === "ArrowLeft" ? (index + zones.length - 1) % zones.length : event.key === "Home" ? 0 : event.key === "End" ? zones.length - 1 : -1;
              if (next < 0) return;
              event.preventDefault();
              selectTab(zones[next].id);
              document.getElementById(`status-tab-${zones[next].id}`)?.focus();
            }}>
            <span className="status-tab-name">{zone.title}</span>
            <ToneBadge tone={summary.tone} />
            <span className="status-tab-summary">{summary.detail}</span>
          </button>;
        })}
      </div>}
      {controlView && !managedView && <ControlPageGuidance />}
      {controlView && <ActionButton className="control-manual-check" disabled={stage !== "connected" || diagnostics.checking} onClick={()=>void diagnostics.check()}>{diagnostics.checking ? "检查中…" : "手动检查状态"}</ActionButton>}
      <div className="status-zones">
        {zones.map((zone) => {
          const isControl = zone.id === "control";
          const zoneCards = isControl
            ? zone.cards.filter((card) => card.id === (isIdentification(activeMode) ? "trajectory" : activeMode) || card.id === "ros2-control" || card.id === "ros-ready")
            : zone.cards;
          const body = (
            <>
              {isControl && controlView && (
                <section className="status-mode-strip" aria-label="控制模式启停">
                  <header className="status-mode-current" aria-live="polite">
                    <span>当前模式</span>
                    <strong data-testid="current-control-mode">{!modeConfirmed ? (managedView && reconciled.state === "conflict" ? "状态不一致 · 待核验" : "待确认") : modeConflict ? "控制器状态冲突" : awaitingProcesses ? "待确认" : customCombination ? `自定义组合${outputSuffix}` : activeMode ? `${modeNames[activeMode]}${outputSuffix}${trajectoryDetail}` : "未启用控制"}</strong>

                  </header>
                  <div className="status-mode-selection">
                    <span>选择目标模式 · {modeNames[targetMode]}</span>
                    <div className="status-mode-segment" role="group" aria-label="选择目标模式">
                      {quickActions.filter((action) => isIdentification(action.id) || action.id === "teleop" || action.id === "trajectory" || action.id === "vla" || action.id === "teaching").map((action) => (
                        <button key={action.id} type="button" className={`status-quick-action${targetMode === action.id ? " active" : ""}`}
                          disabled={action.disabled} aria-pressed={targetMode === action.id}
                          title={action.disabledReason || action.label}
                          onClick={() => { userSelected.current = true; setTargetMode(action.id as TargetMode); }}>{action.label}{controlView && <small aria-hidden="true">{{teleop:"主臂跟随与重力补偿",trajectory:"轨迹执行与 MoveIt 规划",teaching:"手动拖动、阻尼与重力补偿",vla:"策略推理驱动的关节目标","gravity-id":"全臂换姿 · 静置拟合","gravity-pos-vel-id":"位置环换姿 · 读取反馈力矩","friction-id":"单轴往返 · 多速拟合"}[action.id as TargetMode]}</small>}</button>
                      ))}
                    </div>
                    {targetMode === "trajectory" || preset ? <TrajectoryDriveControl key={`${targetMode}:${connection}`} actual={trajectoryDrive}
                      preset={preset} onIdentify={preset && !presetUnavailable && presetConfirmed && !disabledSession && !returningSession &&
                        activeMode === preset && !modeConflict && modeConfirmed ? onIdentify : undefined}
                      disabledReason={startReason} requiresTeleopExit={armMode?.teleopRunning === true && !teachingRunning && !controlStopped}
                      onApply={request => onQuickAction?.(preset ?? "trajectory", request)} /> : <ActionButton type="button" className="status-quick-action primary" title={startReason || undefined} disabled={Boolean(startReason) || targetAction.disabled || (modeConfirmed && !modeConflict && !disabledSession && presetConfirmed && activeMode === targetMode)}
                      onClick={() => { if (targetMode === "teaching") { setSupported(false); setConfirmTeaching(true); } else onQuickAction?.(targetMode); }}>{modeBlock ? "等待状态核验" : exitIdentification ? "请先支撑并退出辨识模式" : actionBusy ? "切换中…" : teachingRunning ? "请先支撑并退出示教" : nativeDesktop() && !armMode ? "等待控制进程状态" : hardwareStatus?.mode === 2 ? "等待回零完成" : disabledSession ? "重建控制会话" : presetConfirmed && activeMode === targetMode && modeConfirmed && !modeConflict ? "当前模式已启用" : activeMode ? "切换模式（先回零）" : "启动所选模式"}</ActionButton>}

                  </div>
                  <div className="status-mode-stops">
                    <div><ActionButton type="button" className="status-quick-action disable-stop" disabled={stage !== "connected" || Boolean(actionBusy)}
                      onClick={() => { setForceExit(true); setSupported(false); setConfirmDisable(true); }}>强制退出并恢复初始状态</ActionButton>
                      <p>用于启动失败后的恢复；关闭输出并清理旧控制环境，不自动回零或重新使能。</p></div>
                    <div><ActionButton type="button" className="status-quick-action stop" disabled={quickActions.find((a) => a.id === "stop")?.disabled}
                      onClick={() => { if (activeMode === "teaching" || armMode?.teachingRunning) { setForceExit(false); setSupported(false); setConfirmDisable(true); } else { setSupported(false); setConfirmHome(true); } }}>{activeMode === "teaching" || armMode?.teachingRunning ? "支撑并退出示教" : "回零并退出控制"}</ActionButton>
                      <p>{activeMode === "teaching" || armMode?.teachingRunning ? "先现场支撑，关闭输出后退出。" : "回零后关闭输出并退出。"}</p></div>
                    <details open={Boolean(sharedTask.task && ["stopping", "uncertain"].includes(sharedTask.task.phase))}><summary>直接关闭输出…</summary>
                      <p>不回零，机械臂与夹爪会失去电机输出；先在现场支撑。</p>
                      <ActionButton type="button" className="status-quick-action disable-stop" disabled={quickActions.find((a) => a.id === "disable-stop")?.disabled}
                        onClick={() => { setForceExit(false); setSupported(false); setConfirmDisable(true); }}>直接解除电机输出</ActionButton>
                    </details>
                  </div>
                  {activeMode === "teaching" && <section className="teaching-gripper" aria-label="手动示教">
                    <strong>六轴与夹爪手动示教</strong>
                    <p>六轴保留重力补偿与阻尼；夹爪不主动保持位置，可用手拨动。请托住夹爪中的物体。</p>
                    <div className="teaching-gripper-actions">
                      <ActionButton disabled={Boolean(actionBusy) || !modeConfirmed || !onSaveTeachingPose} onClick={onSaveTeachingPose}>保存当前姿态</ActionButton>
                    </div>
                    <p>保存同一帧的六轴与夹爪实测姿态，可在 Motion 姿态库查看；松手不保证机械臂保持原位。</p>
                  </section>}
                  <ArmModeWorkflow workflow={workflow} />
                </section>
              )}
              {!controlView && <div
                className={`status-card-grid zone-${zone.id}${zone.primary ? " primary" : ""}`}
                aria-label={`${zone.title} 卡片`}
              >
                {zone.id === "hardware" && <GeminiCameraCard profile={profile} connected={sshOk && stage === "connected"} onReport={onCameraReport} />}
                {zoneCards.map((card) => (
                  <StatusCard
                    key={card.id}
                    card={card}
                    highlighted={highlightCardId === card.id && selectedTab === zone.id}
                    onAction={isControl && !controlView ? () => onManageControllers?.() : onCardAction}
                    diagnosticsInTerminal={controlView}
                    compact={zone.id === "connection"}
                 />
                ))}
              </div>}
            </>
          );

          return (
            <section
              key={zone.id}
              className={`status-zone zone-${zone.id}${zone.primary ? " primary" : ""}`}
              role="tabpanel" id={`status-panel-${zone.id}`} aria-label={controlView ? "模式预设" : undefined} aria-labelledby={controlView ? undefined : `status-tab-${zone.id}`}
              hidden={!controlView && selectedTab !== zone.id}
              data-primary={zone.primary ? "true" : undefined}
            >
              {!controlView && <header className="status-zone-title">
                <h2>{zone.title}</h2>
                {zone.primary && <span className="status-zone-badge">主区</span>}
              </header>}
              {body}
            </section>
          );
        })}
      </div>
      {confirmTeaching && <div className="modal-backdrop"><section className="toolbar-modal" role="dialog" aria-modal="true" aria-label="拖动示教确认">
        <header className="toolbar-modal-title"><strong>进入拖动示教</strong></header>
        <div className="toolbar-modal-content"><p>先按原模式安全停止，再启用六轴零位置刚度、阻尼与重力补偿。机械臂可能因模型误差或负载变化漂移；夹爪释放主动保持，可用手拨动；请托住夹爪中的物体。</p>
          <label className="safety-check"><input type="checkbox" checked={supported} onChange={(e) => setSupported(e.target.checked)} />已支撑机械臂与物体，运动区域安全，允许切换为柔顺模式</label></div>
        <footer className="toolbar-modal-actions"><ActionButton onClick={() => setConfirmTeaching(false)}>取消</ActionButton><ActionButton disabled={!supported || Boolean(startReason) || targetAction.disabled} onClick={() => { setConfirmTeaching(false); onQuickAction?.("teaching"); }}>确认进入拖动示教</ActionButton></footer>
      </section></div>}
      {confirmHome && <div className="modal-backdrop">
        <section className="toolbar-modal" role="dialog" aria-modal="true" aria-label="确认回零并退出">
          <header className="toolbar-modal-title"><strong>回零并退出控制</strong></header>
          <div className="toolbar-modal-content">
            <p>按当前驱动回零。POS_VEL 只移动六轴，MIT 使用固件回零。关闭输出后夹爪可能松开。</p>
            <label className="safety-check"><input type="checkbox" checked={supported} onChange={e => setSupported(e.target.checked)} />已支撑机械臂，夹爪可释放，回零路径安全</label>
          </div>
          <footer className="toolbar-modal-actions">
            <ActionButton type="button" onClick={() => { setSupported(false); setConfirmHome(false); }}>取消</ActionButton>
            <ActionButton type="button" disabled={!supported || stage !== "connected" || Boolean(actionBusy) || teachingRunning || quickActions.find(a => a.id === "stop")?.disabled}
              onClick={() => { setConfirmHome(false); setSupported(false); onQuickAction?.("stop"); }}>确认回零并退出</ActionButton>
          </footer>
        </section>
      </div>}
      {confirmDisable && <div className="modal-backdrop">
        <section className="toolbar-modal" role="dialog" aria-modal="true" aria-label="解除电机输出确认">
          <header className="toolbar-modal-title"><strong>{forceExit ? "强制退出并恢复初始状态" : "解除电机输出并停止"}</strong></header>
          <div className="toolbar-modal-content">
            {forceExit && <p>先核验原控制步骤已结束。输出关闭且 Controller 与 MoveIt 清理完成后才会提示恢复成功。</p>}
            <p>STM32 显示 DISABLE 时仍需核验七轴反馈。缺少有效回执时会发送 DISABLE 并等待确认。</p>
            <p>此操作不回零，机械臂和夹爪会失去电机输出。请先可靠支撑机械臂，确认夹爪可安全释放。不会清除 STM32 锁存故障。</p>
            <label className="safety-check"><input type="checkbox" checked={supported} onChange={(event) => setSupported(event.target.checked)} />机械臂已支撑，可以解除输出</label>
          </div>
          <footer className="toolbar-modal-actions">
            <ActionButton type="button" onClick={() => setConfirmDisable(false)}>取消</ActionButton>
            <ActionButton type="button" disabled={!supported || Boolean(actionBusy)} onClick={() => { setConfirmDisable(false); onQuickAction?.(forceExit ? "force-exit" : "disable-stop"); }}>{forceExit ? "确认强制退出" : "确认 DISABLE 并停止"}</ActionButton>
          </footer>
        </section>
      </div>}
    </main>
  );
  return controlView && renderControl ? renderControl(content, manager, "") : content;
}

import { ActionButton } from "./ActionButton";
import { NativePageActions } from "./NativePageActions";
import type { ReactNode } from "react";
import { WorkspacePopover } from "./WorkspaceMenu";
import { MotionDivider, MotionLayoutProvider } from "./MotionLayout";
import { MotionOutputPanel, MotionOutputProvider } from "./MotionOutput";
import type { MotionTab } from "./appNavigationLogic";

export type RobotViewMode = "normal" | "focus" | "ai";

function RobotModeSwitch({ mode, change }: { mode: RobotViewMode; change(mode: RobotViewMode): void }) {
  return <div className="robot-mode-switch" role="group" aria-label="Robot View 模式">
    {([["normal", "普通模式"], ["focus", "专注模式"], ["ai", "AI 模式"]] as const).map(([id, label]) => {
      const exit = id === "focus" && mode === "focus";
      return <ActionButton key={id} type="button" aria-pressed={mode === id}
        aria-label={exit ? "退出专注" : label}
        onClick={() => change(exit ? "normal" : id)}>{label}</ActionButton>;
    })}
  </div>;
}

export function MotionPage({ active, visible = active, tab, onTabChange, controllersOpen, onToggleControllers,
  controllers, readiness, robot, urdf, positions, groups, resetVersion, compact = false, focusMode = false, onToggleFocus, robotMode, onRobotModeChange, connection, connectionLabel, tools, indicators }: {
  robotMode?: RobotViewMode;
  onRobotModeChange?(mode: RobotViewMode): void;
  compact?: boolean; focusMode?: boolean; onToggleFocus?(): void; connection?: ReactNode; connectionLabel?: ReactNode; tools?: ReactNode; indicators?: ReactNode;
  resetVersion?: number;
  active: boolean;
  visible?: boolean;
  tab: MotionTab;
  onTabChange(tab: MotionTab): void;
  controllersOpen: boolean;
  onToggleControllers(): void;
  controllers: ReactNode;
  readiness: ReactNode;
  robot: ReactNode;
  urdf?: ReactNode;
  positions: ReactNode;
  groups?: ReactNode;
}) {
  return <MotionLayoutProvider active={active} visible={visible} compact={compact} focusMode={focusMode} exitFocus={()=>{if(focusMode)onToggleFocus?.();}} resetVersion={resetVersion}><MotionOutputProvider onOpenReport={() => onTabChange("reports")}><main className={`motion-workspace${controllersOpen && !focusMode ? "" : " controllers-collapsed"}${compact ? " compact-workspace" : ""}${focusMode ? " focus-mode" : ""}`} hidden={!visible} aria-label="Motion">
    <header className="motion-workspace-header native-window-header">
      <div className="motion-workspace-navigation">
        {!compact && <strong>Motion</strong>}
        {!compact && <ActionButton type="button" className="toolbar-action" aria-expanded={controllersOpen}
          aria-controls="motion-controllers" onClick={onToggleControllers}>
          {controllersOpen ? "收起 Controllers" : "展开 Controllers"}
        </ActionButton>}
        <div role="tablist" aria-label="Motion 视图" className="center-tab-list">
          <button type="button" role="tab" aria-selected={tab === "robot"} aria-controls="motion-robot"
            className={tab === "robot" ? "active" : ""} onClick={() => onTabChange("robot")}>Robot View</button>
          <button type="button" role="tab" aria-selected={tab === "urdf"} aria-controls="motion-urdf"
            className={tab === "urdf" ? "active" : ""} onClick={() => onTabChange("urdf")}>URDF</button>
          <button type="button" role="tab" aria-selected={tab === "positions"} aria-controls="motion-positions"
            className={tab === "positions" ? "active" : ""} onClick={() => onTabChange("positions")}>姿态库</button>
          <button type="button" role="tab" aria-selected={tab === "groups"} aria-controls="motion-groups"
            className={tab === "groups" ? "active" : ""} onClick={() => onTabChange("groups")}>动作组</button>
          <button type="button" id="motion-reports-tab" role="tab" aria-selected={tab === "reports"} aria-controls="motion-reports"
            className={tab === "reports" ? "active" : ""} onClick={() => onTabChange("reports")}>执行报告</button>
        </div>
      </div>
      {compact ? <div className="motion-workspace-tools">
        {indicators}
        <WorkspacePopover active={active} label="连接与运动状态" indicator={connectionLabel ?? "连接与状态"}>{connection}<div className="motion-readiness" aria-label="运动就绪状态">{readiness}</div></WorkspacePopover>
        <WorkspacePopover active={active} label="面板"><ActionButton type="button" aria-expanded={controllersOpen && !focusMode} onClick={()=>{if(focusMode){onToggleFocus?.();if(!controllersOpen)onToggleControllers();}else onToggleControllers();}}>{controllersOpen && !focusMode ? "收起 Controllers" : "展开 Controllers"}</ActionButton></WorkspacePopover>
        {tab === "robot" && robotMode && onRobotModeChange
          ? <RobotModeSwitch mode={robotMode} change={onRobotModeChange} />
          : <ActionButton type="button" className="toolbar-action" aria-pressed={focusMode} onClick={onToggleFocus}>{focusMode ? "退出专注" : "专注模式"}</ActionButton>}
        <WorkspacePopover active={active} label="更多工具" indicator="⋯">{tools}</WorkspacePopover>
      </div> : <div className="motion-readiness" aria-label="运动就绪状态">{readiness}</div>}
      <NativePageActions />
    </header>
    <aside id="motion-controllers" className="motion-controller-sidebar" hidden={!controllersOpen || focusMode} aria-label="Motion Controllers">{active ? controllers : null}</aside>
    {controllersOpen && !focusMode && <MotionDivider size="controllersWidth" label="调整 Controllers 宽度" axis="x" panel=".motion-controller-sidebar" container=".motion-workspace" maxFraction={.5} className="motion-controllers-divider" />}
    <section className="motion-content">
      <div id="motion-robot" className="robot-view-pane" hidden={tab !== "robot"}>{robot}</div>
      <div id="motion-urdf" className="motion-urdf" hidden={tab !== "urdf"}>{urdf}</div>
      <div id="motion-positions" className="motion-positions" hidden={tab !== "positions"}>{positions}</div>
      <div id="motion-groups" className="motion-groups" hidden={tab !== "groups"}>{groups}</div>
      <div id="motion-reports" role="tabpanel" aria-labelledby="motion-reports-tab" className="motion-reports" hidden={tab !== "reports"}><MotionOutputPanel /></div>
    </section>
  </main></MotionOutputProvider></MotionLayoutProvider>;
}

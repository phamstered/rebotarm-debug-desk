import { trajectoryDriveMode, trajectoryDriveFeedback, useStableTrajectoryFeedback } from "./trajectoryDriveDisplayLogic";
import { useEffect, useRef, useState } from "react";
import { ActionButton } from "./ActionButton";
import type { TrajectoryDriveStatus } from "./types";
import "./trajectoryDriveControl.css";

export type TrajectoryDriveRequest = { mode: "MIT" | "POS_VEL"; speedLimit: number };
export function TrajectoryDriveControl({ actual, disabledReason, onApply }: {
  actual?: TrajectoryDriveStatus;
  disabledReason?: string;
  onApply(request: TrajectoryDriveRequest): void;
}) {
  const [mode, setMode] = useState<TrajectoryDriveRequest["mode"]>("MIT");
  const [speed, setSpeed] = useState("0.2");
  const [confirmation, setConfirmation] = useState<TrajectoryDriveRequest | null>(null);
  const [supported, setSupported] = useState(false);
  const edited = useRef(false);
  useEffect(() => {
    if (!edited.current && actual?.fresh && actual.managed && actual.drive_mode !== "unknown") {
      setMode(actual.drive_mode);
      if (actual.motor_speed_limit !== undefined) setSpeed(String(actual.motor_speed_limit));
    }
  }, [actual]);
  useEffect(() => { if (disabledReason) { setConfirmation(null); setSupported(false); } }, [disabledReason]);
  useEffect(() => { setConfirmation(null); setSupported(false); }, [actual?.boot_id, actual?.control_epoch, actual?.source_id, actual?.lease_id]);
  const displayFresh = useStableTrajectoryFeedback(actual);
  const displayMode = trajectoryDriveMode(actual);
  const displayFeedback = trajectoryDriveFeedback(actual ? { ...actual, fresh: displayFresh } : undefined);
  const value = Number(speed);
  const valid = speed.trim() !== "" && Number.isFinite(value) && value > 0;
  const same = actual?.fresh && actual.managed && actual.ready && !actual.hold_for_switch && !actual.motion_inhibited &&
    actual.drive_mode === mode && Math.abs((actual.motor_speed_limit ?? NaN) - value) < 1e-7;
  const reason = disabledReason || (actual?.fresh && actual.motion_inhibited ? "控制已中断，请先核验保持并完成恢复" : "") || (!valid ? "请输入有限正数速度上限" : "");
  useEffect(() => { if (reason) { setConfirmation(null); setSupported(false); } }, [reason]);
  return <div className="trajectory-drive-control" aria-label="Trajectory 驱动设置">
    <div className="trajectory-drive-toolbar">
      <label>驱动模式<select aria-label="Trajectory 驱动模式" value={mode} disabled={Boolean(disabledReason)} onChange={event => { edited.current = true; setMode(event.target.value as TrajectoryDriveRequest["mode"]); }}>
        <option value="MIT">MIT</option><option value="POS_VEL">POS_VEL</option>
      </select></label>
      <label>POS_VEL 速度上限<input aria-label="Trajectory 电机速度上限" type="number" step="any" value={speed} disabled={Boolean(disabledReason) || mode === "MIT"} onChange={event => { edited.current = true; setSpeed(event.target.value); }} /> rad/s</label>
      <ActionButton className="primary" title={reason || undefined} disabled={Boolean(reason) || Boolean(same)} onClick={() => { setSupported(false); setConfirmation({ mode, speedLimit: value }); }}>
        {same ? "驱动已就绪" : actual?.active ? "应用驱动并重建会话…" : "启动 Trajectory…"}
      </ActionButton>
    </div>
    <p className="trajectory-drive-readback">最近读回：{displayMode === "unknown" ? "模式待核验" : displayMode} · {displayFeedback}</p>
    <p>{mode === "POS_VEL" ? "使用驱动器位置环；停用重力补偿与 effort Controller。" : "使用位置、速度与 Kp/Kd；启用独立重力补偿。"}</p>
    {confirmation && <div className="modal-backdrop"><section className="toolbar-modal" role="dialog" aria-modal="true" aria-label="Trajectory 驱动切换确认">
      <header className="toolbar-modal-title"><strong>切换为 {confirmation.mode}</strong></header>
      <div className="toolbar-modal-content">
        <p>先保持并核验静止，再短暂关闭机械臂与夹爪输出。配置核验后以当前位置建立新会话，不续跑旧轨迹。</p>
        {confirmation.mode === "POS_VEL" && <p>电机速度上限：{confirmation.speedLimit} rad/s。</p>}
        <label className="safety-check"><input type="checkbox" checked={supported} onChange={event => setSupported(event.target.checked)} />已支撑机械臂和夹爪，允许切换期间关闭输出</label>
      </div>
      <footer className="toolbar-modal-actions"><ActionButton onClick={() => setConfirmation(null)}>取消</ActionButton>
        <ActionButton disabled={!supported || Boolean(reason)} onClick={() => { const request = confirmation; setConfirmation(null); setSupported(false); onApply(request); }}>确认切换驱动</ActionButton></footer>
    </section></div>}
  </div>;
}

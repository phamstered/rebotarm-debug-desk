
import { useEffect, useRef, useState } from "react";
import { identificationNames, type IdentificationMode } from "./identificationModeLogic";
import { ActionButton } from "./ActionButton";
import type { TrajectoryDriveStatus } from "./types";
import "./trajectoryDriveControl.css";

export type TrajectoryDriveRequest = { mode: "MIT" | "POS_VEL"; speedLimit: number };
export function TrajectoryDriveControl({ actual, disabledReason, requiresTeleopExit, onApply, preset, onIdentify }: {
  preset?: IdentificationMode;
  onIdentify?(): void;
  actual?: TrajectoryDriveStatus;
  disabledReason?: string;
  requiresTeleopExit?: boolean;
  onApply(request: TrajectoryDriveRequest): void;
}) {
  const [selectedMode, setMode] = useState<TrajectoryDriveRequest["mode"]>("MIT");
  const mode = preset ? (preset === "gravity-pos-vel-id" ? "POS_VEL" : "MIT") : selectedMode;
  const [speed, setSpeed] = useState("0.2");
  const [confirmation, setConfirmation] = useState<TrajectoryDriveRequest | null>(null);
  const [supported, setSupported] = useState(false);
  const edited = useRef(false);
  useEffect(() => {
    if (!preset && !edited.current && actual?.fresh && actual.managed && actual.drive_mode !== "unknown") {
      setMode(actual.drive_mode);
      if (actual.motor_speed_limit !== undefined) setSpeed(String(actual.motor_speed_limit));
    }
  }, [actual, preset]);
  useEffect(() => { if (disabledReason) { setConfirmation(null); setSupported(false); } }, [disabledReason]);
  useEffect(() => { setConfirmation(null); setSupported(false); }, [actual?.boot_id, actual?.control_epoch, actual?.source_id, actual?.lease_id, actual?.identification, preset]);
  const value = Number(speed);
  const valid = speed.trim() !== "" && Number.isFinite(value) && value > 0;
  const reason = disabledReason || (actual?.motion_inhibited ? "控制已中断，请先核验保持并完成恢复" : "")
    || (requiresTeleopExit ? "请先回零并退出 Teleop" : "") || (mode === "POS_VEL" && !valid ? "请输入有限正数速度上限" : "");
  useEffect(() => { if (reason) { setConfirmation(null); setSupported(false); } }, [reason]);
  const name = preset && identificationNames[preset];
  const destination = preset === "friction-id" ? "摩擦力辨识" : "自动重力任务";
  return <div className="trajectory-drive-control" aria-label={name || "Trajectory 驱动设置"}>
    <div className="trajectory-drive-toolbar">
      {preset ? <strong>{onIdentify ? "辨识模式已就绪" : "切换后保持当前位置"}</strong> :
      <label>Trajectory Profile<select aria-label="Trajectory 驱动模式" value={mode} disabled={Boolean(disabledReason)} onChange={event => { edited.current = true; setMode(event.target.value as TrajectoryDriveRequest["mode"]); }}>
        <option value="MIT">MIT · JTC + 重力补偿</option><option value="POS_VEL">POS_VEL · JTC 位置控制</option>
      </select></label>}
      {mode === "POS_VEL" && <label>POS_VEL 速度上限<input aria-label="Trajectory 电机速度上限" type="number" step="any" value={speed} disabled={Boolean(disabledReason) || !!confirmation} onChange={event => { edited.current = true; setSpeed(event.target.value); }} /> rad/s</label>}
      {onIdentify && <ActionButton className="primary" onClick={onIdentify}>打开{destination}</ActionButton>}
      <ActionButton className={onIdentify ? "ghost" : "primary"} title={reason || undefined} disabled={Boolean(reason)} onClick={() => { setSupported(false); setConfirmation({ mode, speedLimit: mode === "MIT" ? 0.2 : value }); }}>
        {name ? (onIdentify ? "重建控制会话…" : `启动${name}…`) : "启动 / 重建 Trajectory…"}
      </ActionButton>
    </div>
    {requiresTeleopExit && !actual?.motion_inhibited && <p>请点击下方「回零并退出控制」。若回零失败，请先支撑机械臂和夹爪，再展开「直接关闭输出…」并确认。退出完成后，在此启动 {name || `Trajectory ${mode}`}。</p>}
    {preset && reason && !requiresTeleopExit && <p role="status">{reason}</p>}
    {preset ? <p>{preset === "gravity-pos-vel-id" ? "七轴使用 POS_VEL 位置环，夹爪保持原位。专用 JTC 给出位置与速度上限，辨识控制器只读反馈，不下发力矩。请另行监测电机温升。" :
      preset === "gravity-id" ? "专用 JTC 与重力辨识控制器共同保持七轴，夹爪保持原位。" :
      "普通 JTC 与重力补偿控制器保持当前姿态，MoveIt 提供模型和限位。已有受管 MIT 轨迹会话也可直接做摩擦辨识。"}
      切换模式不启动运动。到「重力与摩擦力辨识 → {destination}」核对行程并单独确认。</p> :
    <p>{mode === "POS_VEL" ? "POS_VEL profile：JTC + 驱动器位置环，禁止 effort Controller 输出。" : "MIT profile：JTC + gravity_compensation_controller，启动后核验重力补偿 active。"}</p>}
    {confirmation && <div className="modal-backdrop"><section className="toolbar-modal" role="dialog" aria-modal="true" aria-label="Trajectory 驱动切换确认">
      <header className="toolbar-modal-title"><strong>切换为 {name || confirmation.mode}</strong></header>
      <div className="toolbar-modal-content">
        <p>先保持并核验静止，再短暂关闭机械臂与夹爪输出。配置核验后以当前位置建立新会话，不续跑旧轨迹。</p>
        {preset && <p>完整重建控制会话，夹爪可能松开。请确认允许释放、工作区已清空且现场急停可用。不会自动执行辨识。</p>}
        {confirmation.mode === "POS_VEL" && <p>电机速度上限：{confirmation.speedLimit} rad/s。</p>}
        <label className="safety-check"><input type="checkbox" checked={supported} onChange={event => setSupported(event.target.checked)} />已支撑机械臂和夹爪，允许切换期间关闭输出</label>
      </div>
      <footer className="toolbar-modal-actions"><ActionButton onClick={() => setConfirmation(null)}>取消</ActionButton>
        <ActionButton disabled={!supported || Boolean(reason)} onClick={() => { const request = confirmation; setConfirmation(null); setSupported(false); onApply(request); }}>确认切换驱动</ActionButton></footer>
    </section></div>}
  </div>;
}

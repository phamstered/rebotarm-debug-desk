import { useEffect, useMemo, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import { gravityDriveIdentity, identificationPreset, identificationIssue } from "./identificationModeLogic";
import type { RosControlStatus, TrajectoryDriveStatus } from "./types";
import { GravityActionPanel } from "./GravityActionPanel";
import { IdentificationLivePlot } from "./IdentificationLivePlot";
import { useIdentificationRange } from "./IdentificationRange";
import { armLimits, matchesSweep, smallSweep, type SweepPlan } from "./identificationRangeLogic";
import { tripleSchedule } from "./frictionSweepLogic";
import { IdentificationPlot } from "./IdentificationPlot";
import { NativePageActions } from "./NativePageActions";
import { operationFailureSummary, useTerminalMessage } from "./terminalLogLogic";
import { buildGravityModel } from "./identificationGravityLogic";
import { fitIdentification, frictionMeasurements, weakViscousSignal, type FrictionBand, type JointFit } from "./identificationFitLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import {
  MAX_BYTES, encodeReport, encodeSamples, exampleSamples, parseSampleFile,
  saveIdentificationFile, type IdentificationKind,
} from "./identificationDataLogic";
import { useIdentificationCapture } from "./useIdentificationCapture";
import "./identification.css";

type Props = {
  bridge: BridgeClient;
  connected: boolean;
  urdf?: string;
  topic?: string;
  connectionKey?: string;
  liveBlocked?: string;
  sweepSupported?: boolean;
  directionSupported?: boolean;
  tripleSupported?: boolean;
  wideSupported?: boolean;
  managedSupported?: boolean;
  profilesSupported?: boolean;
  tableSupported?: boolean;
  sweepModelReady?: boolean;
  trajectoryDrive?: TrajectoryDriveStatus;
  controllers?: RosControlStatus | null;
  hardwareMode?: number;
  onControl?(): void;
  onBack?(): void;
  onSessionActiveChange?(active: boolean): void;
  onBusyChange?(reason: string): void;
};

const fmt = (value?: number) => value === undefined ? "—" : value.toFixed(4);
const tabs = { gravity: "重力辨识", friction: "摩擦力辨识", action: "自动重力任务" } as const;

const phases = {
  passive: "只读采样中", submitting: "等待受理", running: "往返采样中", canceling: "正在请求中止",
  retrying: "重试中止", awaiting_stop: "等待中止结果", offline: "失联待核验",
};
const fileLabels = { import: "正在导入样本", samples: "正在导出样本", report: "正在导出报告" };

function FrictionDiagnostics({ fit }: { fit: JointFit }) {
  const p = fit.pairing;
  const bands: FrictionBand[] = useMemo(() => fit.pairing?.stages ?? frictionMeasurements(fit), [fit]);
  if (!p) return null;
  const measured = bands.map(({ target, speed, torque, matched, count }, i) =>
    <div className="id-band" key={i}>
      <span>{target !== undefined && target.toFixed(2) + " → "}{fmt(speed)}{!p.stages && " rad/s"}</span>
      <strong>{fmt(torque)}{!p.stages && " N·m"}</strong>
      <span className={target !== undefined && count < 3 ? "id-warning" : ""}>{matched !== undefined && matched + " → "}{count} 对</span>
    </div>);
  return <div className="id-pairing" role="group" aria-label="实测配对统计">
    <div className="id-summary">
      <span>{p.windowed ? "时间窗复核" : "连续匀速段"}</span>
      <span>正向 <b>{p.forward}</b> 帧</span><span>反向 <b>{p.reverse}</b> 帧</span>
      <span>初配 <b>{p.matched}</b> 对</span><span>保留 <b>{fit.count}</b> 对</span>
    </div>
    {bands.length > 0 && <div className="id-measured" data-staged={!!p.stages} role="group" aria-label="分速率实测力矩">
      <div className="id-band">
        <span>{p.stages ? "目标 → 实测速率 (rad/s)" : "平均速率"}</span>
        <span>平均力矩半差{p.stages && " (N·m)"}</span>
        <span>{p.stages ? "初配 → 保留" : "配对"}</span>
      </div>
      {measured.slice(0, 3)}
      {bands.length > 3 && <details>
        <summary>其余 {bands.length - 3} 组实测值</summary>{measured.slice(3)}
      </details>}
    </div>}
    {p.stages && <small>均值按保留样本计算。至少两档各保留 3 对，实测速率中位数相差 ≥ 0.05 rad/s。</small>}
    {p.stages?.filter(b => b.matched && !b.count).map(b =>
      <p key={b.target} className="id-warning">{b.target!.toFixed(2)} rad/s 档初配 {b.matched} 对，均在离群值筛选中被剔除。</p>)}
    {fit.error && fit.count > 0 && <p className="id-warning">仅显示实测值，未生成参数。{fit.error}</p>}
    {weakViscousSignal(fit) && <p className="id-warning">
      拟合力矩变化 {fmt(fit.slope! * fit.span)} N·m 小于残差 RMSE {fmt(fit.rmse)} N·m。黏性项待复核，请勿直接用于补偿。
    </p>}
  </div>;
}

function SweepPreview({ plan }: { plan: SweepPlan }) {
  const centered = plan.direction === "centered";
  const negative = plan.direction === "negative";
  const schedule = plan.profile && tripleSchedule(plan.profile);
  const label = centered ? "双侧往返" : schedule?.offset ? (negative ? "偏置往返 · 先向正方向" : "偏置往返 · 先向负方向") :
    negative ? "向负方向往返" : "向正方向往返";
  const first = schedule?.offset ? (negative ? plan.upper : plan.lower) : plan.direction === "positive" ? plan.upper : plan.lower;
  const speeds = schedule ? schedule.blocks.map(b => b.target.toFixed(2)).join("、") : "0.08 和 0.16";
  return <div className="id-sweep-preview" aria-label="小行程预览">
    <div className="id-row"><strong>{label}</strong><small>约 {schedule ? schedule.duration.toFixed(1) : centered ? "16.7" : "15.1"} 秒</small></div>
    <div className="id-sweep-path">
      <span>起点 {fmt(plan.start)}</span><span>→ {fmt(first)}</span>
      {(centered || schedule?.offset) && <span>↔ {fmt(negative ? plan.lower : plan.upper)}</span>}<span>→ 原位（rad）</span>
    </div>
    <small>{speeds} rad/s 各往返{centered ? "一" : "两"}次。无避障规划。</small>
    {schedule?.offset && <small className="id-warning">先向近端移动 0.04 rad，再往返测试。进出速度 0.05 rad/s。</small>}
    {schedule && centered && <small className="id-warning">最高速度从 0.16 提高到 0.20 rad/s。进出速度 0.08 rad/s。</small>}
  </div>;
}

export function GravityIdentificationPage({
  bridge, connected, connectionKey, topic = "/stm32/joint_states", urdf = "", liveBlocked = "", sweepSupported, directionSupported, tripleSupported, wideSupported,
  onSessionActiveChange, onBusyChange, onBack, managedSupported, profilesSupported, tableSupported, sweepModelReady, trajectoryDrive, controllers, hardwareMode, onControl,
}: Props) {
  const preset = identificationPreset(trajectoryDrive);
  const posVel = preset === "gravity-pos-vel-id";
  const gravityPreset = posVel || preset === "gravity-id";
  const driveIdentity = profilesSupported ? gravityDriveIdentity(trajectoryDrive) : undefined;
  const [tab, setTab] = useState<keyof typeof tabs>("gravity");
  const [legacy, setLegacy] = useState(false);
  const canUseLegacy = managedSupported && !trajectoryDrive?.managed && hardwareMode === 3;
  const managed = !!(posVel || (managedSupported && !(legacy && canUseLegacy)) || trajectoryDrive?.managed);
  const modeIssue = !managed ? "" : !managedSupported ? "当前 Bridge 未提供受管辨识，请先升级 Bridge 与控制栈" :
    topic !== "/stm32/joint_states" ? "受管重力辨识需要 /stm32/joint_states 原始反馈" :
    posVel && !profilesSupported ? "POS_VEL 重力任务需要配套的 Bridge 和控制栈" :
    identificationIssue(posVel ? "gravity-pos-vel-id" : "gravity-id", trajectoryDrive, controllers) ||
    (posVel ? (hardwareMode === 1 ? "" : "等待七轴 POS_VEL 跟踪反馈") :
      hardwareMode === 0 || hardwareMode === 1 ? "" : "等待七轴 MIT 保持或跟踪反馈");
  const tableIssue = !tableSupported ? "自动重力辨识需要桌面净空检查 V2，请更新 Bridge 和控制栈后重连" :
    managed && trajectoryDrive?.gravity_table_hold ? "桌面净空不足，已锁存保持。请核验停稳，可靠支撑后失能并重建会话" :
    managed && trajectoryDrive?.gravity_table_version !== 2 ? "等待重力辨识驱动确认桌面净空检查 V2" : "";
  const presetKey = JSON.stringify([tableIssue, trajectoryDrive?.boot_id, trajectoryDrive?.control_epoch,
    trajectoryDrive?.source_id, trajectoryDrive?.lease_id, trajectoryDrive?.drive_mode,
    trajectoryDrive?.motor_speed_limit, driveIdentity, preset, managed]);
  useEffect(() => setLegacy(false), [bridge, connectionKey, canUseLegacy]);
  const selectedSession = useRef("");
  const [remote, setRemote] = useState(false);
  const [axis, setAxis] = useState(1);
  const [triple, setTriple] = useState(false);
  const [confirmation, confirmSweep] = useState<{ plan?: SweepPlan }>();
  const [gravityAvailable, setGravityAvailable] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const model = useMemo(() => {
    if (!urdf) return { error: "等待带惯性数据的 URDF" };
    try { return { solve: buildGravityModel(urdf) }; }
    catch (error) { return { error: String(error) }; }
  }, [urdf]);
  const kind: IdentificationKind = tab === "friction" ? "friction" : "gravity";
  const gravity = kind === "gravity";
  const blocked = !connected ? "连接后可采集六轴反馈" : liveBlocked || (remote ? "自动重力任务占用中" : "");
  const capture = useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey });
  const { progress, dataset, previous, notice, feedback, inMotion, fileTask, fileOperation, replaceDataset } = capture;
  const busy = !!progress || !!fileTask;
  const sweep = !!progress?.id;
  useEffect(() => {
    if (!connected) { selectedSession.current = ""; return; }
    if (!preset || !trajectoryDrive?.fresh || !trajectoryDrive.ready || selectedSession.current === presetKey) return;
    selectedSession.current = presetKey;
    if (!busy && !remote) setTab(gravityPreset ? "action" : "friction");
  }, [presetKey, preset, connected, trajectoryDrive?.fresh, trajectoryDrive?.ready, busy, remote]);
  const canCancel = progress?.phase === "submitting" || progress?.phase === "running";
  const reason = blocked || feedback || (gravity ? model.error : "");
  const frictionIssue = gravityPreset ? "请先切换到摩擦辨识 · MIT 或普通 Trajectory · MIT" :
    preset === "friction-id" ? identificationIssue(preset, trajectoryDrive, controllers) :
    managedSupported && (!trajectoryDrive?.managed || !trajectoryDrive.fresh || !trajectoryDrive.ready ||
      !trajectoryDrive.active || trajectoryDrive.drive_mode !== "MIT" || trajectoryDrive.hold_for_switch || trajectoryDrive.motion_inhibited)
      ? "请核验摩擦辨识 · MIT 或普通 Trajectory · MIT 驱动已就绪" : "";
  const autoReason = reason || (!nativeDesktop() ? "自动往返需使用原生桌面" :
    !sweepSupported ? "请更新 ROS 2 控制栈和 Bridge，或检查运行模式" :
    frictionIssue || (sweepModelReady === false ? "等待 MoveIt 提供六轴模型与限位，请核对规划服务" :
    !gravityAvailable ? "等待远端任务核验。如未恢复，请到自动重力任务页核验" :
    inMotion ? "请等待六轴停稳，速度绝对值均须 ≤ 0.02 rad/s" : ""));
  const range = useIdentificationRange({
    urdf, positions: capture.positions, axis, connected, supported: wideSupported && sweepSupported,
    running: sweep, locked: busy, blocked: !!autoReason || busy || gravity, disarm: () => confirmSweep(undefined),
  });
  useEffect(() => { range.clear(); }, [presetKey]);
  const limits = useMemo(() => armLimits(urdf), [urdf]);
  const tripleUnavailable = !nativeDesktop() || !connected ? "三档对照需要原生桌面实时连接" :
    !tripleSupported || !sweepSupported ? "三档对照需要更新 Bridge 和控制栈" :
    limits.error ? "三档对照需要有效的六轴 URDF" : "";
  useEffect(() => { setTriple(false); }, [tab, bridge, connectionKey, topic, urdf, range.wide, tripleUnavailable]);
  // A legacy Bridge without a desktop model still enforces its original symmetric sweep.
  const small = range.wide || gravity || sweep || (!urdf && !directionSupported && !triple) ? undefined :
    smallSweep(limits, axis, capture.positions, triple);
  const unsupported = !triple && small?.plan && small.plan.direction !== "centered" && !directionSupported;
  const smallError = (triple && tripleUnavailable) || small?.error || (unsupported ? "单侧往返需要更新控制栈和 Bridge，当前版本仅支持双侧往返" : "");
  const canArm = range.canArm && !smallError;
  const armed = canArm && !!confirmation &&
    (confirmation.plan ? matchesSweep(confirmation.plan, small?.plan) : !small);
  const preview = progress?.small ?? (armed ? confirmation.plan : small?.plan);
  useEffect(() => {
    if (confirmation && !armed) confirmSweep(undefined);
  }, [confirmation, armed]);
  const fits = useMemo(() => dataset && fitIdentification(kind, dataset.samples, dataset.frictionSweep), [kind, dataset]);
  useEffect(() => {
    if (!gravity && dataset?.source === "import" && dataset.frictionSweep) setAxis(dataset.frictionSweep.axis);
  }, [dataset, gravity]);
  const fit = fits?.[axis];
  const valid = fits?.filter(item => !item.error).length ?? 0;
  const count = progress?.count ?? dataset?.samples.length ?? 0;
  const duration = progress?.duration ?? (dataset ? dataset.samples.at(-1)!.timeS - dataset.samples[0].timeS : 0);

  const otherFit = !gravity && fit?.error ? fits?.findIndex(row => !row.error) ?? -1 : -1;
  const otherMeasured = !gravity && fit?.count === 0 && otherFit < 0
    ? fits?.findIndex(row => row.count > 0) ?? -1 : -1;
  const showPairs = !gravity && !previous && (!!fit?.pairing?.stages || fits?.some(row => row.count > 0));
  const selectedStatus = fit?.pairing
    ? `J${axis + 1} · ${fit.count} 对 · ${fit.error ? fit.pairing.covered ? "模型不适用" : "样本不足或无效" :
      weakViscousSignal(fit) ? "黏性待复核" : "拟合完成"}`
    : !gravity && dataset?.frictionSweep ? `本轮仅测试 J${dataset.frictionSweep.axis + 1}` : valid ? "拟合完成" : "样本不足或无效";
  const status = progress ? phases[progress.phase] : fileTask ? fileLabels[fileTask] :
    previous ? "本轮未采用" : dataset ? selectedStatus : !connected ? "离线复算" : reason ? "未就绪" : "可采样";
  const source = dataset && ({ live: "在线记录", import: "离线导入", example: "模拟数据" })[dataset.source];
  const hint = fileTask ? "请等待文件操作结束" : notice ? operationFailureSummary(notice) :
    dataset ? "已用同一组样本复算，可切换关节查看结果" : !connected ? "导入样本或查看示例，选择关节分析" : reason || "只记录六轴反馈，采样时不会下发动作";

  useTerminalMessage("Gravity", notice);
  useEffect(() => {
    if (remote && !sweep) setTab("action");
  }, [remote, sweep]);
  useEffect(range.clear, [axis, tab, autoReason, busy, dataset, bridge, topic, connectionKey, directionSupported, tripleSupported, triple]);
  useEffect(() => {
    onSessionActiveChange?.(remote || !!progress?.id);
    return () => onSessionActiveChange?.(false);
  }, [remote, progress?.id, onSessionActiveChange]);
  useEffect(() => {
    onBusyChange?.(busy ? "辨识采样或文件操作中" : "");
    return () => onBusyChange?.("");
  }, [busy, onBusyChange]);

  function load(input: File) {
    range.clear();
    void fileOperation("import", async () => {
      if (input.size > MAX_BYTES) throw new Error(`样本文件超过 ${MAX_BYTES / 1024 / 1024} MiB`);
      const data = parseSampleFile(await input.text());
      return { data: { source: "import", label: input.name, ...data }, message: "导入成功，仅供离线复核" };
    });
  }
  function save(report: boolean) {
    if (!dataset || !fits || (report && !valid)) return;
    range.clear();
    void fileOperation(report ? "report" : "samples", async () => {
      const prefix = dataset.frictionSweep ? `friction-J${dataset.frictionSweep.axis + 1}-triple` : kind;
      const name = prefix + (report ? "-report.json" : "-samples.json");
      const content = report ? encodeReport(kind, dataset, fits) : encodeSamples(dataset.samples, dataset.frictionSweep);
      const saved = await saveIdentificationFile(name, content);
      return { message: saved ? "已导出 " + name : "已取消导出" };
    });
  }
  function example() {
    replaceDataset({ source: "example", label: "模拟样本", samples: exampleSamples(kind) }, "示例仅演示拟合过程，不能用于补偿");
  }
  function startSweep() {
    if (autoReason || busy || !armed || tab !== "friction") return;
    range.submit(wide => capture.start(undefined, ARM_JOINT_NAMES[axis], wide, confirmation.plan));
  }
  const axes = <div className="id-axes" role="group" aria-label="分析关节">
    {ARM_JOINT_NAMES.map((joint, i) => <button key={joint} aria-pressed={i === axis}
      disabled={busy} onClick={() => setAxis(i)}>J{i + 1}</button>)}
  </div>;
  const hasHistory = Object.keys(capture.tripleHistory).length > 0;
  const files = <div className="id-files">
    <div className="id-row"><h3>样本与复算</h3>
      <span className="id-tag">{dataset ? (progress || previous ? "上次 · " : "") + source : "暂无数据"}</span></div>
    {!gravity && hasHistory && <div className="id-range" role="group" aria-label="本次连接的三档记录">
      <small>每轴保留最近一次三档记录。复看不启动运动，断开或更换模型前请逐轴导出。</small>
      <div className="id-history">{ARM_JOINT_NAMES.map((joint, i) => {
        const record = capture.tripleHistory[i];
        return record && <button key={joint} disabled={busy} aria-pressed={record === dataset && axis === i && !previous}
          onClick={() => {
            range.clear();
            setAxis(i);
            replaceDataset(record, `复看 J${i + 1} 三档记录，未发出运动指令`);
          }}>复看 J{i + 1}</button>;
      })}</div>
    </div>}
    <div className="id-tools">
      <input ref={file} hidden type="file" aria-label="样本文件" accept=".json" disabled={busy}
        onChange={event => { const selected = event.target.files?.[0]; event.target.value = ""; if (selected) load(selected); }} />
      <button disabled={busy} onClick={() => { range.clear(); file.current?.click(); }}>{fileTask === "import" ? "导入中…" : "导入样本"}</button>
      <button disabled={busy} onClick={example}>查看示例</button>
      <button disabled={busy || !dataset} onClick={() => save(false)}>{fileTask === "samples" ? "导出中…" : "导出样本"}</button>
      <button disabled={busy || (!dataset && !hasHistory)} onClick={() => replaceDataset(null, "样本已清空")}>
        {hasHistory ? "清空全部样本" : "清空"}</button>
    </div>
  </div>;

  return <main className="id-page">
    <header className="id-header native-window-header">
      <div><h1>重力与摩擦力辨识</h1><span>{connected ? topic : "离线分析"}</span></div>
      {onBack && <button type="button" disabled={busy || remote} onClick={onBack}>返回连接</button>}
      <NativePageActions />
    </header>
    <nav className="id-tabs" aria-label="辨识方式">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
        <button key={key} aria-pressed={tab === key} disabled={remote || busy}
          onClick={() => { if (key !== tab) { setTab(key); capture.setNotice(""); } }}>{tabs[key]}</button>)}
    </nav>
    <div className="id-body">
      <div hidden={tab !== "action"}>
        {canUseLegacy && !remote && <details className="ga-legacy">
          <summary>旧版独占环境</summary>
          <label className="ga-check"><input type="checkbox" checked={legacy} onChange={e => setLegacy(e.target.checked)} />
            已独立启动 state_only 和 /StartGravityID，使用旧版整组指令</label>
        </details>}
        <GravityActionPanel managed={managed} posVel={posVel} driveIdentity={driveIdentity}
          motorSpeedLimit={trajectoryDrive?.motor_speed_limit} modeIssue={modeIssue} presetKey={presetKey} onControl={onControl} bridge={bridge} connected={connected} connectionKey={connectionKey} onSessionActiveChange={setRemote}
          onAvailabilityChange={setGravityAvailable} urdf={urdf} wideSupported={wideSupported}
          positions={feedback ? undefined : capture.positions} inMotion={inMotion}
          latestStationaryPositions={capture.latestStationaryPositions}
          startBlocked={tab !== "action" ? "请先打开自动重力任务" : !nativeDesktop() ? "自动重力任务需使用原生桌面" : liveBlocked || tableIssue} />
      </div>
      {tab !== "action" && <div className="id-content">
        <section className="id-card id-task" aria-label="当前任务" data-active={!!progress}>
          <div className="id-state" role="status" data-warning={!!(previous || (dataset && !valid) || fit?.pairing && (fit.error || weakViscousSignal(fit))) && !busy}>
            <strong>{sweep && range.wide && "大行程 · "}{sweep && `J${axis + 1} 自动往返 · `}{status}</strong>
            <span className="id-note">{hint}</span>
          </div>
          <div className="id-counters">
            <div><small>采样帧数</small><b>{count.toLocaleString()} <small>上限 {capture.maxSamples.toLocaleString()}</small></b></div>
            <div><small>时长</small><b>{duration.toFixed(2)} <small>s</small></b></div>
          </div>
          <div className="id-controls">
            <button className="id-primary" disabled={!!reason || busy}
              aria-describedby="id-readiness" onClick={() => {
                if (reason || busy) return;
                range.clear();
                capture.start(gravity ? model.solve : undefined);
              }}>开始只读采样</button>
            {sweep ? <button className="id-stop" disabled={!canCancel} onClick={() => void capture.cancel()}>
              {canCancel ? "中止自动往返" : phases[progress.phase]}
            </button> : <button className={progress ? "id-stop" : ""} disabled={!progress}
              onClick={capture.stop}>停止采样并拟合</button>}
          </div>
        </section>
        <section className="id-card id-source">
          {!connected && files}
          <div className="id-row"><h2>只读采样</h2>
            <span className="id-tag">{gravity ? "静态姿态" : "双向匀速"}</span></div>
          <p>{gravity ? "每个姿态静止至少 0.25 秒，记录至少 4 个不同姿态。力矩跨度不足的轴不会生成参数。"
            : "其余五轴静止，待测轴沿相同路径正反向匀速运动。至少两档速度，每档至少 3 对有效样本。"}</p>
          <small id="id-readiness" className={reason ? "id-warning" : ""}>
            {sweep ? "自动任务期间暂停只读入口" : reason || "只记录反馈，不下发运动指令"}
          </small>
          {!gravity && <div className="id-auto">
            <div className="id-row"><h3>自动往返 · J{axis + 1}</h3><small>选择测试轴</small></div>
            <small>自动往返会采样并尝试拟合，无需点击「开始只读采样」。</small>
            {managedSupported && !preset && frictionIssue && !busy && onControl &&
              <button type="button" onClick={onControl}>前往控制模式选择摩擦辨识 · MIT</button>}
            {gravityPreset && !busy && onControl && <button type="button" onClick={onControl}>切换辨识模式</button>}
            {axes}
            {range.picker}
            {!range.wide && <div className="id-range">
              <div className="id-range-options" role="group" aria-label="小行程速度方案">
                {[false, true].map(value => <button key={String(value)} type="button" aria-pressed={triple === value}
                  disabled={busy || (value && !!tripleUnavailable)}
                  onClick={() => { if (value !== triple) { range.clear(); setTriple(value); } }}>
                  {value ? "三档对照" : "两档（默认）"}
                </button>)}
              </div>
              {!busy && tripleUnavailable && <small>{tripleUnavailable}</small>}
            </div>}
            {!range.wide && (preview && !unsupported ? <SweepPreview plan={preview} /> :
              !smallError && <p>小行程双侧往返 ±0.12 rad，速度 0.08 和 0.16 rad/s，约 16.7 秒。无避障规划。</p>)}
            {!autoReason && smallError && <small id="id-sweep-error" className="id-warning" role="status">
              {small?.suggestMiddle && capture.positions && `J${axis + 1} 当前 ${fmt(capture.positions[axis])} rad，`}{smallError}
            </small>}
            {!autoReason && (small?.suggestMiddle || unsupported || range.outside) &&
              <small className="id-warning">可选「Motion → 姿态库 → 关节中点」。该姿态会移动六轴，需另行核对净空并手动执行。</small>}
            <label><input type="checkbox" checked={armed} disabled={!canArm}
              onChange={e => confirmSweep(e.target.checked ? { plan: small?.plan } : undefined)} />已核对轴号与行程，工作区无障碍，机械臂有保护，急停可用</label>
            <button disabled={!armed} aria-describedby={!autoReason && smallError ? "id-sweep-error" : "id-sweep-reason"}
              onClick={startSweep}>启动 J{axis + 1} 自动往返</button>
            <small id="id-sweep-reason">{sweep ? "任务 " + progress.id :
              progress ? "请先结束只读采样" : fileTask ? "请等待文件操作结束" :
              (!connected ? "连接后可核验受管 MIT 轨迹模式" : autoReason) || (smallError ? "当前无法启动，请核对行程" : !range.canArm ? "请先核验并确认大行程" : armed ? "已确认本次运动，切换关节需重新确认" : "请核对行程并勾选安全确认")}</small>
          </div>}
          {connected && files}
        </section>
        <section className="id-card id-chart" data-pairs={showPairs}>
          <div className="id-row"><h2>{previous && !progress && dataset && "上一次 · "}J{axis + 1} · {gravity ? "静态重力" : "库仑与黏性摩擦"}</h2>
            {progress ? <small>本轮反馈 · 最近 6 s</small> : <span className="id-legend">● 实测
              {fit && !fit.error && <em>　━ 拟合</em>}</span>}</div>
          {gravity && axes}
          {progress ? <IdentificationLivePlot samples={progress.recent} axis={axis} kind={kind} /> : <>
            {fit?.pairing && <FrictionDiagnostics fit={fit} />}
            {otherFit >= 0 && !previous && <button disabled={busy} onClick={() => setAxis(otherFit)}>查看已拟合的 J{otherFit + 1}</button>}
            {otherMeasured >= 0 && !previous && <button disabled={busy} onClick={() => setAxis(otherMeasured)}>查看 J{otherMeasured + 1} 的实测配对</button>}
            <IdentificationPlot fit={fit} kind={kind} />
            <div className="id-summary">
              {fit && !fit.error ? <>
                <span>{gravity ? "比例" : "黏性"} <b>{fmt(fit.slope)}</b>{gravity ? "" : " N·m·s/rad"}</span>
                <span>{gravity ? "偏置" : "库仑"} <b>{fmt(fit.intercept)}</b> N·m</span>
                <span>RMSE <b>{fmt(fit.rmse)}</b> N·m</span>
                <span>{fit.count} {gravity ? "个姿态" : "对"} · 未采用 {fit.rejected} 帧</span>
              </> : <span>{gravity ? "实测力矩 = 比例 × 模型力矩 + 偏置" : "力矩半差 =（正向实测力矩 − 反向实测力矩）÷ 2"}</span>}
            </div>
            {gravity && fit?.error && fit.count > 0 && <p className="id-warning">{fit.error}</p>}
          </>}
        </section>
        <section className="id-card id-results">
          <div className="id-row"><h2>{dataset && (progress || previous) ? "上一次逐轴结果" : "逐轴结果"}　{valid} / 6 轴已拟合</h2>
            <small>{dataset?.label || "暂无数据"}</small>
            <button disabled={busy || !valid} onClick={() => save(true)}>{fileTask === "report" ? "导出中…" : "导出参数报告"}</button>
          </div>
          {dataset && !valid && !progress && <p className="id-warning">暂无可导出的参数。可先导出样本，按下表核对各轴原因。</p>}
          <div className="id-scroll"><table>
            <thead><tr><th>关节</th><th>{gravity ? "姿态" : "配对"}</th>
              <th>跨度 ({gravity ? "N·m" : "rad/s"})</th>
              <th>{gravity ? "比例" : "黏性 (N·m·s/rad)"}</th><th>{gravity ? "偏置" : "库仑"} (N·m)</th>
              <th>RMSE (N·m)</th><th>判定</th></tr></thead>
            <tbody>{ARM_JOINT_NAMES.map((joint, i) => {
              const row = fits?.[i];
              return <tr key={joint} aria-current={i === axis}>
                <th scope="row">J{i+1}</th><td>{row?.count ?? "—"}</td><td>{fmt(row?.span)}</td>
                <td>{fmt(row?.slope)}</td><td>{fmt(row?.intercept)}</td><td>{fmt(row?.rmse)}</td>
                <td className={row?.error || weakViscousSignal(row) ? "id-warning" : row ? "id-good" : ""}>
                  {row?.error || (weakViscousSignal(row) ? "黏性待复核" : row ? "已拟合" : "待采样")}
                </td>
              </tr>;
            })}</tbody>
          </table></div>
          <details><summary>如何应用到运行时补偿</summary>
            <p>只使用在线实测报告。导出后将报告放在 Jetson，在已加载工作区的终端中预览所选轴。确认载荷、支撑、轴号和参数后再显式应用。默认不会写入任何控制器。</p>
            <code>ros2 run microros_stm32h723_bridge apply_identification.py --report {kind}-report.json --joints joint{axis+1}</code>
          </details>
        </section>
      </div>}
    </div>
  </main>;
}

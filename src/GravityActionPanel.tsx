import { TABLE_LIVE_MM, TABLE_PLAN_MM, type TablePreview as TablePreviewData } from "./gravityTableLogic";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActionButton } from "./ActionButton";
import { TerminalLink } from "./TerminalLink";
import { operationFailureSummary, useTerminalMessage } from "./terminalLogLogic";
import type { BridgeClient } from "./bridge";
import { saveIdentificationFile } from "./identificationDataLogic";
import { armLimits, gravityStandardPoses, gravityStart, matchesGravityStart } from "./identificationRangeLogic";
import { useIdentificationRange } from "./IdentificationRange";
import { useGravityAction } from "./useGravityAction";
import {
  GRAVITY_EFFORT_LIMITS, MAX_GRAVITY_EFFORT_NM, GRAVITY_ID_ACTION, JOINT_BIT_LABELS, PHASE_NAMES, PHASE_DONE, PHASE_HOLD_SETTLE, PHASE_CAPTURING, PHASE_WRITING,
  defaultGravityIdGoalForm, faultCodeLabel, gravityActionReport, gravityGoalError, gravityReviewLines, gravityRunInfo, phaseLabel,
  type GravityIdGoalForm, type GravityIdResult,
} from "./gravityIdentificationLogic";
import "./gravityAction.css";

const STATUS = {
  offline: "未连接", checking: "正在核验任务", unavailable: "无法确认任务状态", ready: "等待启动",
  submitting: "等待受理", executing: "执行中", canceling: "中止已受理，等待任务结束", awaiting_stop: "等待固件停稳",
  uncertain: "任务状态未确认", succeeded: "拟合成功", failed: "辨识失败", canceled: "已取消",
};

function format(value?: number) {
  return value === undefined ? "—" : value.toFixed(4);
}

// The controller sends a summary followed by up to six joint measurements.
function poseDetails(message: string) {
  return message.split(/\r?\n/, 7).filter(line => line.trim()).map(operationFailureSummary).join("\n");
}

function Result({ result, mask, poses, managed }: {
  result: GravityIdResult; mask?: number; poses?: number; managed: boolean;
}) {
  const run = gravityRunInfo(result);
  const reviews = gravityReviewLines(result.message);
  const detail = result.message.split(/\r?\n/).filter(line => !reviews.includes(line)).join("\n");
  const summary = result.success && managed &&
    /^fitted (\d+) joints; rejected joint-pose samples: (\d+)$/.exec(detail);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveStatus, setSaveStatus] = useState("");
  useTerminalMessage("Gravity", saveStatus);
  async function save() {
    if (!mask || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveStatus("");
    try {
      const report = gravityActionReport(result, mask, poses);
      if (await saveIdentificationFile("gravity-action.json", JSON.stringify(report, null, 2))) {
        setSaveStatus("已导出拟合结果");
      } else setSaveStatus("已取消导出");
    } catch (reason) {
      setSaveStatus("导出失败，" + String(reason));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  return <section className="ga-card">
    <div className="ga-row">
      <h3>{result.success ? "拟合结果" : "任务结果"}</h3>
      {result.success && <ActionButton type="button" onClick={() => void save()} disabled={!mask || saving}>
        {saving ? "导出中…" : "导出 JSON"}
      </ActionButton>}
    </div>
    {saveStatus && <small role="status">{operationFailureSummary(saveStatus)}</small>}
    {result.message.includes("hot_reload deferred") && <p className="ga-warning">远端未确认补偿生效</p>}
    {result.success && managed && <p>结果尚未应用，请导出并复核。
      {summary && `已拟合 ${summary[1]} 个关节，剔除 ${summary[2]} 个关节姿态样本。`}</p>}
    {run && <small>{run.drive} · {run.range === "wide" ? "大行程" : "小行程"} · {run.profile === 6 ?
      "J1、J3 允许 0.055 rad，其余轴 0.030 rad" : "六轴偏差上限 0.030 rad"}</small>}
    {reviews.length > 0 && <p className="ga-warning ga-detail" role="note" aria-label="待复核姿态">{reviews.join("\n")}<br />采用结果前，请排查外部接触、卡滞和异常力矩波动。</p>}
    {detail && !summary && <p className={result.success && !result.message.includes("hot_reload deferred") ? "" : "ga-warning ga-detail"}>
      {managed && !result.success ? poseDetails(detail) : operationFailureSummary(detail)}
    </p>}
    {result.success && <>
      <div className="ga-row"><span>总 RMSE</span><strong>{format(result.rmseTotal)} N·m</strong></div>
      {!mask && <p className="ga-warning">无法核实原任务的拟合关节，已隐藏参数并禁止导出。</p>}
      {!!mask && <div className="ga-table">
        <table aria-label="重力拟合参数">
          <thead><tr><th>关节</th><th>比例</th><th>偏置 · N·m</th><th>RMSE · N·m</th></tr></thead>
          <tbody>{JOINT_BIT_LABELS.map((name, j) => <tr key={name}>
            <th scope="row">{name}</th>
            {mask & (1 << j) ? <>
              <td>{format(result.gravityScales[j])}</td>
              <td>{format(result.torqueBiasesNm[j])}</td>
              <td>{format(result.rmsePerJoint[j])}</td>
            </> : <td colSpan={3}>未拟合</td>}
          </tr>)}</tbody>
        </table>
      </div>}
      {result.yamlPath && <div><small>远端 YAML</small><p>{result.yamlPath}</p></div>}
    </>}
  </section>;
}

const standardPoses = gravityStandardPoses();
const floorMm = (mm: number) => (Math.floor(mm * 10) / 10).toFixed(1);

function TablePreview({ plan }: { plan?: TablePreviewData }) {
  const rows = plan?.segments ?? [];
  return <div className="ga-admission">
    <strong>桌面净空 · B601 V2</strong>
    <small>桌面与 base_link 齐平（z = 0）。每段检查全臂及两指全行程，规划检查点至少 {TABLE_PLAN_MM} mm，实测低于 {TABLE_LIVE_MM} mm 中止。</small>
    {!!rows.length && <details>
      <summary>夹爪包络最低 {floorMm(Math.min(...rows.map(h => h.gripperMm)))} mm · 查看 12 段</summary>
      <div className="ga-table"><table aria-label="各段桌面净空">
        <thead><tr><th>路径</th><th>活动件最低</th><th>夹爪最低</th></tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i} className={row.mm < TABLE_PLAN_MM ? "ga-warning" : undefined}>
          <th scope="row">{i || "起点"} → {i + 1}</th><td>{floorMm(row.mm)} mm</td><td>{floorMm(row.gripperMm)} mm</td>
        </tr>)}</tbody>
      </table></div>
      <small>数值为规划检查点的模型包络下界，固定底座除外。Jetson 在每段前从实测位置重新计算。</small>
    </details>}
    {plan?.issue && <small role="alert" className="ga-warning">{plan.issue}</small>}
    <small>两个相机安装点各预留半径 80 mm。线缆、外接工具、工件、凸起和自碰撞须另行核对。</small>
  </div>;
}

function StandardPath({ positions }: { positions?: number[] }) {
  return <section className="ga-card ga-path">
    <div className="ga-row"><h3>小行程 · 12 个目标姿态</h3><small>关节位置 · rad</small></div>
    <p>从实测起点依次换姿，按序到第 12 姿。请核对整条路径，含起点到第 1 姿。</p>
    <div className="ga-table"><table aria-label="小行程重力姿态">
      <thead><tr><th>序号</th>{JOINT_BIT_LABELS.map(name => <th key={name}>{name}</th>)}</tr></thead>
      <tbody>{[positions, ...standardPoses].map((row, i) => <tr key={i}>
        <th scope="row">{i || "起点"}</th>
        {JOINT_BIT_LABELS.map((name, j) => <td key={name}>{format(row?.[j])}</td>)}
      </tr>)}</tbody>
    </table></div>
  </section>;
}

export function GravityActionPanel({
  bridge, connected = true, connectionKey, startBlocked = "", urdf = "", positions, inMotion,
  wideSupported, latestStationaryPositions, onSessionActiveChange, onAvailabilityChange,
  managed = false, presetKey, modeIssue = "", onControl, posVel = false, driveIdentity, motorSpeedLimit,
}: {
  bridge: BridgeClient;
  connected?: boolean;
  connectionKey?: string;
  startBlocked?: string;
  managed?: boolean;
  posVel?: boolean;
  driveIdentity?: string;
  motorSpeedLimit?: number;
  presetKey?: string;
  modeIssue?: string;
  onControl?(): void;
  urdf?: string;
  positions?: number[];
  inMotion?: boolean;
  wideSupported?: boolean;
  latestStationaryPositions?(): number[] | undefined;
  onSessionActiveChange?(active: boolean): void;
  onAvailabilityChange?(available: boolean): void;
}) {
  const [settings, setForm] = useState(defaultGravityIdGoalForm);
  const form = managed ? { ...settings, writeYaml: false, hotReload: false, outputYamlPath: "", lockGripper: true } : settings;
  const [origin, setOrigin] = useState<string>();
  const [measured, setMeasured] = useState(false);
  const [confirmedSession, confirmSession] = useState<string>();
  const drive = posVel ? "POS_VEL" : "MIT";
  const resultView = useRef<HTMLDivElement>(null);
  const arrivalView = useRef<HTMLParagraphElement>(null);
  const [refusal, refuse] = useState("");
  const limits = useMemo(() => managed ? armLimits(urdf) : undefined, [managed, urdf]);
  const pathIssue = !managed ? (inMotion ? "请等待六轴停稳" : "") : modeIssue || limits?.error ||
    (!positions || !gravityStart(positions) ? "等待新鲜的六轴实测起点" : inMotion ? "请等待六轴停稳" :
      limits?.ranges.some(({ axis, lower, upper }) => positions[axis] < lower || positions[axis] > upper)
        ? "实测起点超出 URDF 限位，请核对模型" : "");
  const standardIssue = limits?.ranges.some(({ axis, lower, upper }) =>
    standardPoses.some(p => p[axis] < lower || p[axis] > upper)) ? "标准路径超出 URDF 限位，请核对模型" : "";
  const { state, armed, setArmed, start, abort, query, available, canQuery, canAbort } =
    useGravityAction(bridge, connected, startBlocked, connectionKey, wideSupported);
  const { status, pending, feedback, capture, result, error, mask } = state;
  const running = Boolean(state.id);
  const taskId = state.id ?? state.resultId;
  const wrongRobot = running && connected && state.connectionKey !== connectionKey;
  const online = connected && !wrongRobot && status !== "offline";
  const parameterIssue = gravityGoalError(form, wideSupported);
  const issue = (posVel ? parameterIssue.replace(/前馈力矩|前馈/, "模型力矩检查") : parameterIssue) ||
    (posVel && (!managed || !driveIdentity || !Number.isFinite(motorSpeedLimit) || !(motorSpeedLimit! > 0)) ?
      "等待专用 POS_VEL 会话与电机速度上限核验" :
      posVel && form.maxVelocityRadS > motorSpeedLimit! ? "换姿速度不能超过已核验的电机速度上限" : "") ||
    (managed && form.maxVelocityRadS > .15 ? "受管换姿速度不能超过 0.15 rad/s" :
      managed && form.captureWindowS < .1 ? "受管采样时长至少 0.1 秒" : "");
  const validEffort = form.maxEffortNm > 0 && form.maxEffortNm <= MAX_GRAVITY_EFFORT_NM &&
    (form.maxEffortNm <= 10 || wideSupported);
  const range = useIdentificationRange({
    urdf, positions, inMotion, managedHard: limits?.ranges, connected, supported: wideSupported, running, velocity: form.maxVelocityRadS,
    blocked: !available || !!issue || !!startBlocked || !!pathIssue, standardBlocked: !!standardIssue, disarm: () => setArmed(false),
  });
  const offerMeasured = managed && !posVel && !range.wide && !!driveIdentity;
  const session = JSON.stringify([presetKey, driveIdentity, motorSpeedLimit, drive, measured, range.wide]);
  const canArm = range.canArm && (!measured || offerMeasured);
  useEffect(() => { setMeasured(false); }, [bridge, connectionKey, presetKey, offerMeasured, connected]);
  useEffect(() => { if (!running) setMeasured(false); }, [running]);
  const warning = pathIssue || (!range.wide && standardIssue) || refusal;
  useEffect(() => {
    range.clear();
    setOrigin(undefined);
    refuse("");
  }, [bridge, connectionKey, presetKey, managed, startBlocked]);
  useEffect(() => {
    if (armed && managed && !matchesGravityStart(origin, positions)) {
      range.clear();
      refuse("起点已变化，请在六轴停稳后重新核对行程。");
    }
  }, [positions, managed, origin, armed]);
  function arm(checked: boolean) {
    refuse("");
    const actual = checked ? latestStationaryPositions?.() : undefined;
    const start = gravityStart(actual);
    const problem = checked && range.gravityStartIssue(actual);
    if (checked && (problem || (managed && !matchesGravityStart(start, positions)))) {
      refuse(problem || "无法确认实测起点，请等待六轴停稳并重新预览。");
      range.clear();
      return;
    }
    setOrigin(start);
    confirmSession(checked ? session : undefined);
    setArmed(checked);
  }
  function submit() {
    if (!canArm || !armed || confirmedSession !== session) return;
    const actual = latestStationaryPositions?.();
    if (managed && (!origin || !matchesGravityStart(origin, actual))) {
      range.clear();
      refuse("本次未发送。起点变化超过 0.003 rad 或反馈已失效，请重新确认。");
      return;
    }
    range.submit(preview => void start(form, preview, managed ? origin : undefined, posVel || measured ? {
      gravity_route: posVel ? "managed_pos_vel_v1" : "managed_mit_measured_v1",
      gravity_drive_identity: driveIdentity ?? "",
    } : undefined), actual);
  }
  const headline = wrongRobot ? "机器人不匹配，停止未确认" : !online && running ? "连接中断，停止未确认" :
    pending === "cancel" ? "正在请求中止" : STATUS[status];
  const hint = !online ? (running ? "请重连原配置，按任务编号核验。" : "连接后自动核验任务状态。") :
    pending === "query" ? "正在读取远端任务状态…" :
    pending === "cancel" ? "正在等待中止回执，请勿重复操作。" :
    status === "unavailable" ? "请点击「核验任务」重试。" :
    status === "uncertain" ? "请核验原任务，仍可请求中止。" :
    status === "awaiting_stop" || status === "canceling" ? "停稳尚未确认，可核验原任务。" :
    status === "submitting" ? "如需停止，现在即可请求中止。" : "";
  const phase = feedback?.phase;
  const showProgress = managed && running && online && status === "executing" && pending !== "cancel";
  const arrival = showProgress &&
    feedback?.phase === PHASE_HOLD_SETTLE && feedback.message ? poseDetails(feedback.message) : "";
  const review = showProgress && feedback?.phase === PHASE_CAPTURING &&
    feedback.message ? gravityReviewLines(feedback.message).join("\n") : "";
  const total = feedback?.poseCount ?? 0;
  const pose = feedback && total ? Math.min(total, feedback.poseIndex + 1) : 0;
  const fault = result?.faultCode ?? feedback?.faultCode;
  const rmse = result?.success ? result.rmseTotal :
    phase === PHASE_WRITING || phase === PHASE_DONE ? feedback?.rmseRunning : undefined;

  useEffect(() => { onAvailabilityChange?.(available); }, [available, onAvailabilityChange]);
  useEffect(() => () => onAvailabilityChange?.(false), [onAvailabilityChange]);
  useEffect(() => { onSessionActiveChange?.(running); }, [running, onSessionActiveChange]);
  useEffect(() => () => onSessionActiveChange?.(false), [onSessionActiveChange]);
  useTerminalMessage("Gravity", feedback?.message, undefined, taskId);
  useTerminalMessage("Gravity", result?.message, result && !result.success ? "error" : result?.message.includes("hot_reload deferred") ? "warn" : undefined, taskId);
  useTerminalMessage("Gravity", error, "error", taskId);
  useTerminalMessage("Gravity", running ? headline : "", "info", state.id);

  function update(change: Partial<GravityIdGoalForm>) {
    range.clear();
    setForm(previous => ({ ...previous, ...change }));
  }

  function numeric(field: "settleTimeS" | "captureWindowS" | "maxEffortNm" | "maxVelocityRadS" | "commandTimeoutMs",
    title: string, step: number) {
    const wideSpeed = field === "maxVelocityRadS" && (range.wide || managed);
    return <label>{title}
      <input type="number" step={wideSpeed ? .001 : step} min={wideSpeed ? .001 : 0}
        max={wideSpeed ? .15 : field === "maxEffortNm" ? MAX_GRAVITY_EFFORT_NM : field === "settleTimeS" || field === "captureWindowS" ? 60 : undefined}
        value={Number.isFinite(form[field]) ? form[field] : ""}
        onChange={e => update({ [field]: e.target.valueAsNumber })} />
    </label>;
  }

  return <div className="gravity-action">
    <div className="ga-bar">
      <div>
        <strong role="status" className={!online || error || status === "failed" || arrival || review ? "ga-warning" : undefined}>
          {arrival ? "等待到位，暂不采样" : review ? "采样中，有姿态待复核" : headline}
        </strong>
        {review && <small className="ga-warning">{review}</small>}
        {hint && <small>{hint}</small>}
        {taskId && <small>{running && range.wide && "大行程 · "}任务 {taskId}</small>}
      </div>
      <div className="ga-buttons">
        {arrival && <ActionButton type="button" onClick={() => arrivalView.current?.scrollIntoView({ block: "center" })}>
          查看到位偏差
        </ActionButton>}
        {result && <ActionButton type="button" onClick={() => resultView.current?.scrollIntoView({ block: "start" })}>
          {result.success ? "查看拟合结果" : "查看任务结果"}
        </ActionButton>}
        {(running || status === "unavailable" || status === "checking") && <ActionButton type="button"
          disabled={!canQuery} aria-busy={pending === "query"} onClick={() => void query()}>
          {pending === "query" ? "核验中…" : "核验任务"}</ActionButton>}
        <ActionButton type="button" className="danger" disabled={!canAbort} aria-busy={pending === "cancel"}
          onClick={() => void abort()}>{pending === "cancel" ? "发送中…" : "中止辨识"}</ActionButton>
      </div>
    </div>
    {managed && !running && <div className="ga-route" data-blocked={!!modeIssue}>
      <div><strong>重力辨识 · {drive}</strong>
        <p>{modeIssue || "专用控制器已就绪。核对路径并确认后才会运动，拟合结果需手动应用。"}</p></div>
      {modeIssue && onControl && <ActionButton onClick={onControl}>打开控制模式</ActionButton>}
    </div>}
    {error && <p role="alert" className="ga-warning">{operationFailureSummary(error)}</p>}
    <div className="ga-grid">
      <section className="ga-card">
        <div className="ga-row"><h3>全臂自动换姿</h3><small>{managed ? "专用 JTC · " + drive : GRAVITY_ID_ACTION}</small></div>
        {state.restored && <p className="ga-warning">已恢复任务。表单保留本地设置，原任务参数以远端为准。</p>}
        <fieldset disabled={running} className="ga-form">
          <legend>选择拟合关节</legend>
          <div className="ga-axes">
            {JOINT_BIT_LABELS.map((name, j) => <label key={name} className="ga-check">
              <input type="checkbox" checked={Boolean(form.jointMask & (1 << j))}
                onChange={() => update({ jointMask: form.jointMask ^ (1 << j) })} />
              {name}
            </label>)}
          </div>
          <small>全部六轴都可能运动。J1、J6 的重力变化通常不足，任一勾选轴跨度不足将导致整次拟合失败。</small>
          <div className="ga-params">
            {numeric("settleTimeS", "静稳时间 · s", 0.1)}
            {numeric("captureWindowS", "单姿态采样 · s", 0.1)}
            {numeric("maxEffortNm", posVel ? "模型检查上限 · N·m" : "前馈上限 · N·m", 0.1)}
            {numeric("maxVelocityRadS", "换姿速度 · rad/s", 0.01)}
          </div>
          {posVel ? <>
            <small>电机速度上限 {Number.isFinite(motorSpeedLimit) ? motorSpeedLimit + " rad/s" : "待核验"}。七轴位置环保持，只读取下位机反馈力矩。</small>
            <small className="ga-warning">模型力矩仅用于路径和实测姿态检查。该值不限制电机实际输出，任务不发送前馈力矩。关节反馈不含温度，请另行监测电机温升。</small>
          </> : <>
          <div className="ga-effort" role="group" aria-label="各轴前馈上限（N·m）">
            <span>关节</span><span>MIT 编码上限</span><span>前馈输出上限</span>
            {GRAVITY_EFFORT_LIMITS.map(({ joints, encoded, output }) => <div key={joints}>
              <span>{joints}</span><span>{encoded} N·m</span>
              <strong>{validEffort ? Math.min(form.maxEffortNm, output) + " N·m" : "—"}</strong>
            </div>)}
          </div>
          <small>前馈输出取任务值与逐轴保护限值（24.3 / 6.3 N·m）中的较小值。节点可进一步收紧，电机 PD 输出另计。</small>
          </>}
          {managed ? <small>夹爪保持原位。每姿至少 5 帧独立反馈，建议采样 ≥0.25 s。拟合成功后可导出 JSON，不写入或热加载。</small> : <>
          <label className="ga-check"><input type="checkbox" checked={form.lockGripper}
            onChange={e => update({ lockGripper: e.target.checked })} />保持夹爪启动时的原始位置</label>
          {!form.lockGripper && <small className="ga-warning">关闭保持只清零夹爪控制字段，七轴指令仍可能使能夹爪。</small>}
          <small>新节点要求每姿态至少 5 帧独立反馈，建议采样 ≥0.25 s。旧版节点可能将夹爪目标置零，请先升级。</small>
          <details>
            <summary>远端保存、热加载与主机超时</summary>
            <div className="ga-form">
              <label className="ga-check"><input type="checkbox" checked={form.writeYaml}
                onChange={e => update({ writeYaml: e.target.checked })} />写入 Jetson YAML，覆盖同名文件</label>
              {form.writeYaml && <label>远端 YAML 路径
                <input type="text" placeholder="留空使用节点默认路径" value={form.outputYamlPath}
                  onChange={e => update({ outputYamlPath: e.target.value })} />
              </label>}
              <label className="ga-check"><input type="checkbox" checked={form.hotReload}
                onChange={e => update({ hotReload: e.target.checked })} />拟合成功后请求热加载已选轴</label>
              {numeric("commandTimeoutMs", "主机超时参数 · ms", 1)}
              <small>仅传给远端节点，不改变固件超时。</small>
            </div>
          </details>
          {(form.writeYaml || form.hotReload) && <p className="ga-warning">
            {form.writeYaml && "将写入远端 YAML，未拟合轴使用节点先验值。"}{form.hotReload && "将请求更新已选轴的运行时补偿。热加载失败时请检查返回消息。"}
          </p>}
          </>}
        </fieldset>
        {!state.restored && range.picker}
        {!running && !state.restored && <TablePreview plan={range.clearance} />}
        {managed ? <>
          {!state.restored && <div className="ga-admission">
            {offerMeasured && <label className="ga-check">
              <input type="checkbox" checked={measured} disabled={running} aria-label="放宽 J1、J3 到位容差"
                onChange={event => { range.clear(); setOrigin(undefined); setMeasured(event.target.checked); }} />
              允许 J1、J3 停在目标 ±0.055 rad 内
            </label>}
            <small>{measured && offerMeasured ? "其余四轴仍限 ±0.030 rad。J1、J3 超过 ±0.030 rad 的采样姿态将标记待复核。" :
              "六轴到位容差均不超过 ±0.030 rad。"}按同一帧实测角度计算模型重力矩，与反馈力矩配对拟合。</small>
            <small>停稳条件保持不变。六轴速度绝对值 ≤ 0.020 rad/s，静稳和采样期间位置漂移 ≤ 0.010 rad。</small>
          </div>}
          {!running && positions && <p>实测起点（rad） · {positions.map(format).join(" / ")}</p>}
          <p className="ga-warning">六轴换姿，无避障规划。发生接触请中止，整批数据不得用于标定。</p>
          {!running && !modeIssue && warning && <p role="alert" className="ga-warning">{warning}</p>}
        </> : <p className="ga-warning">确认指令通道独占，七轴均为 MIT，已核验 DISABLE 和零使能。请支撑机械臂并清空运动范围。12 个姿态之间无避障规划。发生接触请中止，整批数据不得用于标定。</p>}
        {!managed && !running && !startBlocked && warning && <p role="alert" className="ga-warning">{warning}</p>}
        {startBlocked && !running && <p className="ga-warning">{startBlocked}</p>}
        {issue && <p role="alert" className="ga-warning">{issue}</p>}
        <label className="ga-check"><input type="checkbox" aria-label="安全确认" disabled={!canArm} checked={armed}
          onChange={e => arm(e.target.checked)} />{managed ? "已核对桌面高度、起点和 12 个姿态，全程有人看护，急停可用，允许六轴运动" : "我已逐项核实，现场急停就绪，允许全臂运动"}</label>
        <ActionButton type="button" className="primary" disabled={!canArm || !armed || confirmedSession !== session} aria-busy={status === "submitting"}
          onClick={submit}>启动自动辨识</ActionButton>
      </section>
      <div className="ga-monitor">
        <section className="ga-card">
          <div className="ga-row"><h3>执行进度</h3><TerminalLink source="Gravity">查看操作日志</TerminalLink></div>
          <div className="ga-row">
            <strong>{phase !== undefined ? "最近反馈 · " + PHASE_NAMES[phase] : running && online ? "等待动作反馈" : "暂无动作反馈"}</strong>
            {phase !== undefined && <small>{phaseLabel(phase)}</small>}
            <span>姿态 {pose ? pose + "/" + total : "—"}</span>
          </div>
          <progress aria-label="姿态进度" max={total || 1} value={pose} />
          {arrival && <p className="ga-warning ga-detail" ref={arrivalView} role="note" aria-label="到位偏差">{arrival}</p>}
          {running && <small>本次拟合关节 · {mask
            ? JOINT_BIT_LABELS.filter((_, j) => mask & (1 << j)).join("、") : "待核验"}</small>}
          <div className="ga-row">
            <span>RMSE · {format(rmse)} N·m</span>
            <span className={fault ? "ga-warning" : ""}>{fault === undefined ? "故障码 · —" : faultCodeLabel(fault)}</span>
          </div>
          {managed ? <small>结束或中止后请等待实测停稳。正常情况下控制器保持当前姿态，不会自动回零或关闭输出。</small> :
          <small>结束或中止后请等待停稳确认。节点仅短时发送 HOLD，仍有输出。须预先安排指令交接或安全失能，停发指令超过 500 ms 且未失能会锁存故障 11。</small>}
        </section>
        {result && <div className="ga-result" ref={resultView}>
          <Result result={result} mask={mask} poses={total} managed={managed} />
        </div>}
        {!range.wide && !running && !state.restored && <StandardPath positions={positions} />}
        <section className="ga-card">
          <div className="ga-row"><h3>最近采样 · N·m</h3><small>{capture ? "姿态 " + (capture.poseIndex + 1) : running && online ? "等待采样" : "暂无采样"}</small></div>
          <div className="ga-table">
            <table aria-label="最近一次采样力矩">
              <thead><tr><th>关节</th><th>实测</th><th>模型</th><th>残差</th></tr></thead>
              <tbody>{JOINT_BIT_LABELS.map((name, j) => <tr key={name}>
                <th scope="row">{name}</th>
                <td>{format(capture?.measuredEffortNm[j])}</td><td>{format(capture?.modelEffortNm[j])}</td>
                <td>{format(capture?.residualNm[j])}</td>
              </tr>)}</tbody>
            </table>
          </div>
          {managed ? <small>由 gravity_identification_controller 逐姿采样，专用 JTC 负责换姿。只使用实测反馈拟合。</small> : <>
          <small>静置采样使用 TRACK 与重力前馈。主动 HOLD 仅在指令有效时可用前馈，超时清零。TRACK 超时约 100 ms 转 HOLD。</small>
          <details>
            <summary>Jetson 启动条件</summary>
            <p>小行程使用 FULL_ARM_GRAVITY，大行程需要支持 URDF_90 的节点，拒绝 PAYLOAD_SUBMODE。采用 state_only:=true，确保其他控制器不会写入指令。需有新鲜的 JointState、HardwareStatus 和 MotorControlStatus，且无 V2 控制租约。两路状态均须反馈 DISABLE、相同的非零序号，且驱动已核验关闭。辨识不会切换驱动模式。</p>
            <code>ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py state_only:=true</code>
            <code>ros2 launch microros_stm32h723_bridge gravity_identification.launch.py</code>
          </details>
          </>}
        </section>
      </div>
    </div>
  </div>;
}

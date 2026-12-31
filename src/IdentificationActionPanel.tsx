import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { StartEvidence } from "./IdentificationDiagnostics";
import type { StartMonitor, StartDiagnosis } from "./identificationStartLogic";
import type { BridgeClient } from "./bridge";
import type { RosControlStatus, TrajectoryDriveStatus } from "./types";
import type { IdentificationKind as Kind } from "./identificationDataLogic";
import {
  canSuggestMeasured,
  checkLocalPath,
  defaults,
  driveIssue,
  matchesStart,
  samplingChoice,
  selectSampling,
  settingsIssue,
  stageGroups,
  stages,
  titles,
  transitionCap,
  type Feedback,
  type GravitySettings,
  type IdentificationSettings,
  type Plan,
  type Stage,
} from "./identificationActionLogic";
import { fmt, IdentificationReport } from "./IdentificationReport";
import { useIdentificationAction } from "./useIdentificationAction";
import { useTerminalMessage } from "./terminalLogLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import "./identificationAction.css";

type Props = {
  taskBar: HTMLElement | null;
  bridge: BridgeClient;
  kind: Kind;
  connected: boolean;
  connectionKey?: string;
  topic: string;
  urdf: string;
  liveBlocked: string;
  actionVersion?: number;
  trajectoryDrive?: TrajectoryDriveStatus;
  controllers?: RosControlStatus | null;
  hardwareMode?: number;
  latest: () => number[] | undefined;
  positions?: number[];
  waiting: string;
  stationary: () => number[] | undefined;
  monitor: StartMonitor;
  diagnosis?: StartDiagnosis;
  readOnly: boolean;
  onControl?(): void;
  onBusy(busy: boolean): void;
  onActivity(kind: Kind): void;
};
const axes = [1, 2, 3, 4, 5, 6];
const duration = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} 分 ${Math.floor(s % 60)} 秒` : `${Math.ceil(s)} 秒`);
const samplingOptions = [
  ["strict", "严格到位", "六轴均为 0.030 rad"],
  ["relax_j13", "J1、J3 放宽", "J1、J3 为 0.055 rad，其余轴 0.030 rad"],
  ["measured_j123", "按实测姿态采样", "J1 0.055、J2 0.040、J3 0.065 rad，其余轴 0.030 rad"],
] as const;

const posVelSamplingOptions = [
  ["strict", "严格到位", "六轴容差 0.030 rad，时长可自定"],
  ["pos_vel_plateau", "连续短窗", "观察 2 s · 静稳 0.30 s · 采样 0.20 s"],
] as const;

function Sampling({ value, update }: { value: GravitySettings; update: (next: GravitySettings) => void }) {
  const name = useId();
  const choice = samplingChoice(value);
  return (
    <fieldset className="ia-fields ia-sampling">
      <legend>{value.drive === "POS_VEL" ? "静稳与采样" : "到位判定"}</legend>
      {(value.drive === "POS_VEL" ? posVelSamplingOptions : samplingOptions).map(([id, label, limits]) => (
        <label className="ia-check" key={id}>
          <input type="radio" name={name} checked={choice === id} onChange={() => update(selectSampling(value, id))} />
          <span>
            {label}
            <small>{limits}</small>
          </span>
        </label>
      ))}
      {choice === "pos_vel_plateau" ? (
        <small>
          六轴位置误差和波动范围均须在 0.005 rad 内。静稳与采样速度不超过 0.02 rad/s，采样中断即失败。
          短窗对力矩波动更敏感，请先排除外力和接触。
        </small>
      ) : (
        choice !== "strict" && <small>偏差超过 0.030 rad 的关节会标记复核。请先排除外力和接触。</small>
      )}
    </fieldset>
  );
}

function Settings({
  speedLimit,
  value: c,
  update,
  disabled,
}: {
  speedLimit?: number;
  value: IdentificationSettings;
  update: (cfg: IdentificationSettings) => void;
  disabled: boolean;
}) {
  const gravity = "pose_count" in c;
  const cap = transitionCap(c.drive, speedLimit);
  const plateau = gravity && c.sampling_policy === "pos_vel_plateau";
  const number = (
    key: "speed" | "settle_s" | "window_s" | "timeout_ms" | "max_effort_nm",
    label: string,
    min: number,
    max: number,
  ) => {
    const v = key in c ? c[key as keyof typeof c] : 0;
    return (
      <label>
        {label}
        <input
          type="number"
          min={min}
          max={max}
          step="any"
          disabled={plateau && (key === "settle_s" || key === "window_s")}
          value={Number.isFinite(v) ? Number(v) : ""}
          onChange={(event) => update({ ...c, [key]: event.currentTarget.valueAsNumber })}
        />
      </label>
    );
  };
  return (
    <fieldset className="ia-fields ia-stack" disabled={disabled}>
      <legend>采集设置</legend>
      <div className="ia-toggle" role="group" aria-label="行程选择">
        {(["standard", "wide", ...(gravity ? [] : ["triple" as const])] as const).map((p) => (
          <button
            type="button"
            key={p}
            aria-pressed={p === c.profile}
            onClick={() => {
              if (!gravity) update({ ...c, profile: p });
              else if (p !== "triple") {
                const next = p === "wide" && c.drive === "MIT" ? selectSampling(c, "strict") : c;
                update({ ...next, profile: p });
              }
            }}
          >
            {p === "standard" ? "小行程" : p === "wide" ? "大行程" : "三档对照"}
          </button>
        ))}
      </div>
      {gravity ? (
        <>
          <div className="ia-toggle" role="group" aria-label="姿态数量">
            {([12, 24] as const).map((n) => (
              <button
                type="button"
                key={n}
                aria-pressed={c.pose_count === n}
                onClick={() => update({ ...c, pose_count: n })}
              >
                {n} 姿<small>{n === 12 ? "基础采集" : "增加覆盖"}</small>
              </button>
            ))}
          </div>
          <small>每姿独立停稳采样。24 姿保留前 12 姿，再增加 12 个不同构型。</small>
          <div className="ia-numbers">{number("speed", "换姿速度 rad/s", 0.001, cap || 1)}</div>
          <small>
            {cap ? "峰值上限 " + cap + " rad/s" : "等待会话速度上限"}。
            {c.drive === "POS_VEL" ? "受轨迹会话限速和加速度约束。" : "短行程还受加速度限制。"}
          </small>
          {c.drive === "POS_VEL" || c.profile === "standard" ? (
            <Sampling value={c} update={update} />
          ) : (
            <p>严格到位，六轴容差均为 0.030 rad。</p>
          )}
          <small>各策略均使用停稳后的实测角度与同帧反馈力矩，积分关闭。</small>
        </>
      ) : (
        <>
          <div className="ia-toggle" role="group" aria-label="测试关节">
            {axes.map((j) => (
              <button type="button" key={j} aria-pressed={j === c.axis} onClick={() => update({ ...c, axis: j })}>
                J{j}
              </button>
            ))}
          </div>
          <p>
            仅 J{c.axis} 往返，其他关节与夹爪保持。按正反向同位置配对，剔除过渡段。
            {c.profile === "triple"
              ? "三档速度根据起点与限位确定，请核对预览中的实际速度。"
              : "两档速度为 0.08 和 0.16 rad/s。"}
          </p>
        </>
      )}
      {c.profile === "wide" && (
        <p className="id-warning">大行程使用 URDF 中间 90% 与保护范围的交集。请逐段核对路径与障碍物。</p>
      )}
      <details>
        <summary>采样与保护参数</summary>
        <div className="ia-numbers">
          {gravity && number("settle_s", "静稳时间 s", 0.01, 60)}
          {gravity && number("window_s", "采样窗口 s", 0.1, 60)}
          {number("max_effort_nm", "模型力矩上限 N·m", 0.001, 28)}
          {number("timeout_ms", "反馈时限 ms", 1, 250)}
        </div>
        {gravity && (
          <>
            <small>参与回归的关节　J1 仅作诊断</small>
            <div className="ia-toggle" role="group" aria-label="回归关节">
              {axes.slice(1).map((j) => (
                <button
                  type="button"
                  key={j}
                  aria-pressed={!!(c.joint_mask & (1 << (j - 1)))}
                  onClick={() => update({ ...c, joint_mask: c.joint_mask ^ (1 << (j - 1)) })}
                >
                  J{j}
                </button>
              ))}
            </div>
          </>
        )}
        <small>
          {c.drive === "MIT" ? "前馈还受逐轴硬件上限约束。" : "POS_VEL 不下发力矩，模型上限无法限制位置环的实际输出。"}
        </small>
      </details>
    </fieldset>
  );
}

function Preview({ plan: p }: { plan: Plan }) {
  const segment = p.segments[0];
  const choice = "pose_count" in p.settings ? samplingChoice(p.settings) : undefined;
  const sampling = (p.drive === "POS_VEL" ? posVelSamplingOptions : samplingOptions).find(([id]) => id === choice);
  return (
    <div className="ia-stack ia-preview" aria-label="路径预览">
      <div className="id-row">
        <h3>路径预览</h3>
        <small>
          {p.scene === "move_group" ? "MoveIt 在线场景" : "MoveIt 本地模型"} · {p.drive}
        </small>
      </div>
      <div className="ia-figures">
        <div>
          <small>预计用时</small>
          <strong>{duration(p.duration_s)}</strong>
        </div>
        <div>
          <small>最小桌面净空</small>
          <strong>{fmt(p.clearance_mm, 1)} mm</strong>
        </div>
        <div>
          <small>峰值模型力矩</small>
          <strong>{fmt(p.peak_effort_nm, 2)} N·m</strong>
        </div>
        {p.kind === "gravity" ? (
          <div>
            <small>秩 / 条件数</small>
            <strong>
              {p.rank} / {fmt(p.condition, 2)}
            </strong>
          </div>
        ) : (
          <div>
            <small>测试轴 / 档位</small>
            <strong>
              J{"axis" in p.settings && p.settings.axis} / {segment.speeds?.length} 档
            </strong>
          </div>
        )}
      </div>
      {sampling && (
        <small>
          {"pose_count" in p.settings && <>换姿 {p.settings.speed} rad/s · </>}
          {sampling[1]} · {sampling[2]}
          {(p.tolerance_by_joint_rad || choice === "pos_vel_plateau") && "。每帧采样前复检碰撞，桌面净空至少 80 mm。"}
        </small>
      )}
      {p.kind === "friction" && (
        <small>
          采样时保留{p.gravity_source === "regressor" ? "已应用的重力回归模型" : "原始 URDF 重力模型"}
          ，仅暂停被测轴摩擦补偿。
        </small>
      )}
      {p.kind === "gravity" ? (
        <div className="id-scroll ia-preview-scroll">
          <table>
            <thead>
              <tr>
                <th>目标</th>
                {axes.map((j) => (
                  <th key={j}>J{j}</th>
                ))}
                <th>净空 mm</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>起点</th>
                {p.start.map((v, i) => (
                  <td key={i}>{fmt(v)}</td>
                ))}
                <td>—</td>
              </tr>
              {p.segments.map((s) => (
                <tr key={s.index}>
                  <th>第 {s.index} 姿</th>
                  {s.target.map((v, i) => (
                    <td key={i}>{fmt(v)}</td>
                  ))}
                  <td>{fmt(s.clearance_mm, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        "axis" in p.settings && (
          <div className="ia-path">
            <strong>起点 {fmt(p.start[p.settings.axis - 1], 4)} rad</strong>
            <span>范围 {segment.limits?.map((x) => fmt(x, 4)).join(" 至 ")} rad</span>
            <span>速度 {segment.speeds?.map((x) => fmt(x, 2)).join(" / ")} rad/s</span>
          </div>
        )
      )}
      <small>
        角度单位为 rad，夹爪保持 {fmt(p.gripper_m * 1000, 1)} mm。预览有效期最长 {p.valid_for_s}{" "}
        秒，起点改变须重新预览。
      </small>
      {p.scene === "local_moveit" && (
        <p className="id-warning">未接入在线场景。仅检查模型、自碰撞与固定工作台，无法识别新增障碍物。</p>
      )}
    </div>
  );
}

function NextStartEvidence({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        下次预览的起点诊断
      </button>
      {open && children}
    </>
  );
}

function Execution({
  kind,
  stage,
  feedback: f,
  lastPose,
  seen,
  success,
}: {
  kind: Kind;
  stage: Stage;
  feedback?: Feedback;
  lastPose?: { pose: number; count: number };
  seen: Stage[];
  success: boolean;
}) {
  const gravity = kind === "gravity";
  return (
    <div className="ia-stack">
      <div className="id-row">
        <h2>执行状态</h2>
        {gravity && lastPose && (
          <small>
            末次反馈 · 第 {lastPose.pose} / {lastPose.count} 姿
          </small>
        )}
        <span role="status" className="ia-status" data-stage={stage}>
          {stages[stage]}
        </span>
      </div>
      <ol className="ia-steps" aria-label="执行状态机">
        {stageGroups(kind).map((g, i) => (
          <li
            key={g.label}
            aria-current={g.stages.includes(stage) ? "step" : undefined}
            data-seen={success || seen.some((s) => g.stages.includes(s))}
          >
            <span>{i + 1}</span>
            {g.label}
          </li>
        ))}
      </ol>
      {f && (
        <>
          <div className="ia-figures">
            <div>
              <small>{gravity ? "姿态进度" : "测试关节"}</small>
              <strong>
                {gravity
                  ? `${f.pose_index + 1} / ${f.pose_count}`
                  : `J${f.axis} · ${f.band ? "第 " + f.band + " 档" : "过渡"}`}
              </strong>
            </div>
            <div>
              <small>{gravity ? "当前窗口 / 原始帧" : "候选帧 / 配对"}</small>
              <strong>
                {f.valid_frames} / {gravity ? f.raw_frames : f.pairs}
              </strong>
            </div>
            <div>
              <small>{gravity ? "已静稳" : "目标速度"}</small>
              <strong>{gravity ? fmt(f.quiet_s, 2) + " s" : fmt(f.target_speed, 2) + " rad/s"}</strong>
            </div>
            <div>
              <small>最小运行净空</small>
              <strong>{fmt(f.clearance_mm, 1)} mm</strong>
            </div>
          </div>
          {gravity && (
            <div className="ia-poses" aria-label="逐姿进度">
              {Array.from({ length: f.pose_count }, (_, i) => (
                <span key={i} data-past={i < f.pose_index} aria-current={i === f.pose_index ? "step" : undefined}>
                  {i + 1}
                </span>
              ))}
            </div>
          )}
          <div className="id-row">
            <h3>同帧实测 · {fmt(f.elapsed_s, 1)} s</h3>
            <small>关节角 rad　速度 rad/s　力矩 N·m</small>
          </div>
          <div className="id-scroll">
            <table className="ia-feedback">
              <thead>
                <tr>
                  <th>关节</th>
                  <th>{gravity ? "目标" : "参考"}</th>
                  <th>实测角</th>
                  <th>偏差</th>
                  <th>速度</th>
                  <th>反馈力矩</th>
                  <th>名义重力</th>
                  <th>差值</th>
                </tr>
              </thead>
              <tbody>
                {axes.map((j) => {
                  const i = j - 1,
                    target = (gravity ? f.target : f.reference)[i],
                    delta = Math.abs(target - f.position[i]);
                  return (
                    <tr key={i}>
                      <th>J{j}</th>
                      <td>{fmt(target, 4)}</td>
                      <td>{fmt(f.position[i], 4)}</td>
                      <td
                        className={
                          gravity &&
                          delta > 0.03 &&
                          ["WAIT_ARRIVAL", "SETTLING", "CAPTURING", "CHECK_SAMPLE"].includes(stage)
                            ? "id-warning"
                            : ""
                        }
                      >
                        {fmt(delta, 4)}
                      </td>
                      <td>{fmt(f.velocity[i])}</td>
                      <td>{fmt(f.measured_effort_nm[i])}</td>
                      <td>{fmt(f.model_effort_nm[i])}</td>
                      <td>{fmt(f.residual_nm[i])}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <small>
            累计{gravity ? "采样" : ["FITTING", "VALIDATING", "VERIFY_STOP"].includes(f.stage) ? "配对保留" : "候选"}{" "}
            {f.selected_frames} 帧　未选 {f.rejected_frames} 帧（含运动与过渡段）
          </small>
          <small className="ia-ids">
            反馈 #{f.sequence}　源时间 {f.source_ns} ns　记录 {f.goal_uuid}
          </small>
          {f.stage === stage && f.message && <p className="ia-message">{f.message}</p>}
        </>
      )}
    </div>
  );
}

export function IdentificationActionPanel(props: Props) {
  const {
    kind,
    bridge,
    connected,
    connectionKey,
    actionVersion,
    trajectoryDrive: drive,
    controllers,
    hardwareMode,
    liveBlocked,
    topic,
    positions,
    latest,
    waiting,
    stationary,
    monitor,
    diagnosis,
    onBusy,
    readOnly,
    onControl,
    onActivity,
  } = props;
  const mode = drive?.drive_mode === "POS_VEL" ? "POS_VEL" : "MIT";
  const [settings, set] = useState(() => defaults(kind, mode, drive?.motor_speed_limit));
  const [saving, setSaving] = useState(false);
  const issue = !connected
    ? "连接后可使用自动任务。"
    : !nativeDesktop()
      ? "自动辨识需使用原生桌面。"
      : actionVersion !== 2
        ? "请更新到支持辨识服务 v2 的 Bridge 和控制栈。"
        : topic !== "/stm32/joint_states"
          ? "自动辨识需要 /stm32/joint_states 原始反馈。"
          : "";
  const driveBlock = driveIssue(kind, drive, controllers, hardwareMode);
  const localCheck = useMemo(() => checkLocalPath(props.urdf, settings), [props.urdf, settings]);
  const blocked =
    issue ||
    liveBlocked ||
    driveBlock ||
    (readOnly ? "请先结束只读采样。" : "") ||
    waiting ||
    settingsIssue(settings, drive) ||
    localCheck(positions);
  const a = useIdentificationAction({
    bridge,
    online: !issue,
    scope: connectionKey,
    kind,
    drive,
    settings,
    blocked,
    stationary,
    monitor,
    diagnosis,
    latest,
    localCheck,
    urdf: props.urdf,
  });
  const { pending, server: s, active, result } = a;
  const plan = a.preview?.data;
  const other = s?.owner && s.owner !== kind ? s.owner : undefined;
  const state = s?.[kind];
  const locked = s?.locked || drive?.identification_locked || drive?.gravity_table_hold;
  const busy = !!active || !!pending || saving || state === "stopping";
  const previewStage = a.armed ? "CONFIRMED" : a.quiet ? "PREVIEW" : "WAIT_START";
  const idleStage =
    pending === "preflight"
      ? "CHECK_START"
      : pending === "preview"
        ? "PREVIEWING"
        : plan
          ? previewStage
          : (result?.stage ?? "IDLE");
  const stage = locked ? "LOCKED" : (active?.stage ?? idleStage);
  const disabled = busy || !!a.bridgeBusy || !!other || !!locked || readOnly;
  const message =
    issue ||
    a.warning ||
    a.error ||
    (locked
      ? "保护锁定，请可靠支撑后核验失能。禁止直接回零。"
      : other
        ? titles[other] + "正在运行，请到对应面板核验。"
        : active
          ? stage === "UNCERTAIN"
            ? "连接已变化，仅查询原任务，不会重新执行。"
            : active.stopping || stage === "VERIFY_STOP"
              ? "等待轨迹终态与新鲜静止反馈，确认前保持任务占用。"
              : ""
          : blocked ||
            (s && !s.start_check ? "控制栈缺少连续静稳核验，请更新配套版本。" : "") ||
            (a.checking
              ? "正在核验服务…"
              : !s
                ? "等待辨识管理服务。"
                : state === "off"
                  ? "先启动服务，再预览路径。启动服务不会移动机械臂。"
                  : state === "stopping"
                    ? "正在停止服务…"
                    : !s.ready
                      ? "等待最新驱动反馈。"
                      : a.bridgeBusy
                        ? "Bridge 正在核验上一个任务的停止结果。"
                        : ""));
  useTerminalMessage(
    kind === "gravity" ? "Gravity" : "Friction",
    a.error || a.warning || result?.message || (active && stages[stage]),
    a.error || result?.stage === "FAILED" || locked ? "error" : a.warning ? "warn" : "info",
    active?.id ?? result?.command_id,
  );
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  useEffect(() => {
    if (active) onActivity(kind);
  }, [!!active, kind, onActivity]);
  useEffect(() => {
    if (kind !== "gravity") return;
    set((prev) => {
      if (!("pose_count" in prev)) return prev;
      const cap = transitionCap(mode, drive?.motor_speed_limit);
      const next = mode === prev.drive ? prev : selectSampling(prev, "strict");
      const speed = cap ? Math.min(prev.speed, cap) : prev.speed;
      return prev.drive === mode && prev.speed === speed ? prev : { ...next, drive: mode, speed };
    });
  }, [mode, drive?.motor_speed_limit, kind]);

  const review = !active && !plan ? result : undefined;
  const progress = pending !== "preview" ? review?.progress : undefined;
  const record = useMemo(
    () => review && <IdentificationReport key={review.command_id} result={review} onBusy={setSaving} />,
    [review],
  );
  const evidence = !active && !locked && !other && !issue && !waiting && !driveBlock && diagnosis && (
    <StartEvidence
      data={diagnosis}
      server={s?.start_check}
      plan={plan}
      armed={a.armed}
      quiet={a.quiet}
      reconfirm={a.reconfirm}
    />
  );
  const layout = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active?.id) layout.current?.scrollIntoView?.({ block: "start" });
  }, [active?.id]);

  return (
    <div className="ia-layout" data-executing={!!active} data-reviewing={!!review} ref={layout}>
      {/* Keep the one goal-scoped cancel action outside the scrolling feedback table. */}
      {active &&
        props.taskBar &&
        createPortal(
          <button
            className="id-stop"
            disabled={!!issue || active.stopping || pending === "cancel"}
            onClick={() => void a.cancel()}
          >
            {pending === "cancel" || active.stopping ? "取消中，等待停稳" : "取消当前任务"}
          </button>,
          props.taskBar,
        )}
      <div className="ia-sidebar ia-stack">
        <section className="id-card ia-stack" aria-label={titles[kind] + "服务"}>
          <div className="id-row">
            <h2>ActionServer</h2>
            <span className="ia-service" data-ready={state === "ready" && !a.warning}>
              {a.warning
                ? "状态未知"
                : state === "ready"
                  ? "运行中"
                  : state === "off"
                    ? "未启动"
                    : state === "stopping"
                      ? "停止中"
                      : "待核验"}
            </span>
          </div>
          <code>/identification/{kind}/identify</code>
          <div className="id-controls">
            <button
              type="button"
              disabled={disabled || !!issue || !!liveBlocked || !!driveBlock || !!a.warning || state !== "off"}
              onClick={() => void a.manage("start_server")}
            >
              {pending === "start_server" ? "启动中…" : "启动服务"}
            </button>
            <button
              type="button"
              disabled={!!pending || !!issue || state !== "ready" || readOnly || !!locked}
              onClick={() => void a.manage("stop_server")}
            >
              {pending === "stop_server" ? "停止中…" : active ? "停止服务并取消" : "停止服务"}
            </button>
          </div>
          <div className="id-row">
            <small>
              {drive?.managed && drive.fresh ? `普通轨迹 · ${drive.drive_mode}` : "等待七轴轨迹"}
              {s && `　进程 ${s.manager_pid}`}
            </small>
            {onControl && !active && (
              <button className="ia-link" disabled={busy} onClick={onControl}>
                控制模式 ↗
              </button>
            )}
          </div>
        </section>
        <section className="id-card ia-stack">
          <Settings
            value={settings}
            speedLimit={drive?.motor_speed_limit}
            disabled={disabled}
            update={(v) => {
              a.clear();
              set(v);
            }}
          />
          <button
            className="id-primary"
            disabled={disabled || !a.canPreview || !positions}
            onClick={() => void a.manage("preview")}
          >
            {pending === "preview" ? "规划检查中…" : plan ? "重新预览" : "预览路径"}
          </button>
          {review && evidence && <NextStartEvidence key={review.command_id}>{evidence}</NextStartEvidence>}
        </section>
      </div>
      <div className="ia-primary ia-stack">
        <section className="id-card ia-stack ia-execution" aria-label="执行进度">
          <Execution
            kind={kind}
            stage={stage}
            feedback={active?.feedback}
            lastPose={!review?.report ? progress : undefined}
            seen={active?.seen ?? progress?.seen ?? []}
            success={stage === "SUCCEEDED"}
          />
          {(message || active || other) && (
            <div className="ia-note">
              {message && (
                <p role={a.warning || a.error || locked ? "alert" : "status"} className="ia-message">
                  {message}
                </p>
              )}
              {other && <button onClick={() => onActivity(other)}>查看{titles[other]}</button>}
              {active && <small className="ia-ids">任务 {active.id}</small>}
              <div className="id-row">
                {!issue && (active || a.warning || a.error) && (
                  <button disabled={!!pending} onClick={() => void a.refresh()}>
                    核验状态
                  </button>
                )}
              </div>
            </div>
          )}
          {progress?.plateau && review?.stage === "FAILED" && (
            <small>
              本次连续短窗要求连续采样 0.20 s，速度绝对值 ≤ 0.020 rad/s，漂移 ≤ 0.002 rad。中断的窗口不参与拟合。
            </small>
          )}
          {!review && evidence}
          {!active && !locked && !plan && canSuggestMeasured(result, settings) && (
            <p className="ia-note">
              先检查是否碰桌、受外力或持续运动。确认无接触且已停稳后，可选“按实测姿态采样”重新预览。不会自动重试。
            </p>
          )}
          {!active && !plan && !result && (
            <div className="ia-intro">
              <h3>{kind === "gravity" ? "从实测姿态预测重力矩" : "用往返运动分离摩擦力"}</h3>
              <p>
                {kind === "gravity"
                  ? "停稳后，同一帧的角度和反馈力矩组成一对观测。系统按姿态平衡权重，联合求解 10 个基础参数，再用未参加拟合的姿态验证。"
                  : "选择单个测试轴，预览往返范围和速度。系统只取匀速区间，在相同位置比较正反向力矩，再估计库仑和黏性摩擦。"}
              </p>
            </div>
          )}
          {plan && !active && (
            <>
              <Preview plan={plan} />
              <label className="ia-check ia-consent">
                <input
                  type="checkbox"
                  checked={!!a.armed}
                  disabled={disabled || !a.canArm}
                  onChange={(e) => a.arm(e.currentTarget.checked)}
                />
                已核对{settings.profile === "wide" ? "大行程的全部" : "全部"}
                路径与实际工具，确认无接触、工作区无人、夹爪和载荷可靠、急停可用。
              </label>
              <button
                className="id-primary"
                disabled={!a.canArm || !a.armed || disabled || !matchesStart(positions, plan.start)}
                onClick={() => void a.submit()}
              >
                确认并开始{titles[kind]}
              </button>
            </>
          )}
          <small>
            桌面与 base_link 齐平。规划净空至少 80 mm，运行保护底线 60
            mm。停止服务不会失能，任务结束不自动回零或应用参数。
          </small>
        </section>
        {!review?.report && record}
      </div>
      {review?.report && record}
    </div>
  );
}

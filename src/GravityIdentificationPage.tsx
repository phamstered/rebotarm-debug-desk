import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import type { RosControlStatus, TrajectoryDriveStatus } from "./types";
import { IdentificationActionPanel } from "./IdentificationActionPanel";
import { GravityMetrics, ReportSummary } from "./IdentificationReport";
import { titles, readReport, type Report } from "./identificationActionLogic";
import { IdentificationLivePlot } from "./IdentificationLivePlot";
import { IdentificationPlot } from "./IdentificationPlot";
import { NativePageActions } from "./NativePageActions";
import { useTerminalMessage } from "./terminalLogLogic";
import { buildGravityModel } from "./identificationGravityLogic";
import {
  fitIdentification,
  frictionMeasurements,
  weakViscousSignal,
  type FrictionBand,
  type JointFit,
} from "./identificationFitLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";
import {
  MAX_BYTES,
  MAX_SAMPLES,
  encodeReport,
  encodeSamples,
  exampleSamples,
  parseSampleFile,
  saveIdentificationFile,
  type IdentificationKind as Kind,
} from "./identificationDataLogic";
import { useIdentificationCapture } from "./useIdentificationCapture";
import "./identification.css";

const fmt = (v?: number, digits = 4) => (v === undefined ? "—" : v.toFixed(digits));

type Props = {
  bridge: BridgeClient;
  connected: boolean;
  urdf?: string;
  topic?: string;
  connectionKey?: string;
  liveBlocked?: string;
  actionVersion?: number;
  trajectoryDrive?: TrajectoryDriveStatus;
  controllers?: RosControlStatus | null;
  hardwareMode?: number;
  onControl?(): void;
  onBack?(): void;
  onSessionActiveChange?(active: boolean): void;
  onBusyChange?(reason: string): void;
};

function FrictionDiagnostics({ fit }: { fit: JointFit }) {
  const p = fit.pairing;
  const bands: FrictionBand[] = useMemo(() => fit.pairing?.stages ?? frictionMeasurements(fit), [fit]);
  if (!p) return null;
  const measured = bands.map(({ target, speed, torque, matched, count }, i) => (
    <div className="id-band" key={i}>
      <span>
        {target !== undefined && target.toFixed(2) + " → "}
        {fmt(speed)}
        {!p.stages && " rad/s"}
      </span>
      <strong>
        {fmt(torque)}
        {!p.stages && " N·m"}
      </strong>
      <span className={target !== undefined && count < 3 ? "id-warning" : ""}>
        {matched !== undefined && matched + " → "}
        {count} 对
      </span>
    </div>
  ));
  return (
    <div className="id-pairing" role="group" aria-label="实测配对统计">
      <div className="id-summary">
        <span>{p.windowed ? "时间窗复核" : "连续匀速段"}</span>
        <span>
          正向 <b>{p.forward}</b> 帧
        </span>
        <span>
          反向 <b>{p.reverse}</b> 帧
        </span>
        <span>
          初配 <b>{p.matched}</b> 对
        </span>
        <span>
          保留 <b>{fit.count}</b> 对
        </span>
      </div>
      {bands.length > 0 && (
        <div className="id-measured" data-staged={!!p.stages} role="group" aria-label="分速率实测力矩">
          <div className="id-band">
            <span>{p.stages ? "目标 → 实测速率 (rad/s)" : "平均速率"}</span>
            <span>平均力矩半差{p.stages && " (N·m)"}</span>
            <span>{p.stages ? "初配 → 保留" : "配对"}</span>
          </div>
          {measured.slice(0, 3)}
          {bands.length > 3 && (
            <details>
              <summary>其余 {bands.length - 3} 组实测值</summary>
              {measured.slice(3)}
            </details>
          )}
        </div>
      )}
      {p.stages && <small>均值按保留样本计算。至少两档各保留 3 对，实测速率中位数相差 ≥ 0.05 rad/s。</small>}
      {p.stages
        ?.filter((b) => b.matched && !b.count)
        .map((b) => (
          <p key={b.target} className="id-warning">
            {b.target!.toFixed(2)} rad/s 档初配 {b.matched} 对，均在离群值筛选中被剔除。
          </p>
        ))}
      {fit.error && fit.count > 0 && <p className="id-warning">仅显示实测值，未生成参数。{fit.error}</p>}
      {weakViscousSignal(fit) && (
        <p className="id-warning">
          拟合力矩变化 {fmt(fit.slope! * fit.span)} N·m 小于残差 RMSE {fmt(fit.rmse)}{" "}
          N·m。黏性项待复核，请勿直接用于补偿。
        </p>
      )}
    </div>
  );
}

export function GravityIdentificationPage({
  bridge,
  connected,
  connectionKey,
  topic = "/stm32/joint_states",
  urdf = "",
  liveBlocked = "",
  actionVersion,
  trajectoryDrive: drive,
  controllers,
  hardwareMode,
  onControl,
  onSessionActiveChange,
  onBusyChange,
  onBack,
}: Props) {
  const [kind, setKind] = useState<Kind>("gravity");
  const [automatic, setAutomatic] = useState(connected);
  const [remote, setRemote] = useState(false);
  const [axis, setAxis] = useState(1);
  const [review, setReview] = useState<Report>();
  const [taskBar, setTaskBar] = useState<HTMLElement | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const gravity = kind === "gravity";
  const model = useMemo(() => {
    if (!urdf) return { error: "等待带惯性数据的 URDF" };
    try {
      return { solve: buildGravityModel(urdf) };
    } catch (reason) {
      return { error: String(reason) };
    }
  }, [urdf]);

  const blocked = !connected
    ? "连接后可采集六轴反馈"
    : liveBlocked || (remote || drive?.identification_busy ? "辨识任务占用中" : "");
  const capture = useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey });
  const { progress, dataset, previous, notice, feedback, fileTask, fileOperation, replaceDataset } = capture;
  const localBusy = !!progress || !!fileTask;
  const busy = remote || localBusy;
  const reason = blocked || feedback || (gravity && model.error);
  const fits = useMemo(
    () => dataset && fitIdentification(kind, dataset.samples, dataset.frictionSweep),
    [kind, dataset],
  );
  const fit = fits?.[axis];
  const valid = !!fits?.some((row) => !row.error);
  const otherFit = !gravity && fit?.error ? (fits?.findIndex((row) => !row.error) ?? -1) : -1;
  const otherMeasured =
    !gravity && fit?.count === 0 && otherFit < 0 ? (fits?.findIndex((row) => row.count > 0) ?? -1) : -1;
  const count = progress?.count ?? dataset?.samples.length ?? 0;
  const elapsed = progress?.duration ?? (dataset ? dataset.samples.at(-1)!.timeS - dataset.samples[0].timeS : 0);
  const source = dataset && { live: "在线记录", import: "离线导入", example: "模拟数据" }[dataset.source];
  const showTask = useCallback((k: Kind) => {
    setKind(k);
    setAutomatic(true);
  }, []);
  useTerminalMessage("Gravity", notice);
  useEffect(() => {
    onSessionActiveChange?.(remote);
    return () => onSessionActiveChange?.(false);
  }, [remote, onSessionActiveChange]);
  useEffect(() => {
    onBusyChange?.(busy ? "辨识任务、采样或文件操作中" : "");
    return () => onBusyChange?.("");
  }, [busy, onBusyChange]);
  useEffect(() => {
    setReview(undefined);
  }, [kind, bridge, connectionKey, connected]);
  useEffect(() => {
    if (!gravity && dataset?.frictionSweep) setAxis(dataset.frictionSweep.axis);
  }, [dataset, gravity]);

  function load(input: File) {
    void fileOperation(
      "import",
      async () => {
        if (input.size > MAX_BYTES) throw new Error(`样本文件超过 ${MAX_BYTES / 1024 / 1024} MiB`);
        const text = await input.text();
        const raw = JSON.parse(text);
        if (raw?.schema === "rebotarm.identification.v2" && raw?.source === "live" && raw?.preview) {
          if (raw.kind !== kind) throw new Error("请切换到报告对应的辨识面板");
          return { review: readReport(raw, kind, raw.command_id), message: "已导入在线报告，仅供离线复核" };
        }
        if (raw?.schema === "rebotarm.identification.v1" && raw.kind === "gravity") {
          if (!Array.isArray(raw.joints) || raw.joints.length !== 6) throw new Error("历史报告不完整");
          return { legacy: raw.joints, message: "历史重力报告只读，无法转换为重力基础参数。请导入原始样本重新辨识。" };
        }
        const data = parseSampleFile(text);
        return { data: { source: "import", label: input.name, ...data }, message: "导入成功，仅供离线复核" };
      },
      (value) => setReview(value),
    );
  }
  function save(report: boolean) {
    if (!dataset || !fits || (report && !valid)) return;
    void fileOperation(report ? "report" : "samples", async () => {
      const name = kind + (report ? "-diagnostic-report.json" : "-samples.json");
      const content = report
        ? encodeReport(kind, dataset, fits)
        : encodeSamples(dataset.samples, dataset.frictionSweep);
      const saved = await saveIdentificationFile(name, content);
      return { message: saved ? "已导出 " + name : "已取消导出" };
    });
  }
  const axes = (
    <div className="id-axes" role="group" aria-label="分析关节">
      {ARM_JOINT_NAMES.map((name, i) => (
        <button key={name} aria-pressed={axis === i} onClick={() => setAxis(i)}>
          J{i + 1}
        </button>
      ))}
    </div>
  );
  return (
    <main className="id-page">
      <header className="id-header native-window-header">
        <div>
          <h1>重力与摩擦力辨识</h1>
          <span>{connected ? topic : "离线分析"}</span>
        </div>
        {onBack && (
          <button type="button" disabled={busy} onClick={onBack}>
            返回连接
          </button>
        )}
        <NativePageActions />
      </header>
      <nav className="id-tabs" aria-label="辨识方式" ref={setTaskBar}>
        {(["gravity", "friction"] as const).map((k) => (
          <button
            key={k}
            aria-pressed={k === kind}
            disabled={busy}
            onClick={() => {
              if (k !== kind) {
                setKind(k);
                capture.setNotice("");
              }
            }}
          >
            {titles[k]}
          </button>
        ))}
        <div className="ia-view" role="group" aria-label="工作方式">
          <button aria-pressed={automatic} disabled={!connected || busy} onClick={() => setAutomatic(true)}>
            自动任务
          </button>
          <button aria-pressed={!automatic} disabled={busy} onClick={() => setAutomatic(false)}>
            只读采样与复算
          </button>
        </div>
      </nav>
      <div className="id-body">
        <div hidden={!automatic}>
          <IdentificationActionPanel
            key={kind}
            kind={kind}
            taskBar={taskBar}
            bridge={bridge}
            connected={connected}
            connectionKey={connectionKey}
            topic={topic}
            urdf={urdf}
            liveBlocked={liveBlocked}
            actionVersion={actionVersion}
            trajectoryDrive={drive}
            controllers={controllers}
            hardwareMode={hardwareMode}
            latest={capture.latestPositions}
            stationary={capture.latestStationaryPositions}
            monitor={capture.monitor}
            diagnosis={capture.diagnosis}
            positions={capture.positions}
            waiting={feedback}
            readOnly={!automatic || localBusy}
            onBusy={setRemote}
            onActivity={showTask}
            onControl={onControl}
          />
        </div>
        {!automatic && (
          <div className="id-content ia-passive">
            <section className="id-card ia-stack" aria-label="只读采样">
              <div className="id-row">
                <h2>{progress ? "只读采样中" : "只读采样"}</h2>
                <span className="id-tag">
                  {review ? "报告复核" : source ? (progress || previous ? "上次 · " : "") + source : "暂无数据"}
                </span>
              </div>
              <p>
                只记录反馈，不下发运动。
                {gravity
                  ? "按实测角度构造 B601 重力回归矩阵。每个静稳窗口至少 5 帧且持续 0.25 秒。"
                  : "分析正反向同位置、同速率的匀速样本。至少两档，每档 3 对。"}
              </p>
              <div className="id-counters">
                <div>
                  <small>采样帧数</small>
                  <b>{count.toLocaleString()}</b>
                  <small>单次上限 {MAX_SAMPLES.toLocaleString()}</small>
                </div>
                <div>
                  <small>时长</small>
                  <b>
                    {fmt(elapsed, 2)} <small>s</small>
                  </b>
                </div>
              </div>
              {connected && (
                <div className="id-controls">
                  <button
                    className="id-primary"
                    disabled={busy || !!reason}
                    onClick={() => {
                      setReview(undefined);
                      capture.start(gravity ? model.solve : undefined);
                    }}
                  >
                    开始只读采样
                  </button>
                  <button disabled={!progress} onClick={capture.stop}>
                    停止并拟合
                  </button>
                </div>
              )}
              {reason && <small>{reason}</small>}
              <div className="id-row">
                <h3>样本与复算</h3>
                <small>{dataset?.label}</small>
              </div>
              <input
                ref={file}
                hidden
                type="file"
                aria-label="样本文件"
                accept=".json"
                disabled={busy}
                onChange={(e) => {
                  const selected = e.target.files?.[0];
                  e.target.value = "";
                  if (selected) load(selected);
                }}
              />
              <div className="id-tools">
                <button disabled={busy} onClick={() => file.current?.click()}>
                  {fileTask === "import" ? "导入中…" : "导入样本或报告"}
                </button>
                <button
                  disabled={busy}
                  onClick={() => {
                    setReview(undefined);
                    replaceDataset(
                      { source: "example", label: "模拟样本", samples: exampleSamples(kind) },
                      "示例仅用于复算，不能用于补偿",
                    );
                  }}
                >
                  载入示例
                </button>
                <button disabled={busy || !dataset || !!review} onClick={() => save(false)}>
                  {fileTask === "samples" ? "导出中…" : "导出样本"}
                </button>
                <button disabled={busy || !dataset || !valid || !!review || previous} onClick={() => save(true)}>
                  {fileTask === "report" ? "导出中…" : "导出诊断报告"}
                </button>
              </div>
              <button
                disabled={busy || (!dataset && !review && !capture.legacy)}
                onClick={() => {
                  setReview(undefined);
                  replaceDataset(null, "已清空");
                }}
              >
                清空
              </button>
              {notice && (
                <p aria-live="polite" className="id-warning">
                  {notice}
                </p>
              )}
            </section>
            <section className="id-card ia-stack" aria-label="离线计算结果">
              {progress ? (
                <>
                  <div className="id-row">
                    <h2>本轮反馈</h2>
                    {axes}
                  </div>
                  <IdentificationLivePlot samples={progress.recent} axis={axis} kind={kind} />
                </>
              ) : review ? (
                <>
                  <h2>在线报告 · 离线复核</h2>
                  <ReportSummary report={review} />
                </>
              ) : capture.legacy && gravity ? (
                <>
                  <h2>历史报告 · 只读</h2>
                  <pre className="ia-ids">{JSON.stringify(capture.legacy, null, 2)}</pre>
                </>
              ) : !dataset ? (
                <div className="id-empty">
                  <strong>暂无复算数据</strong>
                  <span>导入样本或载入示例，查看测量与验证结果。</span>
                </div>
              ) : gravity ? (
                <>
                  <div className="id-row">
                    <h2>{previous ? "上次结果" : "重力回归矩阵"}</h2>
                    <small>
                      {fit?.count} 个静稳姿态 · 未采用 {fit?.rejected} 帧
                    </small>
                  </div>
                  {fit?.solution ? (
                    <GravityMetrics solution={fit.solution} />
                  ) : (
                    <p className="id-warning">{fit?.error}</p>
                  )}
                </>
              ) : (
                <>
                  <div className="id-row">
                    <h2>{previous ? "上次结果" : "正反向配对"}</h2>
                    {axes}
                  </div>
                  {otherFit >= 0 && (
                    <button disabled={busy} onClick={() => setAxis(otherFit)}>
                      查看已拟合的 J{otherFit + 1}
                    </button>
                  )}
                  {otherMeasured >= 0 && (
                    <button disabled={busy} onClick={() => setAxis(otherMeasured)}>
                      查看 J{otherMeasured + 1} 的实测配对
                    </button>
                  )}
                  {fit && (
                    <span role="status">
                      J{axis + 1} · {fit.count} 对 ·{" "}
                      {fit.error
                        ? fit.pairing?.covered
                          ? "模型不适用"
                          : "样本不足或无效"
                        : weakViscousSignal(fit)
                          ? "黏性待复核"
                          : "拟合完成"}
                    </span>
                  )}
                  <IdentificationPlot fit={fit} kind={kind} />
                  {fit?.pairing && <FrictionDiagnostics fit={fit} />}
                  {fit?.error && <p className="id-warning">{fit.error}</p>}
                </>
              )}
            </section>
            {!gravity && !progress && !review && fits && (
              <section className="id-card id-results">
                <div className="id-row">
                  <h2>逐轴摩擦参数 · 仅供诊断</h2>
                </div>
                <div className="id-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>关节</th>
                        <th>配对</th>
                        <th>跨度 rad/s</th>
                        <th>黏性 N·m·s/rad</th>
                        <th>库仑 N·m</th>
                        <th>RMSE N·m</th>
                        <th>判定</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fits.map((row, i) => (
                        <tr key={i} aria-current={axis === i}>
                          <th>J{i + 1}</th>
                          <td>{row.count}</td>
                          <td>{fmt(row.span)}</td>
                          <td>{fmt(row.slope)}</td>
                          <td>{fmt(row.intercept)}</td>
                          <td>{fmt(row.rmse)}</td>
                          <td>{row.error || (weakViscousSignal(row) ? "黏性待复核" : "已拟合")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

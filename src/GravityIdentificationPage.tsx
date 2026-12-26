import { useEffect, useMemo, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import { GravityActionPanel } from "./GravityActionPanel";
import { IdentificationPlot } from "./IdentificationPlot";
import { NativePageActions } from "./NativePageActions";
import { useTerminalMessage } from "./terminalLogLogic";
import { buildGravityModel } from "./identificationGravityLogic";
import { fitIdentification } from "./identificationFitLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import {
  MAX_BYTES, MAX_SAMPLES, encodeReport, encodeSamples, exampleSamples, parseSamples,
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
  onBack?(): void;
  onSessionActiveChange?(active: boolean): void;
  onBusyChange?(reason: string): void;
};

const fmt = (value?: number) => value === undefined ? "—" : value.toFixed(4);
const tabs = { gravity: "重力辨识", friction: "摩擦力辨识", action: "自动重力任务" } as const;

export function GravityIdentificationPage({
  bridge, connected, connectionKey, topic = "/stm32/joint_states", urdf = "", liveBlocked = "", sweepSupported,
  onSessionActiveChange, onBusyChange, onBack,
}: Props) {
  const [tab, setTab] = useState<keyof typeof tabs>("gravity");
  const [remote, setRemote] = useState(false);
  const [axis, setAxis] = useState(1);
  const [armed, setArmed] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const model = useMemo(() => {
    if (!urdf) return { error: "等待带惯性数据的 URDF" };
    try { return { solve: buildGravityModel(urdf) }; }
    catch (error) { return { error: String(error) }; }
  }, [urdf]);
  const kind: IdentificationKind = tab === "friction" ? "friction" : "gravity";
  const gravity = kind === "gravity";
  const blocked = !connected ? "未连接，可导入样本离线分析" : liveBlocked || (remote ? "自动重力任务占用中" : "");
  const capture = useIdentificationCapture({ bridge, connected, topic, blocked, urdf, connectionKey });
  const { progress, dataset, notice, feedback, setNotice, setDataset } = capture;
  const busy = !!progress || fileBusy;
  const reason = blocked || feedback || (gravity ? model.error : "");
  const autoReason = reason || (!nativeDesktop() ? "自动往返需使用原生桌面" :
    !sweepSupported ? "请更新 ROS 2 控制栈和 Bridge，或检查运行模式" : "");
  const fits = useMemo(() => dataset && fitIdentification(kind, dataset.samples), [kind, dataset]);
  const fit = fits?.[axis];
  const valid = fits?.filter(item => !item.error).length ?? 0;
  const count = progress?.count ?? dataset?.samples.length ?? 0;
  const duration = progress?.duration ?? (dataset ? dataset.samples.at(-1)!.timeS - dataset.samples[0].timeS : 0);

  useTerminalMessage("Gravity", notice);
  useEffect(() => {
    if (remote) setTab("action");
  }, [remote]);
  useEffect(() => { setArmed(false); }, [axis, tab, autoReason, dataset]);
  useEffect(() => () => { ++generation.current; }, [connected, bridge, topic]);
  useEffect(() => {
    onSessionActiveChange?.(remote || !!progress?.id);
    return () => onSessionActiveChange?.(false);
  }, [remote, progress?.id, onSessionActiveChange]);
  useEffect(() => {
    onBusyChange?.(busy ? "辨识采样或文件操作中" : "");
    return () => onBusyChange?.("");
  }, [busy, onBusyChange]);

  async function fileOperation(fn: (turn: number) => Promise<void>) {
    if (busy) return;
    const turn = ++generation.current;
    setFileBusy(true);
    try { await fn(turn); }
    catch (error) { if (turn === generation.current) setNotice(String(error)); }
    finally { setFileBusy(false); }
  }
  function load(input: File) {
    void fileOperation(async turn => {
      if (input.size > MAX_BYTES) throw new Error("样本文件超过 5 MiB");
      const rows = parseSamples(await input.text());
      if (turn !== generation.current) return;
      setDataset({ source: "import", label: input.name, samples: rows });
      setNotice("导入成功，仅供离线复核");
    });
  }
  function save(report: boolean) {
    if (!dataset || !fits) return;
    void fileOperation(async turn => {
      const name = kind + (report ? "-report.json" : "-samples.json");
      const content = report ? encodeReport(kind, dataset, fits) : encodeSamples(dataset.samples);
      if (await saveIdentificationFile(name, content) && turn === generation.current) setNotice("已导出 " + name);
    });
  }
  function example() {
    setDataset({ source: "example", label: "模拟样本", samples: exampleSamples(kind) });
    setNotice("示例仅演示拟合过程，不能用于补偿");
  }
  const running = !!progress;
  return <main className="id-page">
    <header className="id-header native-window-header">
      <div><h1>重力与摩擦力辨识</h1><span>{connected ? topic : "离线分析"}</span></div>
      {onBack && <button type="button" onClick={onBack}>返回连接</button>}
      <NativePageActions />
    </header>
    <nav className="id-tabs" aria-label="辨识方式">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
        <button key={key} aria-pressed={tab === key} disabled={remote || busy}
          onClick={() => { setTab(key); setNotice(""); }}>{tabs[key]}</button>)}
    </nav>
    <div className="id-body">
      <div hidden={tab !== "action"}>
        <GravityActionPanel bridge={bridge} connected={connected} connectionKey={connectionKey} onSessionActiveChange={setRemote}
          startBlocked={tab !== "action" ? "请先打开自动重力任务" : !nativeDesktop() ? "自动重力任务需使用原生桌面" : liveBlocked} />
      </div>
      {tab !== "action" && <div className="id-content">
        <section className="id-card id-source">
          <div className="id-row"><h2>采样与复算</h2>
            <span className="id-tag">{running ? progress.id ? "运动采样中" : "采样中" :
              dataset ? ({ live: "在线记录", import: "离线导入", example: "模拟数据" })[dataset.source] : "未采样"}</span></div>
          <p>{gravity ? "每个姿态静止至少 0.25 秒，记录至少 4 个不同姿态。力矩跨度不足的轴不会生成参数。"
            : "其余五轴静止，待测轴沿相同路径正反向匀速运动。至少两档速度，每档至少 3 对有效样本。"}</p>
          <div className="id-counters">
            <div><small>采样帧数</small><b>{count.toLocaleString()} <small>/ {MAX_SAMPLES}</small></b></div>
            <div><small>时长</small><b>{duration.toFixed(2)} <small>s</small></b></div>
          </div>
          <div className="id-row">
            {progress?.id ? <button className="id-stop" onClick={() => void capture.cancel()}>中止自动往返</button> :
              running ? <button className="id-primary" onClick={capture.stop}>停止采样并拟合</button> :
                <button className="id-primary" disabled={!!reason || busy}
                  onClick={() => capture.start(gravity ? model.solve : undefined)}>开始只读采样</button>}
          </div>
          {!running && <small>{reason || "只记录反馈，采样时不会下发动作"}</small>}
          <div className="id-tools">
            <input ref={file} hidden type="file" aria-label="样本文件" accept=".json" disabled={busy}
              onChange={event => { const selected = event.target.files?.[0]; event.target.value = ""; if (selected) load(selected); }} />
            <button disabled={busy} onClick={() => file.current?.click()}>导入样本</button>
            <button disabled={busy} onClick={example}>查看示例</button>
            <button disabled={busy || !dataset} onClick={() => save(false)}>导出样本</button>
            <button disabled={busy || !dataset} onClick={() => { setDataset(null); setNotice(""); }}>清空</button>
          </div>
          {!gravity && !progress?.id && <div className="id-auto">
            <h3>自动往返 · J{axis + 1}</h3>
            <p>受管 MIT 轨迹将从当前位置先减小 0.12 rad，再以 0.08 和 0.16 rad/s 在 ±0.12 rad 内往返，约 16.7 秒后回到起点。无避障规划。</p>
            <label><input type="checkbox" checked={armed} disabled={!!autoReason || busy}
              onChange={e => setArmed(e.target.checked)} />已核对轴号与行程，工作区无障碍，机械臂有保护，急停可用</label>
            <button disabled={!!autoReason || busy || !armed} onClick={() => {
              setArmed(false);
              capture.start(undefined, ARM_JOINT_NAMES[axis]);
            }}>启动 J{axis + 1} 自动往返</button>
            {autoReason && <small>{autoReason}</small>}
          </div>}
          {notice && <p role="status" className="id-note">{notice}</p>}
        </section>
        <section className="id-card id-chart">
          <div className="id-row"><h2>J{axis + 1} · {gravity ? "静态重力" : "库仑与黏性摩擦"}</h2>
            <span className="id-legend">● 实测　<em>━ 拟合</em></span></div>
          <div className="id-axes" role="group" aria-label="分析关节">
            {ARM_JOINT_NAMES.map((joint, i) => <button key={joint} aria-pressed={i === axis}
              disabled={busy} onClick={() => setAxis(i)}>J{i + 1}</button>)}
          </div>
          <IdentificationPlot fit={fit} kind={kind} />
          <div className="id-summary">
            {fit && !fit.error ? <>
              <span>{gravity ? "比例" : "黏性"} <b>{fmt(fit.slope)}</b>{gravity ? "" : " N·m·s/rad"}</span>
              <span>{gravity ? "偏置" : "库仑"} <b>{fmt(fit.intercept)}</b> N·m</span>
              <span>RMSE <b>{fmt(fit.rmse)}</b> N·m</span>
              <span>{fit.count} {gravity ? "个姿态" : "对"} · 未采用 {fit.rejected} 帧</span>
            </> : <span>{gravity ? "实测力矩 = 比例 × 模型力矩 + 偏置" : "力矩半差 = 库仑摩擦 + 黏性系数 × 速率"}</span>}
          </div>
          {fit?.error && fit.count > 0 && <p className="id-warning">{fit.error}</p>}
        </section>
        <section className="id-card id-results">
          <div className="id-row"><h2>逐轴结果　{valid} / 6</h2>
            <small>{dataset?.label || "暂无数据"}{running && dataset ? " · 上一次结果" : ""}</small>
            <button disabled={busy || !valid} onClick={() => save(true)}>导出参数报告</button>
          </div>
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
                <td className={row?.error ? "id-warning" : row ? "id-good" : ""}>{row?.error || (row ? "已拟合" : "待采样")}</td>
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

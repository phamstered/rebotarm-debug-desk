import { useEffect, useMemo, useState } from "react";
import { buildWideRange, gravityWidePoses, sweepFitsCapture, wideStartIssue, wideSweepSeconds, type WideRange } from "./identificationRangeLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";

type Inputs = {
  urdf: string;
  positions?: number[];
  latestStationaryPositions?(): number[] | undefined;
  axis?: number;
  connected: boolean;
  supported?: boolean;
  velocity?: number;
  inMotion?: boolean;
  locked?: boolean;
  running: boolean;
  blocked: boolean;
  standardBlocked?: boolean;
  disarm(): void;
};

export function useIdentificationRange({
  urdf, positions, latestStationaryPositions, axis, connected, supported, velocity, inMotion, locked, running, blocked, standardBlocked, disarm,
}: Inputs) {
  const [wide, setWide] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [refusal, setRefusal] = useState("");
  const [submitted, setSubmitted] = useState<WideRange>();
  const unavailable = !connected || !nativeDesktop() ? "大行程需要原生桌面实时连接" :
    !supported ? "当前连接不支持大行程，请检查 Bridge 和控制栈版本" : "";
  const plan = useMemo(() => wide ? buildWideRange(urdf, axis) : undefined, [urdf, axis, wide]);
  const speedValid = velocity !== undefined && velocity >= .001 && velocity <= .15;
  const exceedsCapacity = axis !== undefined && plan?.ranges.length && positions &&
    !sweepFitsCapture(plan.ranges[0], positions[axis]);
  const startIssue = plan && !plan.error && wideStartIssue(plan.ranges, positions);
  const issue = plan ? unavailable || plan.error || startIssue ||
    (exceedsCapacity ? "预计行程超出采样容量，无法启动自动往返" : "") ||
    (inMotion ? "请等待六轴停稳，速度绝对值均须 ≤ 0.02 rad/s" : "") ||
    (axis === undefined && !speedValid ? "大行程换姿速度须在 0.001–0.15 rad/s 范围内" : "") : "";
  const shown = running ? submitted : plan;
  const ready = !blocked && !running && !issue && (wide || !standardBlocked);

  function clear() {
    setConfirmed(false);
    setRefusal("");
    disarm();
  }

  // New frames inside the same limits keep the confirmation valid.
  useEffect(clear, [axis, urdf, unavailable, ready, wide]);
  useEffect(() => { if (!running) setSubmitted(undefined); }, [running]);

  function submit(send: (preview?: string) => void) {
    if (!ready || (wide && (!confirmed || !plan?.preview))) return;
    if (plan && axis === undefined) {
      const actual = latestStationaryPositions?.();
      const problem = actual ? wideStartIssue(plan.ranges, actual) : "缺少新鲜的六轴停稳反馈";
      if (problem) {
        clear();
        setRefusal(`本次未发送，${problem}。请重新核验行程。`);
        return;
      }
    }
    setSubmitted(plan);
    send(plan?.preview);
    setWide(false);
    clear();
  }

  return {
    clear, submit,
    canArm: ready && (!wide || confirmed),
    wide: !!shown,
    outside: !running && !!positions && !!startIssue,
    picker: <div className="id-range">
      <div role="group" aria-label="运动行程" className="id-range-options">
        {[false, true].map(value => <button type="button" key={String(value)}
          aria-pressed={!!shown === value} disabled={locked || running || (value && !!unavailable)}
          onClick={() => { if (value !== wide) { clear(); setWide(value); } }}>
          {value ? "大行程" : "小行程"}
        </button>)}
      </div>
      {!running && !wide && unavailable && <small>{unavailable}</small>}
      {shown && <Preview plan={shown} positions={running ? undefined : positions} issue={running ? "" : issue || refusal} />}
      {wide && !running && <label className="ga-check">
        <input type="checkbox" aria-label="大行程确认" checked={confirmed} disabled={!ready}
          onChange={event => { disarm(); setRefusal(""); setConfirmed(event.target.checked); }} />
        我已核对大行程端点、整段路径、线缆余量和负载，确认可靠支撑并排除碰撞风险
      </label>}
    </div>,
  };
}

const fmt = (v: number) => v.toFixed(4);
function Preview({ plan: { ranges }, positions, issue }: { plan: WideRange; positions?: number[]; issue: string }) {
  const gravity = ranges.length === 6;
  return <>
    {!!ranges.length && <>
      <small>URDF 中间 90% 与{gravity ? "重力软限位" : "两端各留 0.01 rad 的区间"}取交集，单位 rad</small>
      <div className="ga-table"><table aria-label="大行程区间">
        <thead><tr><th>轴</th>{positions && <th>起点</th>}<th>低端</th><th>高端</th></tr></thead>
        <tbody>{ranges.map(({ axis, lower, upper }) => <tr key={axis}>
          <th scope="row">J{axis + 1}</th>
          {positions && <td className={positions[axis] < lower || positions[axis] > upper ? "ga-warning" : ""}>
            {Number.isFinite(positions[axis]) ? fmt(positions[axis]) : "—"}</td>}
          <td>{fmt(lower)}</td><td>{fmt(upper)}</td>
        </tr>)}</tbody>
      </table></div>
      {gravity && <small>采用三次曲线平滑换姿，峰值速度不超过 0.15 rad/s。</small>}
      {gravity ? <details>
        <summary>查看六轴 12 个目标姿态（rad）</summary>
        <div className="ga-table"><table aria-label="大行程重力姿态">
          <thead><tr><th>序号</th>{ranges.map(r => <th key={r.axis}>J{r.axis + 1}</th>)}</tr></thead>
          <tbody>{gravityWidePoses(ranges).map((pose, i) => <tr key={i}>
            <th scope="row">{i + 1}</th>{pose.map((value, j) => <td key={j}>{fmt(value)}</td>)}
          </tr>)}</tbody>
        </table></div>
      </details> : <p>先到低端，以 0.08 和 0.16 rad/s 各往返一次，再回到起点。
        {positions && !issue && `预计 ${wideSweepSeconds(ranges[0], positions[ranges[0].axis]).toFixed(1)} 秒。`}</p>}
      <strong>大行程无避障规划，须检查自碰撞、工具和周边净空。</strong>
    </>}
    {issue && <strong role="alert">{issue}</strong>}
  </>;
}

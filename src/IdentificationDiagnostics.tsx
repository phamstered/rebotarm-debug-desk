import { useState } from "react";
import type { GravityWindow, Plan, WindowReview } from "./identificationActionLogic";
import type { StartCheck } from "./types";
import { explainStart, feedbackValue, stillSpeed, type StartDiagnosis } from "./identificationStartLogic";

const format = (value: number, digits = 4) => value.toFixed(digits).replace(/^-0(?=\.0+$)/, "0");
const maxIndex = (values: number[]) => values.indexOf(Math.max(...values));

function sourceTime(stamp: bigint) {
  const time = new Date(Number(stamp / 1_000_000n));
  return time.toTimeString().slice(0, 8) + "." + String(time.getMilliseconds()).padStart(3, "0");
}

export function StartEvidence({
  data,
  server,
  plan,
  quiet,
  armed,
  reconfirm,
}: {
  data: StartDiagnosis;
  server?: StartCheck;
  plan?: Plan;
  quiet: boolean;
  armed: boolean;
  reconfirm?: boolean;
}) {
  const { axes, check, recent } = data;
  const peak = maxIndex(axes.map((a) => a.peak));
  const axis = check.axis || server?.axis || peak + 1;
  const current = axes[axis - 1];
  const differences = plan?.start.map((q, j) => Math.abs(data.position[j] - q));
  const offset = differences && maxIndex(differences);
  const local = explainStart(check);
  const remote = server && !server.ready ? explainStart(server) : "";
  return (
    <section className="ia-evidence" aria-label="起点静稳诊断" data-quiet={quiet}>
      <div className="id-row">
        <strong>{quiet ? "静稳达标" : "等待静稳"}</strong>
        <span>
          本机 {check.quiet_ms} / 300 ms　Jetson {server ? `${server.quiet_ms} / 300 ms` : "待核验"}
        </span>
      </div>
      <progress value={Math.min(check.quiet_ms, server?.quiet_ms ?? 0)} max="300" aria-label="连续静稳时间" />
      <div className="ia-live-values">
        <span>
          J{axis} 当前速度 <b>{feedbackValue(current.current)}</b> rad/s
        </span>
        <span>
          近 1 s 峰值 J{peak + 1} <b>{feedbackValue(axes[peak].peak)}</b> rad/s
        </span>
        {differences && offset !== undefined && (
          <span>
            最大起点偏差 J{offset + 1} <b>{differences[offset].toFixed(5)}</b> / 0.030 rad
          </span>
        )}
      </div>
      {recent && recent.stamp !== data.stamp && (
        <small>
          本机最近一次超速　{sourceTime(recent.stamp)} · J{recent.axis} {feedbackValue(recent.velocity)} rad/s
          （比当前帧早 {Number(data.stamp - recent.stamp) / 1e6} ms）
        </small>
      )}
      {!quiet && local && <p className="id-warning">{local}</p>}
      {!quiet && remote && remote !== local && <p className="id-warning">Jetson 上次核验　{remote}</p>}
      {plan && !armed && (
        <small>
          {!quiet
            ? "路径可查看。静稳后需重新确认，不会自动启动。"
            : reconfirm
              ? "上次确认后静稳曾中断，已取消确认。请重新核对并勾选。"
              : "请核对预览并手动确认。"}
        </small>
      )}
      <details>
        <summary>
          六轴原始反馈 · {sourceTime(data.stamp)} · 最近 {data.elapsed.toFixed(2)} s 共 {data.frames} 帧
        </summary>
        <div className="id-scroll">
          <table>
            <thead>
              <tr>
                <th>轴</th>
                <th>
                  当前
                  <br />
                  rad/s
                </th>
                <th>
                  绝对峰值
                  <br />
                  rad/s
                </th>
                <th>超速帧</th>
                <th>
                  角度峰峰值
                  <br />
                  rad
                </th>
              </tr>
            </thead>
            <tbody>
              {axes.map((a, j) => (
                <tr key={j}>
                  <th>J{j + 1}</th>
                  <td className={Math.abs(a.current) > stillSpeed ? "id-warning" : ""}>{feedbackValue(a.current)}</td>
                  <td>{feedbackValue(a.peak)}</td>
                  <td>{a.count}</td>
                  <td>{a.span.toFixed(5)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <small>
          执行前六轴连续 300 ms 速度绝对值须 ≤ 0.02 rad/s，角度峰峰值 ≤ 0.002 rad，帧间隔 ≤ 50 ms。每次位移超过 0.002
          rad 都重新观察 2 s，同向移动也会重计。表中历史峰值只用于排查，预览起点偏差另按每轴 ≤ 0.030 rad 复核。
          {plan?.kind === "friction" && "摩擦往返的固定首段接缝仍须 ≤ 0.003 rad。"}
        </small>
      </details>
    </section>
  );
}

export function WindowEvidence({
  rows,
  partial,
}: {
  rows: Pick<GravityWindow, "pose" | "count" | "stability">[];
  partial?: boolean;
}) {
  const [selected, select] = useState<number>();
  const windows = rows.filter((w): w is WindowReview => !!w.stability);
  if (!windows.length) return <small>此记录没有窗口稳定性数据。</small>;
  const metrics = windows.flatMap((w) =>
    w.stability.effort_std_nm.map((std, j) => ({
      pose: w.pose,
      axis: j + 1,
      std,
      shift: Math.abs(w.stability.effort_half_delta_nm[j]),
      // A review aid at display precision, not a significance test or a fit gate.
      review:
        Math.abs(w.stability.effort_half_delta_nm[j]) > std && Math.abs(w.stability.effort_half_delta_nm[j]) >= 0.00005,
    })),
  );
  const spread = metrics[maxIndex(metrics.map((x) => x.std))];
  const shift = metrics[maxIndex(metrics.map((x) => x.shift))];
  const review = metrics.filter((x) => x.review).sort((a, b) => b.shift - a.shift);
  const row = windows.find((w) => w.pose === (selected ?? review[0]?.pose ?? spread.pose)) ?? windows[0];
  const m = row.stability;
  return (
    <section className="ia-evidence" aria-label="力矩稳定性评价">
      <div className="id-row">
        <strong>力矩稳定性</strong>
        <small>
          {partial ? "中断前完成" : "已评价"} {windows.length} 姿 · 仅供复核
        </small>
      </div>
      <div className="ia-live-values">
        <span>
          最大标准差　{spread.std >= 0.00005 && `姿 ${spread.pose} · J${spread.axis}　`}
          <b>{format(spread.std)}</b> N·m
        </span>
        <span>
          最大半窗差绝对值　{shift.shift >= 0.00005 && `姿 ${shift.pose} · J${shift.axis}　`}
          <b>{format(shift.shift)}</b> N·m
        </span>
      </div>
      {review.length > 0 && (
        <p className="id-warning">
          {review.length} 处半窗差绝对值超过本窗标准差，优先复核第 {review[0].pose} 姿 J{review[0].axis} 的力矩变化。
        </p>
      )}
      <details>
        <summary>逐姿查看力矩波动与漂移</summary>
        <label className="id-row">
          采样姿态
          <select aria-label="力矩稳定性姿态" value={row.pose} onChange={(e) => select(Number(e.target.value))}>
            {windows.map((w) => (
              <option key={w.pose} value={w.pose}>
                第 {w.pose} 姿 · {w.count} 帧{review.some((x) => x.pose === w.pose) ? " · 复核" : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="ia-stability-tables">
          <div className="id-scroll">
            <table aria-label="六轴力矩统计">
              <thead>
                <tr>
                  <th>轴</th>
                  <th>
                    标准差
                    <br />
                    N·m
                  </th>
                  <th>
                    峰峰值
                    <br />
                    N·m
                  </th>
                  <th>
                    斜率
                    <br />
                    N·m/s
                  </th>
                  <th>
                    半窗差
                    <br />
                    N·m
                  </th>
                </tr>
              </thead>
              <tbody>
                {m.effort_std_nm.map((std, j) => {
                  const flagged = review.some((x) => x.pose === row.pose && x.axis === j + 1);
                  return (
                    <tr key={j}>
                      <th>J{j + 1}</th>
                      <td>{format(std)}</td>
                      <td>{format(m.effort_span_nm[j])}</td>
                      <td>{format(m.effort_slope_nm_s[j])}</td>
                      <td className={flagged ? "id-warning" : ""}>
                        {flagged && <span aria-label="复核">▲ </span>}
                        {format(m.effort_half_delta_nm[j])}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="id-scroll">
            <table aria-label="六轴角度与速度统计">
              <thead>
                <tr>
                  <th>轴</th>
                  <th>
                    角度峰峰值
                    <br />
                    rad
                  </th>
                  <th>
                    速度 RMS
                    <br />
                    rad/s
                  </th>
                  <th>
                    速度峰值
                    <br />
                    rad/s
                  </th>
                </tr>
              </thead>
              <tbody>
                {m.position_span_rad.map((span, j) => (
                  <tr key={j}>
                    <th>J{j + 1}</th>
                    <td>{format(span, 5)}</td>
                    <td>{format(m.velocity_rms_rad_s[j], 5)}</td>
                    <td>{format(m.velocity_peak_rad_s[j], 5)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        {review.length > 0 && <small>▲ 标记半窗差绝对值大于标准差且按四位小数显示非零的关节，供人工复核。</small>}
        <small>
          仅计算本姿实际采样帧。标准差衡量波动，斜率按源时间拟合，半窗差为后半段均值减前半段均值。
          窗内稳定仍可能存在静摩擦偏差，需结合同姿复测和留出误差判断。这些指标不改变拟合。
        </small>
      </details>
    </section>
  );
}

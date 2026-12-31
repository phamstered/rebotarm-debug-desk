import { useRef, useState } from "react";
import { WindowEvidence } from "./IdentificationDiagnostics";
import {
  errorText,
  type FrictionReport,
  type GravitySolution,
  type Report,
  type Terminal,
} from "./identificationActionLogic";
import { saveIdentificationFile } from "./identificationDataLogic";

export const fmt = (v?: number | null, digits = 3) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";

export function GravityMetrics({ solution: s }: { solution: GravitySolution }) {
  const high = Math.max(...s.baseline, ...s.held_out, 0.0001);
  return (
    <div className="ia-metrics">
      <div className="ia-figures">
        <div>
          <small>有效秩</small>
          <strong>{s.rank} / 10</strong>
        </div>
        <div>
          <small>条件数</small>
          <strong>{fmt(s.condition, 2)}</strong>
        </div>
        <div>
          <small>原模型 RMSE</small>
          <strong>{fmt(s.baseline_error, 4)}</strong>
        </div>
        <div>
          <small>留姿 RMSE</small>
          <strong>{fmt(s.validation_error, 4)}</strong>
        </div>
      </div>
      <div className="id-row">
        <h3>各轴预测误差 · N·m</h3>
        <small>整姿留出验证　训练 RMSE {fmt(s.training_error, 4)} N·m</small>
      </div>
      <div className="ia-bars" role="table" aria-label="留姿预测误差">
        <div role="row">
          <span>关节</span>
          <span>原模型</span>
          <span>留姿验证</span>
          <span>用途</span>
        </div>
        {s.held_out.map((out, i) => (
          <div key={i} role="row">
            <span>J{i + 1}</span>
            {[s.baseline[i], out].map((v, k) => (
              <span key={k} className="ia-bar">
                <i style={{ width: (v / high) * 100 + "%" }} />
                <b>{fmt(v, 4)}</b>
              </span>
            ))}
            <small>{s.joint_mask & (1 << i) ? "拟合" : "诊断"}</small>
          </div>
        ))}
      </div>
      <details>
        <summary>10 个重力基础参数 β · kg·m</summary>
        <div className="id-scroll">
          <table>
            <thead>
              <tr>
                <th>基底</th>
                <th>X 分量</th>
                <th>Y 分量</th>
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 5 }, (_, j) => (
                <tr key={j}>
                  <th>J{j + 2}</th>
                  <td>{fmt(s.beta[2 * j], 7)}</td>
                  <td>{fmt(s.beta[2 * j + 1], 7)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          同帧实测关节角构造 B(q)，反馈力矩作为观测，联合求解 τ ≈ B(q)β。β
          是可辨识的组合参数。静态姿态无法唯一分解各连杆质量、质心和转动惯量。
        </p>
        <code>{s.basis}</code>
      </details>
    </div>
  );
}

function FrictionMetrics({ report: r }: { report: FrictionReport }) {
  const j = r.joints[r.axis - 1];
  return (
    <>
      <p className="ia-ids">
        采样重力模型　{r.preview.gravity_source === "regressor" ? "重力回归" : "原始 URDF"}
        {r.preview.gravity_beta && <>　β（kg·m） {r.preview.gravity_beta.map((b) => fmt(b, 6)).join("，")}</>}
      </p>
      <div className="ia-figures">
        <div>
          <small>J{r.axis} 配对</small>
          <strong>{j.count}</strong>
        </div>
        <div>
          <small>库仑 · N·m</small>
          <strong>{fmt(j.coulomb_nm, 4)}</strong>
        </div>
        <div>
          <small>黏性 · N·m·s/rad</small>
          <strong>{fmt(j.viscous_nm_s_rad, 4)}</strong>
        </div>
        <div>
          <small>RMSE · N·m</small>
          <strong>{fmt(j.rmse_nm, 4)}</strong>
        </div>
      </div>
      <div className="id-scroll">
        <table>
          <thead>
            <tr>
              <th>目标 rad/s</th>
              <th>实测 rad/s</th>
              <th>正 / 反向帧</th>
              <th>初配 / 保留</th>
              <th>力矩半差 N·m</th>
            </tr>
          </thead>
          <tbody>
            {r.bands.map((b) => (
              <tr key={b.target}>
                <td>{fmt(b.target, 2)}</td>
                <td>{fmt(b.speed, 4)}</td>
                <td>
                  {b.forward} / {b.reverse}
                </td>
                <td>
                  {b.matched} / {b.count}
                </td>
                <td>{fmt(b.torque, 4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details>
        <summary>分档筛选与剔除原因</summary>
        <div className="id-scroll">
          <table>
            <thead>
              <tr>
                <th>档位 rad/s</th>
                <th>候选帧</th>
                <th>边缘帧</th>
                <th>不稳帧</th>
                <th>未配对帧</th>
                <th>剔除对</th>
                <th>拟合对</th>
              </tr>
            </thead>
            <tbody>
              {r.bands.map((b) => (
                <tr key={b.target}>
                  <td>{fmt(b.target, 2)}</td>
                  <td>{b.candidates}</td>
                  <td>{b.edge}</td>
                  <td>{b.unstable}</td>
                  <td>{b.forward + b.reverse - 2 * b.matched}</td>
                  <td>{b.matched - (b.count >= 3 ? b.count : 0)}</td>
                  <td>{b.count >= 3 ? b.count : 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          边缘帧离加减速段太近。不稳帧包括速度、方向或其他轴运动不符合条件的记录。未配对帧缺少同位置、近速率的反向样本。离群点和不足
          3 对的档位不参与拟合。
        </p>
      </details>
      {j.error && <p className="id-warning">{j.error}</p>}
      <p>在同一位置匹配正、反向匀速样本。用力矩半差随速度的变化估计黏性项，截距对应库仑摩擦。</p>
    </>
  );
}

function reviewAxes(mask: number) {
  return [1, 2, 3]
    .filter((j) => mask & (1 << (j - 1)))
    .map((j) => "J" + j)
    .join("、");
}

export function ReportSummary({ report: r }: { report: Report }) {
  const plateau = "pose_count" in r.preview.settings && r.preview.settings.sampling_policy === "pos_vel_plateau";
  return r.kind === "friction" ? (
    <FrictionMetrics report={r} />
  ) : (
    <>
      {plateau && <p>POS_VEL 连续短窗 · 位置观察 2 s，静稳 0.30 s，采样 0.20 s。请复核各姿力矩与留出误差。</p>}
      {r.review_poses.length > 0 && (
        <p className="id-warning">
          第 {r.review_poses.join("、")} 姿超出 0.030 rad，请复核{" "}
          {reviewAxes(r.windows.reduce((mask, w) => mask | w.review_mask, 0))} 的实测位置与力矩。
        </p>
      )}
      <GravityMetrics solution={r} />
      <WindowEvidence rows={r.windows} />
      <details>
        <summary>查看 {r.pose_count} 姿采样窗口</summary>
        <div className="id-scroll">
          <table>
            <thead>
              <tr>
                <th>姿态</th>
                <th>帧数</th>
                {[1, 2, 3, 4, 5, 6].map((j) => (
                  <th key={j}>J{j} rad</th>
                ))}
                {(plateau || r.preview.tolerance_by_joint_rad) && <th>采样最小净空 mm</th>}
                <th>复核</th>
              </tr>
            </thead>
            <tbody>
              {r.windows.map((w) => (
                <tr key={w.pose}>
                  <th>{w.pose}</th>
                  <td>{w.count}</td>
                  {w.position.map((v, i) => (
                    <td key={i} className={w.review_mask & (1 << i) ? "id-warning" : ""}>
                      {fmt(v, 4)}
                    </td>
                  ))}
                  {(plateau || r.preview.tolerance_by_joint_rad) && <td>{fmt(w.min_sample_clearance_mm, 1)}</td>}
                  <td>{reviewAxes(w.review_mask) || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

export function IdentificationReport({ result, onBusy }: { result: Terminal; onBusy: (busy: boolean) => void }) {
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const latch = useRef(false);
  const r = result.report;
  const stop = result.stopVerified ? "已核验停稳" : "未获得停稳证明";
  async function save() {
    if (!r || latch.current) return;
    latch.current = true;
    setSaving(true);
    onBusy(true);
    try {
      const ok = await saveIdentificationFile(r.kind + "-report.json", JSON.stringify(r, null, 2));
      setNotice(ok ? "已导出 v2 报告" : "已取消导出");
    } catch (e) {
      setNotice("导出失败，" + errorText(e));
    } finally {
      latch.current = false;
      setSaving(false);
      onBusy(false);
    }
  }
  return (
    <section className="id-card ia-stack ia-wide" aria-label="辨识结果">
      <div className="id-row">
        <h2>{r ? "辨识报告" : "任务记录"}</h2>
        {!r && <span className={result.stopVerified ? "id-good" : "id-warning"}>{stop}</span>}
        <span className="id-tag">{r?.applicable ? "验证通过 · 待人工复核" : "仅供诊断"}</span>
        {r && (
          <button type="button" onClick={() => void save()} disabled={saving}>
            {saving ? "导出中…" : "导出 v2 报告"}
          </button>
        )}
      </div>
      {notice && <span role="status">{notice}</span>}
      <p className={!r?.applicable ? "id-warning" : "id-good"}>{result.message}</p>
      {result.history && <p>上次任务记录，来自管理服务的历史终态。请核对任务编号和设备会话。</p>}
      {!r && result.windowReviews && <WindowEvidence rows={result.windowReviews} partial />}
      {!r && !!result.reviewPoses?.length && (
        <p className="id-warning">
          中断前第 {result.reviewPoses.join("、")} 姿超出 0.030 rad，请按任务记录复核对应关节。
        </p>
      )}
      {r && (
        <>
          <small>
            原始 {r.raw_frames} 帧　选用 {r.selected_frames} 帧　未选 {r.rejected_frames} 帧（含运动与过渡段）
          </small>
          <ReportSummary report={r} />
        </>
      )}
      <small className="ia-ids">
        任务 {result.command_id}
        {r && "　" + stop}
        {result.traceId && (
          <>
            　原始记录 {result.traceId}.jsonl {result.incomplete && "（未完整落盘）"}
          </>
        )}
      </small>
      {r && (
        <details>
          <summary>核对模型与应用条件</summary>
          <p>
            管理进程 {r.preview.session.manager_pid}　启动编号 {r.preview.session.boot_id}　控制代次{" "}
            {r.preview.session.control_epoch}
          </p>
          {r.kind === "gravity" && (
            <p>
              各折最大条件数 {fmt(r.worst_fold_condition, 2)}　留出姿态最大绝对误差 {fmt(r.peak_held_out, 4)} N·m
            </p>
          )}
          <p className="ia-ids">
            模型 {r.model_id}　最小实测净空 {fmt(r.min_live_mm, 1)} mm。任务不会自动写入控制器或修改 URDF。
          </p>
          {r.applicable && (
            <>
              <p>先核对载荷、接触情况、复核标记和误差。可在 Jetson 上预览参数，以下命令不会应用。</p>
              <code>
                ros2 run microros_stm32h723_bridge apply_identification.py --report {r.kind}-report.json --joints{" "}
                {r.kind === "gravity" ? "joint1 joint2 joint3 joint4 joint5 joint6" : "joint" + r.axis}
              </code>
            </>
          )}
        </details>
      )}
    </section>
  );
}

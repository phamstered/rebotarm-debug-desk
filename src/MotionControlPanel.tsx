import type { PositionMotionState } from "./positionMotionLogic";
import { displayScale, jogUnit } from "./jogLogic";
import type { MotionArrivalError } from "./types";

type PositionInfo = { state: "position"; commandId?: string } &
  Pick<PositionMotionState, "label" | "phase" | "message" | "tcpGoal" | "tcpArrival" | "arrivalErrors" | "jog" | "jogArrival" | "elapsed">;

export type MotionControlInfo =
  | { state: "idle" }
  | PositionInfo
  | {
    state: "settled";
    label: string;
    outcome: "done" | "failed";
    maxAbsJointRad: number;
    tcpPositionMm: number;
    tcpOrientationDeg: number;
    perJoint: Array<{ name: string; deltaRad: number }>;
  };

const mitSettled = "MIT 已停稳 · 偏差仅诊断";
function diagnosticOnly(info: PositionInfo) {
  return info.phase === "succeeded" && info.tcpGoal === true && info.jog?.axis !== "gripper" &&
    info.tcpArrival?.diagnostic_only === true;
}

function TcpErrorRow({ label, error, limit, unit, diagnostic }: {
  label: string; error: number; limit: number; unit: "mm" | "rad"; diagnostic: boolean;
}) {
  // Compare the original values before converting metres or rounding for display.
  const exceeded = error > limit;
  const scale = unit === "mm" ? 1000 : 1;
  const value = (error * scale).toFixed(unit === "mm" ? 2 : 5);
  const bound = limit * scale;
  const display = exceeded && Number(value) <= bound ? `> ${bound}` : value;
  return <div className={`motion-tcp-error${exceeded ? " exceeded" : ""}`}>
    <span>{label}<span>误差</span></span>
    <b title={`${error * scale} ${unit}`}>{display}<span> {unit}</span></b>
    <span>{diagnostic ? "参考" : "限"} {bound} {unit}</span>
    <b>{exceeded ? "超限" : diagnostic ? "限内" : "达标"}</b>
  </div>;
}

function signedRad(error: number) {
  const value = error !== 0 && Math.abs(error) < .00005 ? error.toExponential(1) : error.toFixed(4);
  return (error > 0 ? "+" : "") + value;
}

function JointErrors({ joints, message }: { joints: MotionArrivalError[]; message: string }) {
  const largest = joints.reduce((best, row) =>
    Math.abs(row.position_error) > Math.abs(best.position_error) ? row : best, joints[0]);
  return <details className="motion-joint-errors">
    <summary>{largest
      ? <>最大偏差 <b>{largest.joint_name} {signedRad(largest.position_error)} rad</b></>
      : "查看详情 · 未提供关节偏差"}</summary>
    {largest && <table aria-label="关节位置误差">
      <caption>实测减目标 · rad</caption>
      <thead><tr><th>关节</th><th>目标</th><th>实测</th><th>偏差</th></tr></thead>
      <tbody>{joints.map(row => <tr key={row.joint_name} className={row === largest ? "largest" : ""}>
        <th scope="row" aria-label={row.joint_name}><span>joint</span>{row.joint_name.slice(5)}</th>
        <td>{row.target.toFixed(4)}</td><td>{row.actual.toFixed(4)}</td><td>{signedRad(row.position_error)}</td>
      </tr>)}</tbody>
    </table>}
    {message && <p>{message}</p>}
  </details>;
}

function JogStatus({ info }: { info: PositionInfo }) {
  const step = info.jog!, sample = info.jogArrival;
  const scale = displayScale(step.axis), unit = jogUnit(step.axis);
  const value = (n: number) => Number((n * scale).toFixed(4));
  const diagnostic = diagnosticOnly(info);
  if (diagnostic && !sample) return <PositionStatus info={{ ...info, jog: undefined }} />;
  const ok = sample && sample.error <= sample.tolerance && info.phase === "succeeded";
  const terminal = ["succeeded","failed","canceled"].includes(info.phase);
  return <div className="motion-jog-result" role="status">
    <div><b>{info.label}</b> <span title={info.commandId}>#{info.commandId?.slice(0,8)}</span></div>
    {sample ? <>
      <div className={diagnostic ? "motion-diagnostic" : ok ? "ok" : "error"}>
        {diagnostic ? mitSettled : info.phase === "canceled" ? "已取消" : ok ? "已停稳 · 核验通过" : "未通过核验"}
        {info.elapsed !== undefined && " · 总计 " + info.elapsed.toFixed(2) + " s"}</div>
      <div>目标 {value(step.delta)} {unit} · 实测 {value(sample.actual)} {unit}</div>
      <div className={diagnostic && !ok ? "motion-diagnostic-exceeded" : undefined}>
        增量误差 {value(sample.error)} / {diagnostic ? "参考" : "限"} {value(sample.tolerance)} {unit}
        {diagnostic && !ok && " · 超限"}
      </div>
    </> : <p>{terminal && "未取得停稳核验 · "}{info.message}</p>}
    {sample && <details><summary>到位详情</summary><PositionStatus info={{...info,jog:undefined}} /></details>}
  </div>;
}

function PositionStatus({ info }: { info: PositionInfo }) {
  if (info.jog) return <JogStatus info={info} />;
  const { label, message, phase, tcpArrival: tcp } = info;
  const terminal = phase === "failed" || phase === "succeeded" || phase === "canceled";
  // Earlier bridges can populate arrival_errors with the start joints if planning failed.
  if (!terminal || !info.tcpGoal || !tcp) return <><p>{label}</p><p>{message}</p></>;
  // Gripper travel in metres cannot be ranked against angles.
  const joints = info.arrivalErrors?.filter(row => row.unit === "rad") ?? [];
  const diagnostic = diagnosticOnly(info);
  return <div className={diagnostic ? "motion-tcp-arrival motion-diagnostic" : "motion-tcp-arrival"}>
    <div className="motion-tcp-result">
      <b>{label}</b>
      {diagnostic ? <span>{mitSettled}</span> :
        <span className={phase}>{phase === "failed" ? "失败" : phase === "succeeded" ? "完成" : "已取消"} · 已停稳</span>}
    </div>
    <TcpErrorRow diagnostic={diagnostic} label="位置" error={tcp.position_error_m} limit={tcp.position_tolerance_m} unit="mm" />
    <TcpErrorRow diagnostic={diagnostic} label="姿态" error={tcp.orientation_error_rad} limit={tcp.orientation_tolerance_rad} unit="rad" />
    <JointErrors joints={joints} message={message} />
  </div>;
}

export function MotionControlPanel({ info }: { info: MotionControlInfo }) {
  return (
    <section className="motion-control-panel" aria-label="运动控制">
      <strong>运动控制</strong>
      {info.state === "idle" ? <p>无运动</p> : info.state === "position" ? (
        <PositionStatus key={info.commandId} info={info} />
      ) : (
        <>
          <p>{info.label}</p>
          <p>{info.outcome === "done" ? "完成" : "失败"}</p>
          <p>{info.maxAbsJointRad.toFixed(3)} rad</p>
          <p>{info.tcpPositionMm.toFixed(1)} mm</p>
          <p>{info.tcpOrientationDeg.toFixed(1)}°</p>
        </>
      )}
    </section>
  );
}

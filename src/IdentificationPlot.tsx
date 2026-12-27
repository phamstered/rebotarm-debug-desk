import type { JointFit } from "./identificationFitLogic";
import type { IdentificationKind } from "./identificationDataLogic";

export function IdentificationPlot({ fit, kind }: { fit?: JointFit; kind: IdentificationKind }) {
  if (!fit?.points.length) return <div className="id-empty">
    <strong>{kind === "gravity" ? "等待静稳姿态" : fit ? "未形成有效配对" : "等待正反向配对"}</strong>
    <span>{fit?.error || "采样或导入后，在这里对比实测值与拟合直线"}</span>
  </div>;
  const xValues = fit.points.map(p => p.x);
  const yValues = fit.points.map(p => p.y);
  const min = Math.min(...xValues), max = Math.max(...xValues);
  const line = !fit.error && fit.slope !== undefined && fit.intercept !== undefined
    ? [min * fit.slope + fit.intercept, max * fit.slope + fit.intercept] : [];
  const bottom = Math.min(...yValues, ...line), top = Math.max(...yValues, ...line);
  const x = (v: number) => 64 + (max === min ? 192 : (v - min) * 384 / (max - min));
  const y = (v: number) => 182 - (top === bottom ? 74 : (v - bottom) * 148 / (top - bottom));
  const ticks = [0, .25, .5, .75, 1];
  const sampled = fit.points.filter((_, i) => i % Math.ceil(fit.points.length / 800) === 0);
  const label = line.length ? "实测点和拟合直线" : kind === "gravity" ? "静稳姿态实测点" : "实测配对点";
  return <svg className="id-plot" viewBox="0 0 480 236" role="img" aria-label={label}>
    <text x="12" y="15">{kind === "gravity" ? "实测力矩" : "正反向力矩半差"} (N·m)</text>
    {ticks.map(t => <g key={t}>
      <path d={`M54 ${182 - 148 * t}H458 M${64 + 384 * t} 25V191`} stroke="#213743" />
      {(top !== bottom || t === .5) && <text x="49" y={186 - 148 * t} textAnchor="end">{(bottom + t * (top - bottom)).toFixed(3)}</text>}
      {(max !== min || t === .5) && <text x={64 + 384 * t} y="207" textAnchor="middle">{(min + t * (max - min)).toFixed(3)}</text>}
    </g>)}
    {line.length === 2 && <line x1={x(min)} x2={x(max)} y1={y(line[0])} y2={y(line[1])} stroke="#f3bb72" strokeWidth="2" />}
    {sampled.map((p, i) => <circle key={i} cx={x(p.x)} cy={y(p.y)} r="3.1" fill="#54decb" opacity=".78">
      <title>{p.x.toFixed(5)} · {p.y.toFixed(5)} N·m</title>
    </circle>)}
    <text x="255" y="230" textAnchor="middle">{kind === "gravity" ? "模型力矩 (N·m)" : "平均绝对速度 (rad/s)"}</text>
  </svg>;
}

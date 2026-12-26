import type { IdentificationKind } from "./identificationDataLogic";
import type { IdentificationSample } from "./identificationFitLogic";

type Props = {
  samples: readonly IdentificationSample[];
  axis: number;
  kind: IdentificationKind;
};

export function IdentificationLivePlot({ samples, axis, kind }: Props) {
  const latest = samples.at(-1);
  if (!latest) return <div className="id-empty"><strong>暂无本轮数据</strong></div>;

  const measured = samples.map(row => row.effort[axis]);
  const model = kind === "gravity" && samples.every(row => Number.isFinite(row.gravity?.[axis]))
    ? samples.map(row => row.gravity![axis]) : [];
  const low = Math.min(...measured, ...model);
  const high = Math.max(...measured, ...model);
  const padding = Math.max(0.05, (high - low) * 0.1);
  const span = high - low + 2 * padding;
  const duration = Math.max(1, latest.timeS - samples[0].timeS);
  const x = (i: number) => 360 + (samples[i].timeS - latest.timeS) / duration * 300;
  const y = (value: number) => 178 - (value - low + padding) / span * 144;
  const points = (values: number[]) => values.map((value, i) => x(i).toFixed(1) + "," + y(value).toFixed(1)).join(" ");

  return <>
    <svg className="id-plot" viewBox="0 0 380 226" role="img" aria-label={`J${axis + 1} 本轮力矩随时间变化`}>
      <text x="12" y="19">力矩 (N·m)</text>
      <text x="210" y="19" fill="#63dece">━ 实测</text>
      {model.length > 0 && <text x="280" y="19" fill="#f3bb72">┄ 重力模型</text>}
      {[0, .5, 1].map(t => <g key={t}>
        <path d={`M60 ${178 - 144 * t}h300 M${60 + 300 * t} 34v144`} stroke="#213743" />
        <text x="51" y={182 - 144 * t} textAnchor="end">{(low - padding + t * span).toFixed(2)}</text>
        <text x={60 + 300 * t} y="196" textAnchor="middle">{((t - 1) * duration).toFixed(1)}</text>
      </g>)}
      <text x="210" y="216" textAnchor="middle">相对最新帧时间 (s)</text>
      <polyline fill="none" stroke="#63dece" strokeWidth="1.6" points={points(measured)} />
      <circle cx="360" cy={y(latest.effort[axis])} r="3" fill="#63dece" />
      {model.length > 0 && <>
        <polyline fill="none" stroke="#f3bb72" strokeWidth="1.6" strokeDasharray="5 3" points={points(model)} />
        <circle cx="360" cy={y(model.at(-1)!)} r="2" fill="#f3bb72" />
      </>}
    </svg>
    <div className="id-summary">
      <span>实测力矩 <b>{latest.effort[axis].toFixed(3)}</b> N·m</span>
      <span>速度 <b>{latest.velocity[axis].toFixed(3)}</b> rad/s</span>
    </div>
  </>;
}

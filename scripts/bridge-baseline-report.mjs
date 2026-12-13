const esc = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const n = value => Number.isFinite(value) ? value.toFixed(2) : '—';
const table = (headers, rows) => `<div class="scroll"><table>
  <thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(row => `<tr>${row.map(x => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;

function details(run, prior) {
  const { duration, warmup, rgbd, elapsedMs } = run;
  const comparable = prior && prior.duration === duration && prior.warmup === warmup &&
    prior.rgbd === rgbd && prior.complete && run.complete;
  const comparison = prior ? `<h2>前后对照</h2><p>此前 Bridge ${esc(prior.build)}，此前判定${prior.passed ? '通过' : '未通过'}。</p>${
    comparable ? table(['指标', '此前', '本轮', '本轮减此前'], [
      ['查询 P99 ms', prior.queryMs[2], run.queryMs[2]],
      ...(rgbd ? [['帧率 fps', prior.fps, run.fps], ['间隔 P99 ms', prior.gapMs[2], run.gapMs[2]],
        ['帧龄 P99 ms', prior.ageMs[2], run.ageMs[2]]] : []),
    ].map(([label, a, b]) => [label, n(a), n(b), a == null || b == null ? '—' : n(b - a)]))
      : '范围、预热或时长不同，或存在中断，不计算差值。'}` : '';
  const series = [['时钟查询往返', run.queryMs], ...(rgbd ? [['帧接收间隔', run.gapMs], ['Jetson 打包帧龄', run.ageMs]] : [])];
  return `<h2>${rgbd ? 'RGBD 与时钟查询' : '仅时钟查询'}</h2>
<p>Bridge ${esc(run.build)} · 预热 ${warmup} 秒 · 实测 ${n(elapsedMs / 1000)} / ${duration} 秒 · ${run.complete ? '已完成' : '未完成'}</p>
${run.failure ? `<p class="bad">${esc(run.failure)}</p>` : ''}
<p>判据为完整运行、主连接及已启用的预览均无意外断开、测量期无异常帧、查询 P99 ≤ 50 ms${rgbd ? '，有效帧率 ≥ 28 fps，连续无帧时间小于 500 ms（上限 320 × 240，30 fps，base_link）' : ''}。</p>
<div class="cards"><b>${run.clock.length} 次查询</b><b>${run.disconnects} 次断开</b><b>${run.invalid} 个异常帧</b>
${rgbd ? `<b>${run.frames.length} 帧 · ${n(run.fps)} fps</b><b>最长无帧 ${n(run.maxSilenceMs)} ms</b>` : ''}</div>
${table(['延迟 ms', 'P50', 'P95', 'P99', '最大'], series.map(([label, data]) => [label, ...data.map(n)]))}
${series.map(([label, data]) => `<div class="bar">${label} P99 <meter min="0" max="500" value="${n(data[2])}"></meter> ${n(data[2])} ms</div>`).join('')}
<p>条形刻度 0–500 ms。主连接与图像接收载荷分别为 ${n(run.controlBytes / 1e6)} MB、${n(run.previewBytes / 1e6)} MB。预热及开始测量前收到 ${run.warmFrames} 个有效帧和 ${run.warmErrors} 条异常，单独记录。帧龄只计至 Jetson 打包，测量未覆盖屏幕绘制。</p>
${run.faults.length ? table(['异常时刻 ms', '测量期', '前 20 条异常'], run.faults.map(x => [n(x.atMs), x.measuring ? '是' : '否', x.reason])) : ''}
<h2>会话队列</h2>${run.delivery ? table(['累计指标（含预热）', '读数'], Object.entries(run.delivery))
  : '<p>缺少统计能力或本轮未取得统计。</p>'}${comparison}`;
}

export function render(report, prior) {
  const { features, passed, run } = report;
  return `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Bridge 回归基线</title>
<style>
body{margin:0;background:#f4f7f8;color:#193749;font:16px/1.65 system-ui,sans-serif}
main{max-width:980px;margin:auto;padding:32px 4%}h1,h2{line-height:1.4}h2{font-size:20px;margin:28px 0 10px}
small{color:#496779}strong{color:#006c5a}.bad{color:#a43216}p{overflow-wrap:anywhere}
.cards{display:flex;gap:8px;flex-wrap:wrap}.cards b{padding:12px;background:#d5eee8;border-radius:6px}
.scroll{overflow:auto;margin-bottom:16px}table{width:100%;border-collapse:collapse;background:white;font:14px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:9px 12px;border-bottom:1px solid #dae4e7;white-space:pre-line;overflow-wrap:anywhere}th{background:#e2ebef}
td:first-child{min-width:90px}.bar{font-size:14px;display:grid;grid-template-columns:145px auto 85px;gap:6px;align-items:center}meter{width:100%}
@media print{tr{break-inside:avoid}.scroll{overflow:visible}td,th{font-size:11px}}
</style><main><small>ROBOT CONSOLE · ${esc(report.started)} · Node ${esc(report.node)}</small>
<h1>Bridge 回归基线　<strong class="${passed ? '' : 'bad'}">${passed ? '通过' : '未通过'}</strong></h1>
<p>${run ? '只读网络测量和入口清点。' : '本轮仅清点代码和测试入口，未连接 Bridge。'}未执行运动、写入配置或核验电机状态。结果不代表整套功能或真机控制验收。</p>
${run ? details(run, prior?.run) : ''}
<h2>功能入口清点</h2><p>核对源码符号、单测引用与关联测试文件。用例数为代表性文件中的静态声明数，执行结论需查完整测试记录。</p>
${table(['功能', '入口与测试', '用例', '清点', '文件摘要对照'], features.map(f => {
  const before = prior?.features.find(x => x.name === f.name);
  return [f.name, f.files.join('\n'), f.cases, f.error ?? '存在',
    !before?.sha256 || !f.sha256 ? '—' : f.sha256 === before.sha256 ? '一致' : '有变化'];
}))}
<p>独立标定脚本、跨来源指令冲突、RETURN 断流、CAN 与固件保护需要在相应仓库及隔离环境另验。原始统计与订阅编号见同名 JSON 附件。</p>
</main></html>`;
}

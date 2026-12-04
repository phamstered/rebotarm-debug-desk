/** Offline, dependency-free presentation of Motor E2E evidence. Never controls hardware. */
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';

const esc = value => String(value ?? '未提供').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const finite = n => typeof n === 'number' && Number.isFinite(n);
const num = (n, digits=2) => finite(n) ? n.toLocaleString('en-US', {maximumFractionDigits:digits, minimumFractionDigits:digits}) : '未提供';
const max = xs => xs.filter(finite).length ? Math.max(...xs.filter(finite)) : undefined;
const sum = xs => xs.reduce((a,n)=>a+(finite(n)?n:0),0);
const date = (value, short=false) => {
  const d = new Date(value); if (!value || !Number.isFinite(d.getTime())) return '未提供';
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',...(short?{}:{year:'numeric',month:'2-digit',day:'2-digit'}),hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(d);
};
export const htmlPathFor = path => /\.json$/i.test(path) ? path.replace(/\.json$/i,'.html') : `${path}.html`;
const table = (headers, rows, cls='') => `<div class="table-wrap"><table class="${cls}"><thead><tr>${headers.map(x=>`<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map(row=>`<tr>${row.map(x=>`<td>${esc(x)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${headers.length}">未记录</td></tr>`}</tbody></table></div>`;
const stat = (label,value,unit='') => `<div class="stat"><span>${esc(label)}</span><strong>${esc(value)}<small>${esc(unit)}</small></strong></div>`;
const note = (title,text,kind='') => `<div class="note ${kind}"><b>${esc(title)}</b><p>${esc(text)}</p></div>`;
const rowsOf = object => Object.entries(object??{}).map(([k,v])=>[k,typeof v==='object'?Object.entries(v??{}).map(([a,b])=>`${a}: ${b}`).join(' · '):String(v)]);
const flag = value => value === true ? '通过' : value === false ? '未通过' : '未验证';
const countCheck = value => finite(value) ? `${num(value,0)} 次${value===0?'（未观测到）':''}` : '未提供观测';
const duration = seconds => finite(seconds) ? `${Math.floor(seconds/60)} 分 ${Math.floor(seconds%60)} 秒` : '未提供';

export function reportModel(report, evidence={}) {
  if (!report || !Array.isArray(report.events)) throw new Error('Report must contain an events array');
  const events=report.events, streams=events.filter(x=>x.phase==='stream'), targets=events.filter(x=>x.phase==='target');
  const failures=events.filter(x=>['FAILED','stream_failed'].includes(x.phase));
  const post=evidence.post??evidence.summary?.post_disconnect_verification;
  const observer=evidence.observer;
  const contradictions=[];
  if (evidence.summary?.targets_passed !== undefined && evidence.summary.targets_passed!==targets.length) contradictions.push('汇总目标数与原始事件不一致');
  if (evidence.summary?.mode_streams !== undefined && evidence.summary.mode_streams!==streams.length) contradictions.push('汇总控制流数量与原始事件不一致');
  if (observer && ['unexpected_enabled','invalid_inactive_fields','legacy_non_disable_frames'].some(k=>observer[k]>0)) contradictions.push('独立观测存在掩码或控制通道异常');
  if (post?.success===false || evidence.summary?.success===false) contradictions.push('附加验证未通过');
  const boot=events.find(x=>x.phase==='preflight')?.boot;
  if(boot && post?.final_caps?.boot_id && post.final_caps.boot_id!==boot) contradictions.push('断连后复核的 boot 与本次测试不一致');
  if(post?.finished_at && report.finished_at && Date.parse(post.finished_at)<Date.parse(report.finished_at)) contradictions.push('断连后复核早于本次测试结束');
  const finished=Boolean(report.finished_at);
  const dry=report.execute===false;
  const passed=finished && report.success===true && !report.error && !report.stop_error && !report.cleanup_error && !failures.length && !contradictions.length;
  const status=!finished ? '未完成' : !passed ? '未通过' : dry ? '只读预检通过' : report.execute===true && targets.length && streams.length ? '本次范围内通过' : '执行证据不足';
  const start=report.motion_started_at??report.started_at;
  const seconds=report.stability_elapsed_seconds??(start&&finished?(Date.parse(report.finished_at)-Date.parse(start))/1000:undefined);
  const coverage=new Map();
  for(const t of targets){const axis=t.axis??report.joint??'未记录', key=`${axis}/${t.drive??'未记录'}`;if(!coverage.has(key))coverage.set(key,{axis,drive:t.drive??'未记录',targets:[],streams:[]});coverage.get(key).targets.push(t);}
  for(const s of streams){const key=`${s.axis??report.joint??'未记录'}/${s.drive??'未记录'}`;if(!coverage.has(key))coverage.set(key,{axis:s.axis??report.joint??'未记录',drive:s.drive??'未记录',targets:[],streams:[]});coverage.get(key).streams.push(s);}
  const hold=events.find(x=>x.phase==='expiry_hold_pass');
  const finalCaps=post?.final_caps??hold?.final;
  return {report,events,streams,targets,post,observer,contradictions,status,start,seconds,coverage:[...coverage.values()],hold,finalCaps,passed,dry};
}

function chart(title, values, unit, limit) {
  const valid=values.filter(finite);
  if (!valid.length) return `<div class="chart"><h3>${esc(title)}</h3><p>未记录可绘制的数据</p></div>`;
  const W=680,H=160,left=52,right=18,top=20,bottom=32;
  const upper=Math.max(max(valid)??0,finite(limit)?limit:0,.000001)*1.15;
  const x=i=>left+(W-left-right)*i/Math.max(values.length-1,1), y=v=>H-bottom-(H-top-bottom)*v/upper;
  const paths=[];let current=[];
  values.forEach((v,i)=>{if(finite(v))current.push(`${x(i).toFixed(2)},${y(v).toFixed(2)}`);else if(current.length){paths.push(current);current=[];}});if(current.length)paths.push(current);
  return `<div class="chart"><h3>${esc(title)} <small>${esc(unit)}</small></h3><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
    ${[0,.5,1].map(t=>{const v=upper*t;return `<line x1="${left}" y1="${y(v)}" x2="${W-right}" y2="${y(v)}" stroke="#dbe4e8"/><text x="${left-8}" y="${y(v)+4}" text-anchor="end">${num(v,unit==='rad'?4:1)}</text>`;}).join('')}
    ${finite(limit)?`<line x1="${left}" y1="${y(limit)}" x2="${W-right}" y2="${y(limit)}" stroke="#b47724" stroke-dasharray="5 4"/><text x="${W-right}" y="${y(limit)-5}" text-anchor="end" fill="#95621e">判据 ${num(limit,4)}</text>`:''}
    ${paths.map(p=>`<polyline points="${p.join(' ')}" fill="none" stroke="#168578" stroke-width="1.6"/>`).join('')}
    <text x="${left}" y="${H-9}">1</text><text x="${W-right}" y="${H-9}" text-anchor="end">${values.length}</text><text x="${W/2}" y="${H-9}" text-anchor="middle">记录序号 · 按执行顺序</text></svg></div>`;
}
const metrics = values => {
  const a=values.filter(finite).sort((a,b)=>a-b);
  return a.length?[num(sum(a)/a.length,4),num(a[Math.ceil(a.length*.95)-1],4),num(a.at(-1),4)]:['未提供','未提供','未提供'];
};

export function renderMotorReport(report, evidence={}) {
  const m=reportModel(report,evidence), {streams,targets,events,coverage,hold,post,observer,finalCaps}=m;
  const versions=evidence.versions??{}, notes=evidence.notes??{}, summary=evidence.summary??{};
  const title=notes.title??'Motor 真机测试报告';
  const scope=notes.scope??report.scope??'测试链路未记录';
  const axes=[...new Set(coverage.map(x=>x.axis))];
  const drives=[...new Set(coverage.map(x=>x.drive))];
  const cycles=report.completed_cycles??0, rate=report.rate_hz??report.config?.rate;
  const limits=[...new Set(targets.map(x=>x.position_tolerance_rad).filter(finite))];
  const tol=limits.length===1?limits[0]:undefined;
  const phases={preflight:'只读预检',axis_plan:'规划测试区间',mode:'驱动模式确认',case:'开始模式用例',target:'目标到位并保持',stream:'控制流统计',stopped:'输出关闭确认',stop_requested:'显式停止请求',heartbeat:'运行心跳',FAILED:'测试失败',stream_failed:'控制流失败',baseline_mit_configured_outputs_off:'基线配置完成',stability_30_minutes_pass:'稳定性循环完成',expiry_injection_start:'开始断流注入',expiry_injection_resumed:'Bridge 恢复',expiry_hold_pass:'租约过期 HOLD 通过',expired_target_rejected_hold_preserved:'旧租约指令被拒绝，HOLD 保留'};
  const expiry=events.filter(x=>x.phase.startsWith('expiry_')||x.phase==='expired_target_rejected_hold_preserved');
  const history=notes.history??(versions.earlier_failures??[]).map(x=>({problem:x,result:'详见原始记录'}));
  const footer=n=>`<footer><span>REBOTARM / TEST ENGINEERING</span><span>Asia/Shanghai · ${n} / 5</span></footer>`;
  const section=(n,kicker,heading,body)=>`<section class="sheet" id="section-${n}"><div class="section-top"><span>${esc(kicker)}</span><span>0${n}</span></div><h2>${esc(heading)}</h2>${body}${footer(n)}</section>`;
  const allErrors=[report.error,report.stop_error,report.cleanup_error,...m.contradictions].filter(Boolean);
  const finalText=finalCaps?`mode=${finalCaps.mode} · enabled mask=${finalCaps.enabled_joint_mask} · lease=${finalCaps.lease_id} · fault=${finalCaps.fault_code}`:report.final_disabled_verified===true||report.cleanup_disabled_verified===true?'已核验输出关闭':report.final_state??'未提供终态证明';
  const gaps=streams.map(x=>x.max_send_gap_ms), ack=streams.map(x=>x.max_ack_ms), errors=targets.map(x=>x.max_hold_error);
  const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title><style>
  :root{--ink:#142c37;--muted:#617782;--line:#d9e3e7;--accent:#147b70;--paper:#fff;--light:#eef6f4;--amber:#865e20}*{box-sizing:border-box}body{margin:0;background:#e9eef1;color:var(--ink);font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}a{color:var(--accent)}.toolbar{background:#102c37;color:#fff;padding:15px 5%;display:flex;gap:20px;align-items:center;position:sticky;top:0;z-index:2}.toolbar b{margin-right:auto}.toolbar a{color:#c4ebe3;text-decoration:none;font-size:12px}.toolbar button{background:#d3f1e9;color:#143d38;border:0;border-radius:5px;padding:7px 16px;cursor:pointer}main{max-width:980px;margin:28px auto}.sheet{background:var(--paper);padding:38px 48px 24px;margin-bottom:24px;box-shadow:0 5px 30px #14323b0a;border:1px solid var(--line);position:relative}.section-top{display:flex;justify-content:space-between;color:var(--accent);font:600 11px/1.4 system-ui;letter-spacing:2px;margin-bottom:12px}h1{font-size:36px;line-height:1.25;letter-spacing:-1.2px;margin:16px 0}h2{font-size:27px;line-height:1.3;margin:0 0 20px}h3{font-size:15px;margin:18px 0 9px}p{margin:7px 0}.sub{color:var(--muted);font-size:12px}.badge{display:inline-flex;background:#dff2eb;color:#0e6759;border:1px solid #a5d8c8;border-radius:20px;padding:4px 13px;font-weight:600}.badge.warn{background:#fff0db;border-color:#e8c894;color:#83581b}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:22px 0}.stat{background:#f1f6f7;padding:15px;border-top:3px solid #399e90}.stat span{display:block;font-size:11px;color:var(--muted)}.stat strong{display:block;font-size:27px;line-height:1.5;letter-spacing:-.5px}.stat small{font-size:12px;font-weight:400;margin-left:4px}.note{padding:13px 16px;border-left:3px solid #5da89a;background:var(--light);margin:14px 0}.note p{font-size:12px;margin-bottom:0}.note.warn{background:#fff7eb;border-color:#c99a50}.note.danger{background:#fff0ef;border-color:#c06058}.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:12px;margin:8px 0 14px}th{text-align:left;background:#edf3f5;color:#526d79;font-size:11px;font-weight:600;padding:9px 10px}td{padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}tr:last-child td{border-bottom:0}.coverage td:first-child{font-weight:600}.chain{display:flex;align-items:center;gap:8px;margin:14px 0}.chain span{flex:1;background:#f1f6f7;border:1px solid var(--line);text-align:center;padding:10px;font-size:12px}.chain i{font-style:normal;color:var(--accent)}.chart{margin:14px 0;padding:12px 14px 4px;border:1px solid var(--line)}.chart h3{margin:0 0 4px;font-size:13px}.chart h3 small{font-weight:400;color:var(--muted)}svg{display:block;width:100%;height:auto}svg text{font:10px system-ui;fill:#617782}.two{display:grid;grid-template-columns:1fr 1fr;gap:18px}.two .stat{margin:0}.list{padding-left:18px;font-size:12px}.list li{margin:7px 0}footer{border-top:1px solid var(--line);margin-top:26px;padding-top:11px;display:flex;justify-content:space-between;color:#7a8d96;font:9px system-ui;letter-spacing:.8px}.hash{font:10px/1.5 ui-monospace,monospace;overflow-wrap:anywhere}.appendix details{margin:12px 0;border:1px solid var(--line);padding:12px}.appendix summary{cursor:pointer;font-weight:600}.appendix input{width:100%;padding:9px;border:1px solid var(--line);border-radius:5px}.appendix .table-wrap{max-height:520px;overflow:auto}.appendix th{position:sticky;top:0}.event-extra{color:var(--muted)}@media(max-width:700px){main{margin:12px}.sheet{padding:24px 18px}.metrics{grid-template-columns:1fr 1fr}.two{grid-template-columns:1fr}.toolbar a{display:none}h1{font-size:28px}.chain{flex-wrap:wrap}.chain span{min-width:80px}}@page{size:A4;margin:12mm}@media print{body{background:#fff;font-size:11px;print-color-adjust:exact;-webkit-print-color-adjust:exact}.toolbar,.appendix{display:none!important}main{margin:0;max-width:none}.sheet{border:0;box-shadow:none;margin:0;padding:5mm 3mm 0;break-after:page}.sheet:last-of-type{break-after:auto}h1{font-size:30px}h2{font-size:24px}h3{margin-top:13px}table{font-size:10px}th{font-size:10px}td,th{padding:7px 8px}.metrics{margin:16px 0;gap:9px}.stat{padding:11px}.stat strong{font-size:24px}.note{margin:11px 0;padding:10px 13px}.note p,.list{font-size:10.5px}.chart{margin:10px 0;padding:10px 12px 2px}.chart svg{max-height:147px}.sub{font-size:10px}footer{margin-top:20px}.table-wrap{overflow:visible}tr,.note,.chart,.stat{break-inside:avoid}}
  </style></head><body><nav class="toolbar"><b>测试报告 / MOTOR</b><a href="#section-1">结论</a><a href="#section-2">指标</a><a href="#section-3">HOLD 验证</a><a href="#appendix">完整记录</a><button id="print">打印 / 保存 PDF</button></nav><main>
  ${section(1,'VALIDATION REPORT',title,`
    <span class="badge ${m.status==='本次范围内通过'?'':'warn'}">${esc(m.status)}</span>
    <h1>${esc(notes.headline??(m.dry?'只读预检 · 未执行电机动作':`${axes.join(' + ')||'Motor'} / ${drives.join(' · ')||'执行证据未记录'}`))}</h1>
    <p class="sub">${esc(date(m.start))} 至 ${esc(date(report.finished_at))} · 北京时间 UTC+8</p>
    <div class="metrics">${stat('稳定性 / 运行时长',duration(m.seconds))}${stat('完整轮次',num(cycles,0),'轮')}${stat('目标验证记录',num(targets.length,0),'个')}${stat('请求发送频率',num(rate,0),'Hz')}</div>
    ${note('结论与适用范围',m.dry?'本报告只包含只读预检；没有电机动作与稳定性通过结论。':scope)}
    ${allErrors.length?note('失败 / 证据冲突',allErrors.join('；'),'danger'):''}
    <h3>测试路径</h3><div class="chain">${(notes.path??['测试客户端','WebSocket Bridge','ROS 2 / MCU','电机反馈']).map((v,i)=>`${i?'<i>→</i>':''}<span>${esc(v)}</span>`).join('')}</div>
    <h3>覆盖矩阵</h3>${table(['关节','模式','控制流','到位目标','最大保持误差 rad'],coverage.map(c=>[c.axis,c.drive,num(c.streams.length,0),num(c.targets.length,0),num(max(c.targets.map(x=>x.max_hold_error)),6)]),'coverage')}
    ${note('执行边界',notes.boundary??'结果仅代表记录中的关节、目标区间、负载及链路；不能外推至七轴联动、全行程或未测试的桌面链路。','warn')}
  `)}
  ${section(2,'PERFORMANCE & PRECISION','时序稳定性与到位精度',`
    <p class="sub">图表来源于各控制流与目标的聚合事件，不是逐帧原始时序，也不构成零丢帧证明。</p>
    ${chart('每段控制流的最大发送间隔',gaps,'ms')}
    ${chart('每个目标在保持窗口内的最大误差',errors,'rad',tol)}
    ${table(['指标','平均值','P95（最近秩）','最大值'],[['最大发送间隔 / 流 · ms',...metrics(gaps)],['最大 ACK 延迟 / 流 · ms',...metrics(ack)],['最大保持误差 / 目标 · rad',...metrics(errors)]])}
    ${table(['验收参数','记录值'],[['测试速度上限',`${num(report.speed_limit_rad_s??report.config?.speed,3)} rad/s`],['到位位置 / 速度判据',`${num(tol,3)} rad / ${num(targets[0]?.velocity_tolerance_rad_s,3)} rad/s`],['最短实际保持窗口',targets.length?`${num(Math.min(...targets.map(x=>x.hold_ms).filter(finite))/1000,3)} s`:'未记录'],['实测发送频率范围',streams.length?`${num(Math.min(...streams.map(x=>x.measured_hz).filter(finite)),3)} - ${num(max(streams.map(x=>x.measured_hz)),3)} Hz`:'未记录'],['提交帧 / 观测帧',`${num(sum(streams.map(x=>x.frames)),0)} / ${num(sum(streams.map(x=>x.observed_frames)),0)}`]])}
    <p class="sub">提交帧与观测帧统计窗口不同，不能用两者差值直接计算网络丢帧率。缺少的指标标记为“未提供”。</p>
  `)}
  ${section(3,'LEASE EXPIRY & ISOLATION','租约失效与关节隔离',`
    ${note('租约过期验证',hold?'事件记录证明：租约失效后进入 HOLD，等待窗口内保留关节使能；这不是 DISABLE 状态。':'本次报告未包含租约过期注入，不作租约失效安全结论。',hold?'':'warn')}
    ${table(['时间（北京时间）','阶段','证据'],expiry.map(x=>[date(x.time,true),phases[x.phase]??x.phase,x.phase==='expiry_injection_start'?`原租约 ${x.lease} · 保持位置 ${num(x.hold_position,6)} rad`:x.phase==='expiry_injection_resumed'?'Bridge 已恢复；暂停时长详见事件附录':x.phase==='expiry_hold_pass'?`${num(x.observed_seconds,3)} s · ${x.samples} 次检查 · 最大误差 ${num(x.max_position_error_rad,6)} rad`:'旧目标被拒绝，HOLD 仍有效']))}
    <div class="two">${stat('断连后复核',flag(post?.success))}${stat('断连后最大位置变化',num(post?.max_position_error_rad,6),'rad')}</div>
    <p class="sub">独立复核窗口：${esc(date(post?.started_at))} - ${esc(date(post?.finished_at))}；${esc(num(post?.samples,0))} 个位置样本。上述为测试时刻记录，非实时状态。</p>
    <h3>非测试关节与控制通道</h3>${table(['检查项','独立观测结果'],[['未授权轴使能',countCheck(observer?.unexpected_enabled)],['未选中通道非零控制量',countCheck(observer?.invalid_inactive_fields)],['旧整组 MIT Topic 运动帧',countCheck(observer?.legacy_non_disable_frames)],['非测试轴最大读数变化',observer?.nonselected_drift_rad?`${num(max(Object.values(observer.nonselected_drift_rad)),6)} rad`:'未提供观测']])}
    ${note('测试结束时的状态',`${finalText}${finalCaps?.fault_code===11?'。fault=11 为主动断流产生的指令丢失锁存；未清除，不代表驱动器故障，也不表示输出关闭。':''}`,'warn')}
    <p class="sub">模式切换中的显式 DISABLE 是计划内动作；租约过期窗口是否保留输出须由对应事件证明，不能用整场 DISABLE 总数推断。</p>
  `)}
  ${section(4,'FINDINGS & REGRESSION','问题发现、修复与验证记录',`
    <p class="sub">此前中断尝试单独保留，不累计进本次完整通过的时长、轮次或目标数。</p>
    ${table(['发现 / 问题','处理与结论'],history.map(x=>[x.problem,x.result]))}
    <h3>软件与部署验证</h3>${table(['验证层','结果 / 依据'],notes.checks??[['ROS 消息包测试',versions.ros?.tests!==undefined?`${versions.ros.tests} 项；失败 ${versions.ros.failures}`:'未提供'],['Bridge ROS 回归',versions.bridge?.ros_regression_tests!==undefined?`${versions.bridge.ros_regression_tests} 项；失败 ${versions.bridge.ros_regression_failures}`:'未提供'],['本机单元测试 / CI','未提供具体证据']])}
    <h3>测试参数与运动范围</h3>${table(['关节','本次目标最小 / 最大 rad','MIT Kp / Kd'],axes.map(axis=>{const ts=targets.filter(x=>(x.axis??report.joint)===axis).map(x=>x.target).filter(finite);const gains=report.mit_gains?.[axis]??versions.test_mit_gains?.[axis];return [axis,ts.length?`${num(Math.min(...ts),6)} / ${num(Math.max(...ts),6)}`:'未记录',gains?`${gains.kp} / ${gains.kd}`:'未记录'];}))}
    <p class="sub">joint7 的数值遵循本次测试所使用的电机角度坐标；不直接等同于 URDF 夹爪平移距离。测试增益与速度不修改产品默认值。</p>
  `)}
  ${section(5,'TRACEABILITY & LIMITATIONS','版本追溯与验证边界',`
    ${table(['组件','版本 / 标识'],[['固件协议 / 配置',`${versions.firmware?.protocol??'未提供'} / ${versions.firmware?.profile??'未提供'}`],['固件提交',versions.firmware?.merged_commit],['ROS 提交',versions.ros?.merged_commit],['Bridge build ID',versions.bridge?.build_id??report.bridge?.bridge_build_id],['桌面集成提交',versions.desktop?.integration_commit],['模式 STOP 重试提交',versions.stop_retry_merged_commit],['测试 STOP 重试提交',versions.test_stop_retry_merged_commit]])}
    <h3>制品校验</h3>${table(['制品','SHA-256'],[['固件',versions.firmware?.bin_sha256],['桌面应用',versions.desktop?.binary_sha256],['URDF',report.urdf_sha256??summary.files_sha256?.['configured.urdf']],['原始结果',summary.files_sha256?.['report.json']]],'hash')}
    <h3>限制与未覆盖项</h3><ul class="list">${(notes.limitations??summary.limitations??['未提供独立的覆盖边界说明；请以原始测试 scope 和实际事件为准。']).map(x=>`<li>${esc(x)}</li>`).join('')}</ul>
    ${note('记录使用说明','本报告由原始事件生成。HTML 附录包含全部目标、控制流和事件记录，可搜索和展开；打印版保留五页分析正文。缺失观测不补零、不自动标记通过。')}
  `)}
  <section class="sheet appendix" id="appendix"><div class="section-top"><span>COMPLETE EVIDENCE</span><span>APPENDIX</span></div><h2>完整测试记录</h2><p class="sub">原始记录共 ${events.length} 条。输入关节、模式、轮次或关键词过滤展开的表格；此附录仅在 HTML 中显示。</p><input id="filter" type="search" placeholder="搜索 joint7、POS_VEL、轮次、错误…" aria-label="搜索完整记录">
    <details><summary>全部目标验证 · ${targets.length} 条</summary>${table(['时间','轮次','关节','模式','目标 rad','实际 rad','保持最大误差 rad','保持 ms','到位耗时 ms'],targets.map(x=>[date(x.time,true),x.cycle,x.axis??report.joint,x.drive,num(x.target,6),num(x.actual,6),num(x.max_hold_error,6),num(x.hold_ms,1),num(x.elapsed_ms,1)]),'filterable')}</details>
    <details><summary>全部控制流统计 · ${streams.length} 条</summary>${table(['轮次','关节','模式','提交帧','观测帧','实测 Hz','最大间隔 ms','最大 ACK ms'],streams.map(x=>[x.cycle,x.axis??report.joint,x.drive,x.frames,x.observed_frames,num(x.measured_hz,3),num(x.max_send_gap_ms,3),num(x.max_ack_ms,3)]),'filterable')}</details>
    <details><summary>完整事件时间线 · ${events.length} 条</summary>${table(['时间','阶段','关节 / 轮次','记录'],events.map(x=>[date(x.time),phases[x.phase]??x.phase,`${x.axis??report.joint??''} / ${x.cycle??'-'}`,Object.entries(x).filter(([k])=>!['time','phase','axis','cycle'].includes(k)).map(([k,v])=>`${k}: ${typeof v==='object'?JSON.stringify(v):v}`).join(' · ')]),'filterable')}</details>
    <p class="sub">原始 JSON 与日志仍作为审计证据保存；日常查看和交付使用本报告。</p>
  </section></main><script>document.getElementById('print').addEventListener('click',()=>window.print());document.getElementById('filter').addEventListener('input',e=>{const q=e.target.value.toLowerCase();document.querySelectorAll('.filterable tbody tr').forEach(row=>{row.hidden=!row.textContent.toLowerCase().includes(q);});});</script></body></html>`;
  return html;
}

export async function writeMotorReport(path, report, evidence={}) {
  const html=renderMotorReport(report,evidence);
  await writeFile(path,html,'utf8');
  return path;
}

export async function printReportPdf(html, output, chrome) {
  const candidates=[chrome,process.env.CHROME_BINARY,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean);
  let binary;
  for(const c of candidates){try{await access(c);binary=c;break;}catch{}}
  if(!binary)throw new Error('PDF export needs Chrome/Chromium; use --chrome or print the HTML in a browser');
  if(resolve(html)===resolve(output))throw new Error('PDF output cannot overwrite HTML');
  const profile=await mkdtemp(join(tmpdir(),'motor-report-chrome-'));
  try {
    await new Promise((res,rej)=>{
      const child=spawn(binary,['--headless','--disable-gpu',`--user-data-dir=${profile}`,'--no-pdf-header-footer',`--print-to-pdf=${resolve(output)}`,pathToFileURL(resolve(html)).href],{stdio:'ignore'});
      const timer=setTimeout(()=>{child.kill('SIGKILL');rej(new Error('PDF export timed out'));},30000);
      child.once('error',e=>{clearTimeout(timer);rej(e);});child.once('exit',code=>{clearTimeout(timer);code===0?res():rej(new Error(`PDF export failed: ${code}`));});
    });
    await access(output);
  } finally {await rm(profile,{recursive:true,force:true});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const {values:v}=parseArgs({options:Object.fromEntries(['input','output','summary','versions','observer','post','notes','pdf','chrome'].map(k=>[k,{type:'string'}]))});
    if(!v.input)throw new Error('--input requires a Motor result JSON');
    const input=resolve(v.input),output=resolve(v.output??htmlPathFor(input));
    const sources=['input','summary','versions','observer','post','notes'].filter(k=>v[k]).map(k=>resolve(v[k]));
    if(sources.includes(output)||(v.pdf&&(sources.includes(resolve(v.pdf))||resolve(v.pdf)===output)))throw new Error('Output cannot overwrite source evidence');
    const report=JSON.parse(await readFile(input,'utf8')),evidence={};
    for(const key of ['summary','versions','observer','post','notes'])if(v[key])evidence[key]=JSON.parse(await readFile(v[key],'utf8'));
    await writeMotorReport(output,report,evidence);console.log(`可读测试报告：${output}`);
    if(v.pdf){await printReportPdf(output,v.pdf,v.chrome);console.log(`PDF 测试报告：${resolve(v.pdf)}`);}
  }catch(e){console.error(String(e));process.exitCode=1;}
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {JSDOM} from 'jsdom';
import {reportModel,renderMotorReport,writeMotorReport,htmlPathFor} from './motor-test-report.mjs';

const fixture=()=>({execute:true,success:true,started_at:'2026-12-02T15:59:00Z',finished_at:'2026-12-02T16:01:00Z',joint:'joint1',completed_cycles:1,config:{rate:100,speed:.2},events:[
  {phase:'target',cycle:1,drive:'MIT',time:'2026-12-02T16:00:00Z',target:.1,actual:.105,max_hold_error:.005,position_tolerance_rad:.01,velocity_tolerance_rad_s:.01,hold_ms:1501,elapsed_ms:2100},
  {phase:'stream',cycle:1,drive:'MIT',frames:200,observed_frames:199,measured_hz:99.9,max_send_gap_ms:12,max_ack_ms:20}
]});
test('report derives totals from events, preserves China date rollover and labels missing evidence',()=>{
  const r=fixture(),m=reportModel(r),html=renderMotorReport(r);
  assert.equal(m.status,'本次范围内通过');assert.equal(m.seconds,120);assert.equal(m.coverage[0].targets.length,1);
  assert.match(html,/2026-12-03 00:01:00/);assert.match(html,/全部目标验证 · 1 条/);
  assert.match(html,/未提供观测/);assert.match(html,/未验证/);assert.match(html,/未包含租约过期注入/);
  assert.doesNotMatch(html,/NaN|Infinity/);
});
test('dry run, incomplete and failed runs cannot appear as completed hardware passes',()=>{
  assert.equal(reportModel({...fixture(),execute:false}).status,'只读预检通过');
  assert.equal(reportModel({...fixture(),finished_at:undefined}).status,'未完成');
  for(const patch of [{success:false},{error:'failed'},{stop_error:'not stopped'},{cleanup_error:'unconfirmed'}])assert.equal(reportModel({...fixture(),...patch}).status,'未通过');
  assert.equal(reportModel({...fixture(),events:[]}).status,'执行证据不足');
  assert.equal(reportModel({...fixture(),events:[...fixture().events,{phase:'stream_failed'}]}).status,'未通过');
});
test('conflicting supplemental totals and failed independent checks are visible failures',()=>{
  for(const evidence of [{summary:{targets_passed:2}},{summary:{mode_streams:4}},{observer:{unexpected_enabled:2}},{post:{success:false}}]){
    const m=reportModel(fixture(),evidence);assert.equal(m.status,'未通过');assert.ok(m.contradictions.length);
  }
});
test('stale or different-boot post-disconnect evidence cannot verify this run',()=>{
  const r=fixture();r.events.unshift({phase:'preflight',boot:'123'});
  assert.equal(reportModel(r,{post:{success:true,final_caps:{boot_id:'456'}}}).status,'未通过');
  assert.equal(reportModel(r,{post:{success:true,finished_at:'2026-12-01T00:00:00Z'}}).status,'未通过');
});
test('single-mode headline and searchable appendix preserve actual coverage',()=>{
  const r=fixture();r.events.push({...r.events[0],axis:'joint7',drive:'POS_VEL'});
  const single=new JSDOM(renderMotorReport(fixture()));assert.match(single.window.document.querySelector('h1').textContent,/joint1 \/ MIT$/);single.window.close();
  const dom=new JSDOM(renderMotorReport(r),{runScripts:'dangerously'});
  const input=dom.window.document.getElementById('filter');input.value='joint7';input.dispatchEvent(new dom.window.Event('input'));
  const rows=[...dom.window.document.querySelectorAll('.filterable tbody tr')];
  assert.ok(rows.some(x=>!x.hidden));assert.ok(rows.filter(x=>!x.hidden).every(x=>x.textContent.includes('joint7')));
  input.value='';input.dispatchEvent(new dom.window.Event('input'));assert.ok(rows.every(x=>!x.hidden));dom.window.close();
});
test('log text and metadata are escaped, not executed or used as chart coordinates',()=>{
  const r=fixture();r.error='</script><img src=x onerror=alert(1)>';r.events.push({phase:'target',target:'<svg onload=x>',max_hold_error:NaN});
  const html=renderMotorReport(r,{notes:{title:'<script>alert(2)</script>',history:[{problem:'<iframe>',result:'" onmouseover=x'}]}});
  assert.ok(!html.includes('<img src=x'));assert.ok(!html.includes('<iframe>'));assert.ok(!html.includes('<script>alert'));
  assert.match(html,/&lt;img/);assert.doesNotMatch(html,/points="[^"]*(NaN|Infinity)/);
});
test('HOLD evidence is historical and fault 11 is disclosed without claiming output disabled',()=>{
  const r=fixture();r.events.push({phase:'expiry_hold_pass',observed_seconds:15,max_position_error_rad:0,final:{mode:0,enabled_joint_mask:1,lease_id:0,fault_code:11}});
  const html=renderMotorReport(r);assert.match(html,/fault=11/);assert.match(html,/非实时状态/);assert.match(html,/这不是 DISABLE/);
});
test('standalone report writes readable HTML; CLI refuses overwriting source evidence',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'motor-report-test-'));
  try{
    const source=join(dir,'result.json');await writeFile(source,JSON.stringify(fixture()));
    assert.equal(htmlPathFor(source),join(dir,'result.html'));assert.equal(htmlPathFor(join(dir,'data')),join(dir,'data.html'));
    await writeMotorReport(htmlPathFor(source),fixture());assert.match(await readFile(htmlPathFor(source),'utf8'),/<!doctype html>/);
    const run=spawnSync(process.execPath,['scripts/motor-test-report.mjs','--input',source,'--output',source],{encoding:'utf8'});
    assert.equal(run.status,1);assert.match(run.stderr,/overwrite/);assert.deepEqual(JSON.parse(await readFile(source)),fixture());
  }finally{await rm(dir,{recursive:true,force:true});}
});

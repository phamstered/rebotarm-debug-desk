import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arrivalSatisfied, checkAckWindow, settings, joint1Range, makePlan, checkCaps, checkWire, command, stopped, stop, run } from './motor-joint1-e2e.mjs';
test('arrival uses inclusive 0.01 rad and 0.01 rad/s, not the old 0.03 rad band', () => {
  for (const q of [-0.01, 0, 0.01]) assert.ok(arrivalSatisfied(q, 0, 0.01));
  assert.ok(arrivalSatisfied(0.31,0.3,0));
  assert.equal(arrivalSatisfied(0.310000001,0.3,0),false);
  for (const [q,v] of [[0.010001,0],[-0.010001,0],[0.019,0],[0,0.010001],[0,-0.010001],[NaN,0],[0,Infinity]]) assert.equal(arrivalSatisfied(q,0,v),false);
});
const xml = '<robot name="test"><joint name="joint1" type="revolute"><limit lower="-2.8" upper="2.8" velocity="1"/></joint><ros2_control><joint name="joint1"/></ros2_control></robot>';
const caps = () => ({ supported: true, fresh: true, age_ms: 250, protocol_version: 4, boot_id: '1', control_epoch: 1, stamp_ns: '1', source_id: '2', owner_source_id: '0', lease_id: 0, selected_joint_mask: 0, enabled_joint_mask: 0, verified_joint_mask: 127, pos_vel_supported_mask: 127, mode: 3, fault_code: 0, error_code: 0, reject_code: 0, disabled_verified: true, switching: false, control_modes: Array(7).fill('MIT'), position_min: [-2.7], position_max: [2.7], velocity_limit_max: [1], last_command_sequence: 0 });
test('only direct joint1 URDF limits intersect firmware; malformed/model ambiguity fails closed', () => {
  assert.deepEqual(joint1Range(xml, caps()), { min: -2.7, max: 2.7, velocity: 0.1, urdf: { min: -2.8, max: 2.8, velocity: 1 } });
  for (const bad of [xml.replace('lower="-2.8"', ''), xml.replace('upper="2.8"', 'upper="NaN"'), xml.replace('revolute', 'continuous'), xml.replace('</joint>', '<mimic joint="joint2"/></joint>'), xml.replace('</robot>', '<joint name="joint1" type="revolute"/></robot>'), '<robot>']) assert.throws(() => joint1Range(bad, caps()));
  assert.throws(() => joint1Range(xml, {...caps(), position_min: [3]}));
  for (const value of [null, undefined, '-2.7', NaN]) assert.throws(() => joint1Range(xml, {...caps(), position_min: [value]}));
});
test('near-limit planning remains bounded; never accepts nonfinite/outside start', () => {
  const range = joint1Range(xml, caps());
  for (const start of [-2.7, 0, 2.7]) assert.ok(makePlan(start, range).every(q => q >= range.min && q <= range.max));
  for (const start of [-3, 3, NaN, Infinity]) assert.throws(() => makePlan(start, range));
});
test('commands have hardcoded mask=1 and zero inactive channels; invalid lease/limits refused', () => {
  const range = joint1Range(xml, caps());
  const owned = {...caps(), selected_joint_mask: 1, lease_id: 7, owner_source_id: '2'};
  for (const mode of ['MIT', 'POS_VEL']) { const p = command(mode, 0.2, range, owned); assert.equal(p.active_joint_mask, 1); assert.deepEqual(p.position.slice(1), Array(6).fill(0)); }
  assert.throws(() => command('POS_VEL', 0, range, caps()));
  assert.throws(() => command('POS_VEL', 0, range, {...owned, selected_joint_mask: 3}));
  for (const q of [2.8, NaN]) assert.throws(() => command('MIT', q, range));
  assert.throws(() => command('other', 0, range));
});
test('freshness, fault, reboot and other enabled axes stop admission', () => {
  checkCaps(caps(), '1'); assert.ok(stopped(caps()));
  for (const patch of [{fresh: false}, {age_ms: 1500}, {fault_code: 7}, {error_code: 10}, {enabled_joint_mask: 2}, {boot_id: '3'}, {verified_joint_mask: 0}]) assert.throws(() => checkCaps({...caps(), ...patch}, '1'));
  for (const patch of [{lease_id: 1}, {enabled_joint_mask: 1}, {disabled_verified: false}, {switching: true}]) assert.ok(!stopped({...caps(), ...patch}));
});
test('observed ROS frames detect any non-joint1 channel and nonzero DISABLE', () => {
  const frame = { mode: 1, position: [0.2,0,0,0,0,0,0], velocity: Array(7).fill(0), kp: [8,0,0,0,0,0,0], kd: [2,0,0,0,0,0,0], effort: Array(7).fill(0) };
  checkWire('/stm32/joint_commands_masked', {...frame, active_joint_mask:1});
  assert.throws(() => checkWire('/stm32/joint_commands', frame), /Legacy/);
  assert.throws(() => checkWire('/stm32/joint_commands_masked', {...frame, active_joint_mask:3}), /mask/);
  assert.throws(() => command('MIT', 0, joint1Range(xml, caps()), {...caps(), protocol_version:3}), /protocol v4/);
  assert.throws(() => checkWire('/stm32/joint_commands', {...frame, position: [0.2,0.1,0,0,0,0,0]}));
  assert.throws(() => checkWire('/stm32/joint_commands', {...frame, mode: 3}));
  assert.throws(() => checkWire('/stm32/joint_commands_v2', {...frame, active_joint_mask: 3}));
});
class FakeLink {
  constructor() { this.ready = Promise.resolve(); this.c = caps(); this.position = 0.4; this.samples = new Map(['caps','/stm32/status','/stm32/joint_states'].map(x => [x, {data: this.c}])); this.wire = []; this.requests = []; this.seq = 0; this.error = null; }
  sample() { return this.c; }
  health(boot) { if(this.error) throw this.error; checkCaps(this.c, boot); return {c:this.c, position:this.position, velocity:0, joints:{name:['joint1','joint2'],position:[this.position,0]}}; }
  async wait(predicate) { assert.ok(predicate()); }
  close() { this.closed = true; }
  async request(p) {
    this.requests.push(p); this.c = {...this.c, stamp_ns: String(++this.seq)}; this.samples.set('caps', {data:this.c});
    if(p.op === 'topic_info') return {topic_info:{publishers:[{node_name:'easy_debug_bridge'}],subscriptions:[{node_name:'stm32h723_motor_bridge'}]}};
    if(p.op === 'controllers_info') return {controllers:[]};
    if(p.op === 'motor_set_control_mode') { this.c = {...this.c, control_epoch:this.c.control_epoch+1, operation_state:2, operation_id:this.seq, control_modes:[p.control_mode,...Array(6).fill('MIT')], owner_source_id:p.control_mode==='MIT'?'0':'2'}; return {op:'motor_set_control_mode_result', terminal:true, motor_control:this.c}; }
    if(p.op === 'motor_control_lease') { Object.assign(this.c,{lease_id:8,selected_joint_mask:1,owner_source_id:'2'}); return {motor_control:this.c}; }
    if(p.op === 'joint_command' || p.op === 'motor_command_v2') {
      Object.assign(this.c,{mode:p.mode,enabled_joint_mask:p.mode===3?0:1,disabled_verified:p.mode===3,last_command_sequence:this.seq});
      if(p.mode===3) { this.c.lease_id=0; if(this.failStop) this.c.disabled_verified=false; }
      else { if(this.breakStream) throw new Error('injected control failure'); this.position=p.position[0]; }
      this.wire.push({topic:p.op==='joint_command'?(p.mode===3?'/stm32/joint_commands':'/stm32/joint_commands_masked'):'/stm32/joint_commands_v2',mode:p.mode,sequence:this.seq});
      const sequence=this.seq;
      if(this.ackDelay && p.mode!==3) await new Promise(resolve=>setTimeout(resolve,this.ackDelay));
      return {op:p.op==='joint_command'?'joint_command_ack':'motor_command_v2_ack',sequence};
    }
    return {};
  }
}
async function fixture(fn) { const dir=await mkdtemp(join(tmpdir(),'joint1-e2e-')); try { const urdf=join(dir,'robot.urdf'), report=join(dir,'result.json'); await writeFile(urdf,xml); await fn({port:18765,urdf,report,cycles:1,execute:false,confirmedSafe:false}); } finally { await rm(dir,{recursive:true,force:true}); } }
test('default dry run cannot configure, enable or disable hardware; explicit confirmation required', async () => fixture(async options => {
  const link=new FakeLink(); const report=await run(options,()=>link); assert.ok(report.success); assert.ok(link.closed);
  assert.ok(link.requests.every(p=>['subscribe','motor_capabilities','topic_info','controllers_info'].includes(p.op)));
  assert.match(await readFile(options.report.replace(/\.json$/,'.html'),'utf8'),/只读预检通过/);
  await assert.rejects(run({...options,execute:true},()=>{throw Error('must not connect');}),/confirmed-safe/);
}));
test('already-enabled hardware is refused without taking over or sending DISABLE', async () => fixture(async options => {
  const link=new FakeLink(); link.c.mode=1; link.c.enabled_joint_mask=1;
  await assert.rejects(run({...options,execute:true,confirmedSafe:true},()=>link),/already owned/);
  assert.ok(!link.requests.some(p=>p.op==='joint_command'));
}));
test('stream error records failure and always attempts verified DISABLE', async () => fixture(async options => {
  const link=new FakeLink(); link.breakStream=true;
  await assert.rejects(run({...options,execute:true,confirmedSafe:true},()=>link),/injected control failure/);
  assert.ok(link.requests.some(p=>p.mode===3)); const report=JSON.parse(await readFile(options.report)); assert.equal(report.success,false); assert.equal(report.final_disabled_verified,true);
  assert.match(await readFile(options.report.replace(/\.json$/,'.html'),'utf8'),/未通过/);
}));
test('orchestrates MIT and POS_VEL movement, hold, continuous retarget and final MIT/DISABLE', {timeout:30000}, async () => fixture(async options => {
  const link=new FakeLink(); const report=await run({...options,execute:true,confirmedSafe:true},()=>link);
  assert.equal(report.events.filter(x=>x.phase==='target').length,6);
  assert.deepEqual(report.events.filter(x=>x.phase==='mode').map(x=>x.drive),['MIT','POS_VEL','MIT']);
  assert.equal(report.final_disabled_verified,true); assert.equal(link.c.mode,3);
  const streams=report.events.filter(x=>x.phase==='stream');
  assert.deepEqual(streams.map(x=>x.drive),['MIT','POS_VEL']);
  assert.ok(streams.every(x=>x.observed_frames>30));
  assert.ok(!link.wire.some(x=>x.topic==='/stm32/joint_commands' && x.mode!==3));
  assert.ok(link.requests.filter(p=>p.mode===1).every(p=>p.active_joint_mask===1));
}));

test('failed stop proof is a failed report, never a successful cleanup', async () => fixture(async options => {
  const link=new FakeLink(); link.breakStream=true; link.failStop=true;
  await assert.rejects(run({...options,execute:true,confirmedSafe:true},()=>link));
  const report=JSON.parse(await readFile(options.report)); assert.equal(report.success,false); assert.ok(report.stop_error); assert.notEqual(report.final_disabled_verified,true);
}));
test('interrupt stops a running test and cannot continue into the next mode', async () => fixture(async options => {
  const link=new FakeLink(); const timer=setTimeout(()=>process.emit('SIGINT'),300);
  try { await assert.rejects(run({...options,execute:true,confirmedSafe:true},()=>link),/interrupted/); }
  finally { clearTimeout(timer); }
  assert.ok(link.requests.some(p=>p.mode===3)); assert.equal(link.requests.filter(p=>p.op==='motor_set_control_mode').length,1);
  const report=JSON.parse(await readFile(options.report)); assert.equal(report.final_disabled_verified,true);
}));

test('POS_VEL-only diagnosis cannot issue MIT motion and explicitly reports limited coverage', {timeout:15000}, async () => fixture(async options => {
  const link=new FakeLink(); link.ackDelay=45; link.wire=Array.from({length:20000},()=>({topic:'/stm32/joint_commands',mode:3,sequence:0}));
  const report=await run({...options,drive:'POS_VEL',execute:true,confirmedSafe:true,rate:100,amplitude:0.3,speed:0.2},()=>link);
  assert.equal(report.completed_cycles,1); assert.equal(report.config.rate,100);
  const stream=report.events.find(x=>x.phase==='stream'); assert.equal(stream.requested_hz,100); assert.ok(stream.measured_hz>80 && stream.frames>100);
  assert.deepEqual(report.drives,['POS_VEL']); assert.equal(report.events.filter(x=>x.phase==='target').length,3);
  assert.ok(!link.requests.some(p=>p.op==='joint_command' && p.mode!==3));
  await assert.rejects(run({...options,drive:'joint2'},()=>{throw Error('must not connect');}),/drive must/);
}));

test('soak parameters remain finite, bounded and constrained by URDF/firmware', () => {
  assert.deepEqual(settings({amplitude:0.3,speed:0.2,rate:100}),{amplitude:0.3,speed:0.2,rate:100});
  for(const patch of [{amplitude:NaN},{amplitude:0.51},{speed:Infinity},{speed:0.21},{speed:0},{rate:101},{rate:99.5}]) assert.throws(()=>settings(patch));
  const range=joint1Range(xml,{...caps(),velocity_limit_max:[0.15]},0.2);
  assert.equal(range.velocity,0.15);
  assert.deepEqual(makePlan(0.4,range,0.3),[0.10000000000000003,0.7,0.4]);
  assert.ok(makePlan(2.7,range,0.3).every(q=>q<=2.7 && q>=-2.7));
});
test('50-cycle selection can be preflighted without executing any hardware mutation', async () => fixture(async options => {
  const link=new FakeLink(); const report=await run({...options,cycles:50,rate:100,speed:0.2,amplitude:0.3},()=>link);
  assert.equal(report.cycles,50); assert.equal(report.completed_cycles,0);
  assert.ok(link.requests.every(p=>['subscribe','motor_capabilities','topic_info','controllers_info'].includes(p.op)));
  await assert.rejects(run({...options,cycles:51},()=>link),/cycles must/);
}));
test('each POS_VEL cycle restores MIT before marking progress complete', {timeout:20000}, async () => fixture(async options => {
  const link=new FakeLink(); const report=await run({...options,cycles:2,drive:'POS_VEL',execute:true,confirmedSafe:true,rate:100,speed:0.2},()=>link);
  assert.equal(report.completed_cycles,2);
  assert.deepEqual(report.events.filter(x=>x.phase==='mode').map(x=>[x.cycle,x.drive]),[[1,'POS_VEL'],[1,'MIT'],[2,'POS_VEL'],[2,'MIT']]);
  const disk=JSON.parse(await readFile(options.report));assert.equal(disk.completed_cycles,2);assert.ok(disk.success && disk.final_disabled_verified);
}));

test('100 Hz ACK capacity scales with unchanged 80 ms time budget', () => {
  checkAckWindow([0,10,20,30],40,100);
  assert.throws(()=>checkAckWindow([0,20,40,60],70,50),/backlog/);
  checkAckWindow([0,10,20,30,40,50,60],70,100);
  assert.throws(()=>checkAckWindow([0,10,20,30,40,50,60,70],75,100),/backlog/);
  assert.throws(()=>checkAckWindow([0],80,100),/80 ms/);
  assert.throws(()=>checkAckWindow([0],80,50),/80 ms/);
});

test('ACKs older than the time budget abort and preserve verified stop', async () => fixture(async options => {
  const link=new FakeLink();link.ackDelay=100;
  await assert.rejects(run({...options,drive:'POS_VEL',execute:true,confirmedSafe:true,rate:100},()=>link),/ACK/);
  const report=JSON.parse(await readFile(options.report));assert.equal(report.completed_cycles,0);assert.ok(report.final_disabled_verified);assert.equal(report.success,false);
  assert.equal(report.runtime.platform,process.platform);
  const failure=report.events.find(e=>e.phase==='stream_failed');
  assert.ok(failure.frames>0 && failure.max_send_gap_ms>=0 && failure.pending_ack_count>0);
  assert.match(failure.error,/ACK/);
}));

function fastClock() { let time=0; return {now:()=>time,sleep:async ms=>{time+=ms;}}; }
test('STOP retries lost first frame and still requires fresh sequence proof', async () => {
  const link=new FakeLink(), original=link.request.bind(link);let stops=0;
  link.request=async p=>{const before={...link.c};const ack=await original(p);if(p.mode===3&&++stops===1){link.c=before;link.samples.set('caps',{data:before});}return ack;};
  const events=[];await stop(link,'1',(phase,data)=>events.push({phase,...data}),fastClock());
  assert.equal(stops,2);assert.equal(events.at(-1).attempts,2);
  assert.ok(events[1].sequence>events[0].sequence);
  assert.ok(link.requests.every(p=>p.mode===3&&p.active_joint_mask===0&&p.position.every(v=>v===0)&&p.velocity===0&&p.kp===0&&p.kd===0&&p.effort===0));
});
test('STOP missing sequence proof reaches bounded deadline without declaring success', async () => {
  const link=new FakeLink();link.request=async p=>{link.requests.push(p);return {sequence:++link.seq};};
  await assert.rejects(stop(link,'1',()=>{},fastClock()),/deadline exceeded/);
  assert.equal(link.requests.length,24);assert.equal(link.c.last_command_sequence,0);
});
test('STOP refuses changed boot or epoch before retry', async () => {
  for(const patch of [{boot_id:'other'},{control_epoch:2}]){
    const link=new FakeLink();const original=link.request.bind(link);
    link.request=async p=>{const ack=await original(p);Object.assign(link.c,patch);return ack;};
    await assert.rejects(stop(link,'1',()=>{},fastClock()),/identity changed/);
    assert.equal(link.requests.length,1);
  }
});

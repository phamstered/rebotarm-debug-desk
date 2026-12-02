/** Opt-in hardware E2E: WebSocket -> Bridge -> ROS -> firmware -> joint1 feedback.
 * No desktop UI automation and no automatic hardware execution in npm test.
 */
import assert from 'node:assert/strict';
import { writeMotorReport, htmlPathFor } from './motor-test-report.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { JSDOM } from 'jsdom';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => performance.now();
const fail = (condition, message) => assert.ok(condition, message);
const fields = ['/stm32/joint_states', '/stm32/status', '/stm32/joint_commands', '/stm32/joint_commands_v2', '/stm32/joint_commands_masked'];
const types = ['sensor_msgs/msg/JointState', 'microros_stm32h723_bridge/msg/HardwareStatus', 'microros_stm32h723_bridge/msg/JointCommand', 'microros_stm32h723_bridge/msg/JointCommandV2', 'microros_stm32h723_bridge/msg/JointCommandMasked'];
export function arrivalSatisfied(position, target, velocity) {
  return [position, target, velocity].every(Number.isFinite) && Math.abs(position - target) <= 0.01 + 1e-12 && Math.abs(velocity) <= 0.01;
}
export function settings(options = {}) {
  const amplitude = options.amplitude ?? 0.12, speed = options.speed ?? 0.1, rate = options.rate ?? 50;
  fail(Number.isFinite(amplitude) && amplitude >= 0.06 && amplitude <= 0.5, 'amplitude must be 0.06..0.5 rad');
  fail(Number.isFinite(speed) && speed > 0 && speed <= 0.2, 'test speed must be >0 and <=0.2 rad/s');
  fail(Number.isInteger(rate) && rate >= 10 && rate <= 100, 'rate must be 10..100 Hz');
  return { amplitude, speed, rate };
}
export function checkAckWindow(sentTimes, at, rate) {
  settings({rate});
  const budgetMs = 80; // Original 4 in-flight frames at 50 Hz.
  fail(sentTimes.length < Math.ceil(rate * budgetMs / 1000), 'Control ACK backlog');
  fail(sentTimes.every(sent => at - sent < budgetMs), 'Control ACK exceeded 80 ms');
}
export function joint1Range(xml, caps, requestedSpeed = 0.1) {
  settings({speed: requestedSpeed});
  const dom = new JSDOM('');
  try {
    const doc = new dom.window.DOMParser().parseFromString(xml, 'application/xml');
    fail(!doc.querySelector('parsererror') && doc.documentElement.tagName === 'robot', 'Invalid URDF');
    const joints = [...doc.documentElement.children].filter(x => x.tagName === 'joint' && x.getAttribute('name') === 'joint1');
    fail(joints.length === 1 && joints[0].getAttribute('type') === 'revolute' && !joints[0].querySelector('mimic'), 'Need one independent revolute joint1');
    const limits = [...joints[0].children].filter(x => x.tagName === 'limit');
    fail(limits.length === 1, 'Missing unique joint1 limit');
    const number = name => { const raw = limits[0].getAttribute(name); fail(raw?.trim(), `Missing ${name}`); return Number(raw); };
    const urdf = { min: number('lower'), max: number('upper'), velocity: number('velocity') };
    fail([caps.position_min?.[0], caps.position_max?.[0], caps.velocity_limit_max?.[0]].every(Number.isFinite), 'Missing numeric firmware limits');
    const min = Math.max(urdf.min, caps.position_min?.[0]), max = Math.min(urdf.max, caps.position_max?.[0]);
    const velocity = Math.min(requestedSpeed, urdf.velocity, caps.velocity_limit_max?.[0]);
    fail([min, max, velocity].every(Number.isFinite) && min < max && velocity > 0, 'Invalid URDF/firmware intersection');
    return { min, max, velocity, urdf };
  } finally { dom.window.close(); }
}
export function makePlan(start, range, amplitude = 0.12) {
  settings({amplitude});
  fail(Number.isFinite(start) && start >= range.min && start <= range.max, 'Initial joint1 outside effective range');
  const margin = 0.02, delta = amplitude;
  fail(range.max - range.min >= 2 * (margin + delta), "Insufficient range for bounded round trip");
  const center = Math.max(range.min + margin + delta, Math.min(range.max - margin - delta, start));
  const targets = [center - delta, center + delta, start];
  fail(targets.every(x => x >= range.min && x <= range.max) && targets[1] - targets[0] >= 0.12 - 1e-9, 'Insufficient test travel');
  return targets;
}
export function stopped(c) { return c?.fresh && c.disabled_verified === true && c.mode === 3 && c.enabled_joint_mask === 0 && c.lease_id === 0 && !c.switching; }
export function checkCaps(c, boot) {
  fail(c?.supported && c.fresh && c.age_ms < 1500 && c.protocol_version >= 2, 'Missing/stale V2 capabilities');
  fail(!boot || c.boot_id === boot, 'Firmware rebooted');
  fail(c.fault_code === 0 && c.error_code === 0, 'Firmware fault or transaction error');
  fail(Number.isInteger(c.enabled_joint_mask) && (c.enabled_joint_mask & ~1) === 0, 'A non-joint1 axis is enabled');
  fail((c.verified_joint_mask & 1) === 1 && (c.pos_vel_supported_mask & 1) === 1, 'joint1 mode not verified/supported');
}
export function command(drive, position, range, c) {
  fail(['MIT', 'POS_VEL'].includes(drive), 'Unknown drive');
  fail(Number.isFinite(position) && position >= range.min && position <= range.max, 'Target outside effective range');
  const base = { mode: 1, active_joint_mask: 1, position: [position, 0, 0, 0, 0, 0, 0], confirmation: 'ARMED' };
  if (drive === 'MIT') fail(c?.protocol_version === 4, 'joint1 MIT requires masked MIT protocol v4');
  if (drive === 'MIT') return { ...base, op: 'joint_command', velocity: 0, kp: 8, kd: 2, effort: 0 };
  fail(c?.lease_id > 0 && c.source_id === c.owner_source_id && c.selected_joint_mask === 1, 'Missing exclusive joint1 lease');
  return { ...base, op: 'motor_command_v2', boot_id: c.boot_id, control_epoch: c.control_epoch, lease_id: c.lease_id, control_mode: drive, pos_vel: { velocity_limit: [range.velocity, 0, 0, 0, 0, 0, 0] } };
}
export function checkWire(topic, data) {
  if (topic.endsWith('/joint_commands')) fail(data.mode === 3, 'Legacy full-arm MIT command detected');
  if (topic.endsWith('_masked') && data.mode !== 3) fail(data.active_joint_mask === 1, 'Unexpected MIT mask');
  const keys = topic.endsWith('_v2') ? ['position', 'velocity_limit'] : ['position', 'velocity', 'kp', 'kd', 'effort'];
  if (topic.endsWith('_v2')) fail(data.active_joint_mask === 1 && data.control_mode === 2, 'Unexpected V2 mask/mode');
  for (const key of keys) fail(Array.isArray(data[key]) && data[key].length === 7 && data[key].every(Number.isFinite) && data[key].slice(data.mode === 3 ? 0 : 1).every(v => v === 0), `Non-joint1/nonzero DISABLE channel: ${key}`);
}
export class Link {
  constructor(url) {
    this.ws = new WebSocket(url); this.pending = new Map(); this.samples = new Map(); this.id = 0; this.wire = []; this.error = null;
    this.ready = new Promise((resolve, reject) => { this.ws.addEventListener('open', resolve, { once: true }); this.ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true }); });
    this.ws.addEventListener('message', e => {
      try {
        const m = JSON.parse(String(e.data));
        if (m.motor_control) {
          // Duplicate source stamps must not renew feedback freshness.
          const old = this.samples.get('caps');
          if (!old || old.data.stamp_ns !== m.motor_control.stamp_ns) this.samples.set('caps', { data: m.motor_control, at: now() });
        }
        if (m.op === 'topic_message') {
          this.samples.set(m.topic, { data: m.data, at: now() });
          if (m.topic.includes('joint_commands')) { checkWire(m.topic, m.data); this.wire.push({ topic: m.topic, sequence: m.data.sequence, mode: m.data.mode, at: now() }); if (this.wire.length > 20000) this.wire.shift(); }
        }
        if (this.pending.has(m.request_id)) {
          const p = this.pending.get(m.request_id); this.pending.delete(m.request_id); clearTimeout(p.timer);
          if (m.op === 'error') p.reject(new Error(m.message)); else p.resolve(m);
        }
      } catch (e) { this.error ??= e; }
    });
    this.ws.addEventListener('close', () => { this.error ??= new Error('WebSocket closed'); for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.error); } this.pending.clear(); });
  }
  request(payload, timeout = 12000) {
    return new Promise((resolve, reject) => {
      const request_id = `joint1-e2e-${++this.id}`;
      const timer = setTimeout(() => { this.pending.delete(request_id); reject(new Error(`Timeout: ${payload.op}`)); }, timeout);
      this.pending.set(request_id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ ...payload, request_id })); } catch (e) { clearTimeout(timer); this.pending.delete(request_id); reject(e); }
    });
  }
  sample(key) { const s = this.samples.get(key); fail(s && now() - s.at < 1000, `Stale/missing ${key}`); return s.data; }
  health(boot) {
    if (this.error) throw this.error;
    const c = this.sample('caps'); checkCaps(c, boot);
    fail(this.sample('/stm32/status').fault_code === 0, 'HardwareStatus fault');
    const j = this.sample('/stm32/joint_states'), i = j.name.indexOf('joint1');
    fail(i >= 0 && Number.isFinite(j.position[i]) && Number.isFinite(j.velocity[i]), 'Missing joint1 position/velocity');
    return { c, position: j.position[i], velocity: j.velocity[i], joints: j };
  }
  async wait(predicate, timeout = 12000, allowError = false) { const until = now() + timeout; while (now() < until) { if (predicate()) return; if (this.error && !allowError) throw this.error; await sleep(20); } throw new Error('Feedback deadline exceeded'); }
  close() { this.ws.close(); }
}
async function topology(link) {
  for (const topic of fields.slice(2)) {
    const info = (await link.request({ op: 'topic_info', topic })).topic_info;
    fail(info?.publishers?.length === 1 && info.publishers[0].node_name === 'easy_debug_bridge' && info.subscriptions?.some(x => x.node_name === 'stm32h723_motor_bridge'), 'Unexpected command publisher or missing MCU subscriber');
  }
  const info = await link.request({ op: 'controllers_info' });
  fail(!info.controllers?.some(c => c.state === 'active' && !c.name.includes('broadcaster')), 'Active competing controller');
}
export async function stop(link, boot, record, clock = { now, sleep }) {
  const old = { ...link.sample('caps') };
  fail(old?.boot_id === boot && old.fresh, 'STOP requires fresh matching identity');
  const until = clock.now() + 12000;
  let ack, sentAt = -Infinity, attempts = 0;
  while (clock.now() < until) {
    const c = link.sample('caps');
    fail(c.boot_id === boot && c.control_epoch === old.control_epoch, 'STOP identity changed');
    if (ack && c.stamp_ns !== old.stamp_ns && stopped(c) && ((c.last_command_sequence - ack.sequence) >>> 0) < 0x80000000) {
      record('stopped', { sequence: ack.sequence, attempts, ...c });
      fail(c.fault_code === 0, 'Output disabled but hardware fault remains');
      return;
    }
    if (clock.now() - sentAt >= 500 && until - clock.now() >= 500) {
      ack = await link.request({ op: 'joint_command', mode: 3, active_joint_mask: 0, position: Array(7).fill(0), velocity: 0, kp: 0, kd: 0, effort: 0 });
      sentAt = clock.now(); attempts++;
      record('stop_requested', { sequence: ack.sequence, attempt: attempts });
    }
    await clock.sleep(20);
  }
  throw new Error(`STOP feedback deadline exceeded after ${attempts} attempts; expected sequence ${ack?.sequence}`);
}
async function switchMode(link, drive, boot, record) {
  await topology(link);
  const c = link.health(boot).c;
  fail(stopped(c), 'Mode switching requires verified disabled state');
  const r = await link.request({ op: 'motor_set_control_mode', control_mode: drive, boot_id: boot, control_epoch: c.control_epoch, active_joint_mask: 1, confirmation: 'ARMED', support_confirmation: 'SUPPORTED' });
  const actual = r.motor_control;
  checkCaps(actual, boot);
  fail(r.op === 'motor_set_control_mode_result' && r.terminal === true && actual.operation_state === 2 && actual.control_epoch !== c.control_epoch && stopped(actual) && actual.control_modes[0] === drive, 'Mode transaction not proved');
  fail(actual.control_modes.slice(1).every(x => x === 'MIT'), 'Other axes changed drive mode');
  if (drive === 'MIT') fail(actual.owner_source_id === '0', 'MIT source not released');
  record('mode', { drive, epoch: actual.control_epoch, operation: actual.operation_id, modes: actual.control_modes });
  return actual;
}
export async function exercise(link, drive, plan, range, boot, record, rate = 50) {
  settings({rate});
  let caps = link.health(boot).c;
  if (drive === 'POS_VEL') {
    const r = await link.request({ op: 'motor_control_lease', lease_action: 'acquire', control_mode: drive, boot_id: boot, control_epoch: caps.control_epoch, active_joint_mask: 1, confirmation: 'ARMED' });
    caps = r.motor_control; checkCaps(caps, boot); fail(caps.disabled_verified && caps.selected_joint_mask === 1, 'Lease not ready');
  }
  let target = link.health(boot).position, setpoint = target, last = now(), first = last;
  let streamError, frames = 0, maxGap = 0, maxAckMs = 0;
  const pendingAcks = new Map();
  // Each case is bounded (<3 target deadlines). Reset between cases so the
  // transport's bounded ring cannot invalidate array offsets in long runs.
  link.wire.length = 0;
  const before = 0;
  const baseline = link.health(boot).joints;
  const send = () => {
    try {
      if (link.error) throw link.error;
      const at = now(), gap = at - last; fail(gap < 150, `Sender stalled ${gap.toFixed(1)} ms`); maxGap = Math.max(maxGap, gap); last = at;
      const observed = link.wire.slice(before), startedAt = observed.findIndex(x => x.mode === 1);
      fail(startedAt < 0 || !observed.slice(startedAt).some(x => x.mode === 3), 'Unexpected ROS DISABLE during movement/hold');
      const h = link.health(boot); fail(h.c.control_epoch === caps.control_epoch, 'Configuration changed');
      fail(h.c.control_modes[0] === drive && !h.c.switching, 'Drive changed while streaming');
      if (at - first > 500) fail(h.c.mode === 1 && h.c.enabled_joint_mask === 1 && h.c.reject_code === 0, 'Unexpected DISABLE/rejected command');
      fail(h.position >= range.min - 0.03 && h.position <= range.max + 0.03 && Math.abs(h.velocity) < 0.5, 'Unexpected joint1 excursion/speed');
      for (const [i, name] of baseline.name.entries()) if (name !== 'joint1') { const j = h.joints.name.indexOf(name); fail(j >= 0 && Number.isFinite(h.joints.position[j]) && Math.abs(h.joints.position[j] - baseline.position[i]) < 0.1, `Other joint moved: ${name}`); }
      setpoint = drive === 'MIT' ? setpoint + Math.max(-range.velocity * gap / 1000, Math.min(range.velocity * gap / 1000, target - setpoint)) : target;
      checkAckWindow([...pendingAcks.values()], at, rate);
      const frame = ++frames; pendingAcks.set(frame, at);
      link.request(command(drive, setpoint, range, caps), 1000).then(r => { maxAckMs = Math.max(maxAckMs, now() - at); fail(now() - at < 80, 'Control ACK exceeded 80 ms'); fail(r.op === (drive === 'MIT' ? 'joint_command_ack' : 'motor_command_v2_ack') && Number.isInteger(r.sequence), 'Invalid publication ACK'); }).catch(e => { streamError ??= e; }).finally(() => pendingAcks.delete(frame));
    } catch (e) { streamError ??= e; }
  };
  send();
  const period = 1000 / rate;
  let next = first + period, timer;
  const tick = () => {
    if (streamError) return;
    send();
    // Absolute deadlines avoid interval drift; skip missed slots, never replay.
    do { next += period; } while (next <= now());
    timer = setTimeout(tick, Math.max(0, next - now()));
  };
  timer = setTimeout(tick, Math.max(0, next - now()));
  try {
    for (target of plan) {
      const started = now(); let settledAt = null, samples = 0, maxHoldError = 0;
      while (now() - started < 15000) {
        if (streamError) throw streamError;
        const h = link.health(boot), error = Math.abs(h.position - target);
        if (Math.abs(setpoint - target) < 1e-6 && arrivalSatisfied(h.position, target, h.velocity)) {
          settledAt ??= now(); maxHoldError = Math.max(maxHoldError, error); samples++;
          if (now() - settledAt >= 1500) break;
        } else { settledAt = null; samples = 0; maxHoldError = 0; }
        await sleep(20);
      }
      fail(settledAt !== null && now() - settledAt >= 1500 && samples >= 30, `${drive} did not reach/hold ${target}`);
      record('target', { drive, target, actual: link.health(boot).position, position_tolerance_rad: 0.01, velocity_tolerance_rad_s: 0.01, hold_ms: now() - settledAt, max_hold_error: maxHoldError, elapsed_ms: now() - started });
    }
    if (streamError) throw streamError;
    const observed = link.wire.slice(before).filter(x => x.topic === fields[drive === 'MIT' ? 4 : 3]);
    fail(observed.length > 30 && observed.every(x => x.mode === 1), 'Missing ROS frames or unexpected DISABLE');
    for (let i = 1; i < observed.length; i++) fail(((observed[i].sequence - observed[i - 1].sequence) >>> 0) > 0 && ((observed[i].sequence - observed[i - 1].sequence) >>> 0) < 0x80000000, 'Sequence did not advance');
    record('stream', { drive, frames, observed_frames: observed.length, requested_hz: rate, measured_hz: (frames - 1) * 1000 / (last - first), duration_ms: last - first, max_send_gap_ms: maxGap, max_ack_ms: maxAckMs });
  } catch (error) {
    record('stream_failed', { drive, frames, requested_hz: rate, max_send_gap_ms: maxGap, max_completed_ack_ms: maxAckMs, pending_ack_count: pendingAcks.size, oldest_pending_ack_ms: pendingAcks.size ? now() - Math.min(...pendingAcks.values()) : 0, error: String(error) });
    throw error;
  } finally { clearTimeout(timer); }
}
export async function run(options, createLink = url => new Link(url)) {
  const drives = options.drive === undefined || options.drive === 'both' ? ['MIT', 'POS_VEL'] : [options.drive];
  fail(drives.every(d => ['MIT', 'POS_VEL'].includes(d)), 'drive must be both, MIT or POS_VEL');
  const config = settings(options);
  fail(Number.isInteger(options.cycles) && options.cycles >= 1 && options.cycles <= 50, 'cycles must be 1..50');
  fail(!options.execute || options.confirmedSafe, '--execute requires --confirmed-safe');
  fail(Number.isInteger(options.port) && options.port > 0 && options.port <= 65535, 'Invalid local tunnel port');
  const xml = await readFile(options.urdf, 'utf8');
  const report = { joint: 'joint1', mask: 1, scope: 'Bridge/ROS/firmware/hardware (not desktop UI)', runtime: { platform: process.platform, arch: process.arch, node: process.version, endpoint: `ws://127.0.0.1:${options.port}` }, execute: options.execute, drives, cycles: options.cycles, completed_cycles: 0, config, started_at: new Date().toISOString(), urdf_sha256: createHash('sha256').update(xml).digest('hex'), events: [], success: false };
  const record = (phase, data) => { const event = { phase, time: new Date().toISOString(), ...data }; report.events.push(event); console.log(JSON.stringify(event)); };
  const link = createLink(`ws://127.0.0.1:${options.port}`); let boot, touched = false;
  const interrupt = () => {
    link.error ??= new Error('Test interrupted');
    if (touched) void link.request({ op: 'joint_command', mode: 3, active_joint_mask: 0, position: Array(7).fill(0), velocity: 0, kp: 0, kd: 0, effort: 0 }).catch(() => {});
  };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  try {
    await Promise.race([link.ready, sleep(5000).then(() => { throw new Error('Connection timeout'); })]);
    for (let i = 0; i < fields.length; i++) await link.request({ op: 'subscribe', topic: fields[i], type: types[i] });
    await link.request({ op: 'motor_capabilities' });
    await link.wait(() => fields.slice(0, 2).every(t => link.samples.has(t)) && link.samples.has('caps'));
    const initial = link.health(); boot = initial.c.boot_id;
    fail(stopped(initial.c) && initial.c.owner_source_id === '0', 'Hardware already owned/enabled; refuse to take over');
    await topology(link);
    const range = joint1Range(xml, initial.c, config.speed), plan = makePlan(initial.position, range, config.amplitude);
    record('preflight', { boot, range, plan, initial: initial.position });
    if (options.execute) {
      touched = true;
      for (let cycle = 1; cycle <= options.cycles; cycle++) {
        const cycleRecord = (phase, data) => record(phase, { cycle, ...data });
        for (const drive of drives) {
          cycleRecord('case', { drive });
          await switchMode(link, drive, boot, cycleRecord);
          await exercise(link, drive, plan, range, boot, cycleRecord, config.rate);
          await stop(link, boot, cycleRecord);
        }
        await switchMode(link, 'MIT', boot, cycleRecord);
        report.completed_cycles = cycle;
        // Persist only while outputs are proven off. A partial file stays success=false.
        await writeFile(options.report, JSON.stringify(report, null, 2) + '\n');
      }
    }
    report.success = true;
  } catch (e) { report.error = String(e); report.failure_snapshot = { capabilities: link.samples.get('caps')?.data, joints: link.samples.get('/stm32/joint_states')?.data }; }
  finally {
    if (touched) { try { await stop(link, boot, record); report.final_disabled_verified = true; } catch (e) { report.success = false; report.stop_error = String(e); } }
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    link.close(); report.finished_at = new Date().toISOString(); await writeFile(options.report, JSON.stringify(report, null, 2) + '\n');
    const readable = await writeMotorReport(htmlPathFor(options.report), report);
    console.log(`可读测试报告：${readable}`);
  }
  fail(report.success, `${report.error ?? 'E2E failed'}${report.stop_error ? `; STOP: ${report.stop_error}` : ''}`);
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values: v } = parseArgs({ options: { amplitude: { type: 'string', default: '0.12' }, speed: { type: 'string', default: '0.1' }, rate: { type: 'string', default: '50' }, drive: { type: 'string', default: 'both' }, port: { type: 'string', default: '18765' }, urdf: { type: 'string' }, cycles: { type: 'string', default: '2' }, report: { type: 'string', default: '/tmp/joint1-e2e-report.json' }, execute: { type: 'boolean', default: false }, 'confirmed-safe': { type: 'boolean', default: false } } });
    fail(v.urdf, '--urdf must reference the current robot expanded URDF');
    await run({ amplitude: Number(v.amplitude), speed: Number(v.speed), rate: Number(v.rate), drive: v.drive, port: Number(v.port), urdf: v.urdf, cycles: Number(v.cycles), report: v.report, execute: v.execute, confirmedSafe: v['confirmed-safe'] });
  } catch (e) { console.error(String(e)); process.exitCode = 1; }
}

/** Offline feature inventory and opt-in, loopback-only read-only Bridge probe. */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { render } from './bridge-baseline-report.mjs';

const groups = [
  ['连接与部署', 'bridgeRecoveryLogic.ts', 'useBridgeRecovery', 'scripts/deploy-bridge.node-test.mjs'],
  ['窗口与 Terminal', 'Terminal.tsx', 'Terminal', 'src/NativeWorkspace.test.tsx'],
  ['Topics 与 Monitor', 'MonitorPage.tsx', 'MonitorPage', 'src/TopicGraph.test.tsx'],
  ['模型与交互', 'UrdfViewer.tsx', 'UrdfViewer', 'src/urdfAssetLogic.test.ts'],
  ['Motor', 'MotorControl.tsx', 'MotorControl', 'bridge/easy_debug_bridge/test/test_motor_lease_hold_ros.py'],
  ['控制模式与管理', 'controllerManagerLogic.ts', 'useControllerManager', 'src-tauri/tests/test_arm_mode_lifecycle.py'],
  ['运动与姿态库', 'MotionPage.tsx', 'MotionPage', 'bridge/easy_debug_bridge/test/test_gripper_motion_ros.py'],
  ['动作组', 'MotionGroupsPage.tsx', 'MotionGroupsPage', 'src/motionGroupExecution.test.tsx'],
  ['视觉与抓取', 'VisualPickPanel.tsx', 'VisualPickPanel', 'bridge/easy_debug_bridge/test/test_rgbd_stream_ros.py'],
  ['手眼标定', 'HandeyeCalibrationPage.tsx', 'HandeyeCalibrationPage', 'scripts/handeye/test_capture.py'],
  ['录制与学习', 'DataCollectionPage.tsx', 'DataCollectionPage', 'src-tauri/tests/test_bag_remote.py'],
  ['辨识与诊断', 'GravityIdentificationPage.tsx', 'GravityIdentificationPage', 'bridge/easy_debug_bridge/test/test_gravity_task_ros.py'],
];

export function inventory(root = new URL('../', import.meta.url)) {
  return Promise.all(groups.map(async ([name, entry, symbol, related]) => {
    const test = 'src/' + entry.replace(/\.tsx?$/, '.test.tsx');
    const files = ['src/' + entry, test, related];
    try {
      const [code, unit, other] = await Promise.all(files.map(path => readFile(new URL(path, root), 'utf8')));
      const cases = unit.match(/\bit\s*\(/g)?.length ?? 0;
      if (!code.includes('export function ' + symbol + '(') || !unit.includes(symbol) || !cases || !other.trim()) {
        throw new Error('入口或关联测试缺失');
      }
      const sha256 = createHash('sha256').update(code).update(unit).update(other).digest('hex');
      return { name, files, cases, sha256 };
    } catch (e) {
      return { name, files, error: e.code ?? e.message };
    }
  }));
}

export function options(args) {
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, duration: { type: 'string', default: '60' },
    warmup: { type: 'string', default: '3' }, rgbd: { type: 'boolean', default: false },
    out: { type: 'string', default: 'bridge-baseline-' + Date.now() }, compare: { type: 'string' },
  } });
  const integer = (s, low, high) => {
    if (!/^\d+$/.test(s) || +s < low || +s > high) throw new Error(`无效参数，范围 ${low}–${high}`);
    return +s;
  };
  const port = values.port === undefined ? null : integer(values.port, 1, 65535);
  if (values.rgbd && !port) throw new Error('--rgbd 需要 --port');
  return { ...values, port, duration: integer(values.duration, 1, 7200), warmup: integer(values.warmup, 0, 60) };
}

// Nearest rank. Missing observations must never turn into a zero-latency pass.
export function quantiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return [0.50, 0.95, 0.99, 1].map(q => sorted[Math.ceil(q * sorted.length) - 1] ?? null);
}

export function rgbdFrame(data, token) {
  const buffer = Buffer.from(data);
  const end = 8 + buffer.readUInt32BE(4);
  if (buffer.toString('ascii', 0, 4) !== 'RCD1' || end >= buffer.length) throw new Error('无效 RCD1');
  const meta = JSON.parse(buffer.toString('utf8', 8, end));
  const { frame_age_ms: age, rgb, depth } = meta;
  const validPlane = plane => {
    const stamp = plane?.header?.stamp;
    return Number.isSafeInteger(stamp?.sec) && stamp.sec > 0 &&
      Number.isSafeInteger(stamp.nanosec) && stamp.nanosec >= 0 && stamp.nanosec < 1e9 &&
      Number.isSafeInteger(plane.data_length) && plane.data_length > 0;
  };
  if (meta.op !== 'rgbd_frame' || meta.subscription_id !== token || meta.tf_ok !== true ||
      !validPlane(rgb) || !validPlane(depth) || rgb.data_offset !== 0 || depth.data_offset !== rgb.data_length ||
      rgb.data_length + depth.data_length !== meta.data_length ||
      meta.data_length !== buffer.length - end || meta.target_frame !== 'base_link' ||
      !Number.isFinite(age) || age < 0 || age >= 500) throw new Error('无效、过期或跨订阅 RGBD');
  return meta;
}

const statsKeys = ['queue_messages', 'queue_bytes', 'peak_bytes', 'peak_messages', 'sent',
  'coalesced', 'dropped', 'max_queue_us', 'max_write_us', 'preview_dropped'];

export async function probe({ port, duration, warmup, rgbd }, signal, Socket = WebSocket) {
  const url = 'ws://127.0.0.1:' + port;
  const token = randomUUID();
  const run = { port, duration, warmup, rgbd, token, clock: [], frames: [], faults: [], controlBytes: 0,
    previewBytes: 0, warmFrames: 0, warmErrors: 0, invalid: 0, disconnects: 0, complete: false };
  const start = performance.now();
  let measuredAt, end, preview, stopped, pending, error, previousPair;
  const control = new Socket(url);
  function fail(reason) {
    error ??= new Error(reason);
    pending?.reject(error);
  }
  const interrupt = () => fail('用户中断');
  signal?.addEventListener('abort', interrupt);
  function listen(ws, role) {
    ws.binaryType = 'arraybuffer';
    ws.onerror = () => fail(role + '连接错误');
    ws.onclose = event => {
      if (stopped) return;
      run.disconnects++;
      fail(role + '意外断开，状态码 ' + event.code);
    };
    ws.onmessage = ({ data }) => {
      const now = performance.now();
      const measuring = now >= measuredAt && now < end;
      if (stopped) return;
      try {
        if (measuring) run[ws === control ? 'controlBytes' : 'previewBytes'] +=
          typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
        if (typeof data === 'string') {
          const m = JSON.parse(data);
          if (pending && ws === pending.ws && (pending.id ? m.request_id === pending.id : m.op === pending.op)) {
            if (m.op !== pending.op) return fail(pending.op + ' 响应异常');
            pending.resolve(m);
            return;
          }
          if (m.op === 'rgbd_frame') throw new Error(m.tf_error || 'RGBD 不可用');
          return; // Unsolicited telemetry, including before hello.
        }
        if (!rgbd || ws !== preview) throw new Error('重复或误投二进制帧');
        const m = rgbdFrame(data, token);
        const pair = [m.rgb.header.stamp, m.depth.header.stamp];
        if (previousPair && pair.some(({ sec, nanosec }, i) =>
          sec < previousPair[i].sec || (sec === previousPair[i].sec && nanosec <= previousPair[i].nanosec))) {
          throw new Error('RGB 或深度源时间戳重复或倒退');
        }
        previousPair = pair;
        if (measuring) run.frames.push([now - measuredAt, m.frame_age_ms, m.rgb.header.stamp, m.depth.header.stamp]);
        else if (measuredAt === undefined) run.warmFrames++;
      } catch (e) {
        if (measuring) run.invalid++;
        else if (measuredAt === undefined) run.warmErrors++;
        if (run.faults.length < 20) run.faults.push({ atMs: now - start, measuring, reason: e.message.slice(0, 240) });
      }
    };
  }
  // Sequential requests keep only one timeout and one pending resolver.
  async function expect(ws, op, send, id) {
    if (error) throw error;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { ws, op, id, resolve, reject };
        timer = setTimeout(() => reject(new Error(op + ' 超时')), 5000);
        send();
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  const request = (op, reply = op, fields = {}) => {
    const id = randomUUID();
    return expect(control, reply, () => control.send(JSON.stringify({ op, request_id: id, ...fields })), id);
  };
  try {
    listen(control, '主连接');
    const hello = await expect(control, 'hello', () => {
      control.onopen = () => control.send(JSON.stringify({ op: 'hello', split_preview: rgbd }));
    });
    run.build = hello.bridge_build_id;
    if (rgbd) {
      if (!/^[\da-f-]{36}$/i.test(hello.preview_key)) throw new Error('需要支持独立预览的 Bridge');
      preview = new Socket(url + '/preview/' + hello.preview_key);
      listen(preview, '预览');
      await expect(preview, 'preview_attached', () => {});
      await request('subscribe_rgbd', 'subscribed_rgbd', {
        subscription_id: token, max_width: 320, max_height: 240, max_fps: 30, target_frame: 'base_link',
      });
    }
    await sleep(warmup * 1000, undefined, { signal });
    measuredAt = performance.now();
    end = measuredAt + duration * 1000;
    while (performance.now() < end) {
      const t = performance.now();
      const m = await request('clock_sync_info');
      run.clock.push([t - measuredAt, performance.now() - t, m.request_id, m.state, m.generation]);
      const remaining = end - performance.now();
      if (remaining > 0) await sleep(Math.min(180, remaining), undefined, { signal });
    }
    if (rgbd) await request('unsubscribe_rgbd', 'unsubscribed_rgbd');
    if (hello.delivery_stats_supported === true) {
      const m = await request('delivery_stats');
      if (!statsKeys.every(k => Number.isSafeInteger(m[k]) && m[k] >= 0)) throw new Error('队列统计无效');
      run.delivery = Object.fromEntries(statsKeys.map(k => [k, m[k]]));
    }
    if (error) throw error;
    run.complete = true;
  } catch (e) {
    run.failure = error?.message ?? e.message;
  } finally {
    stopped = true;
    run.elapsedMs = measuredAt === undefined ? 0 : Math.min(end, performance.now()) - measuredAt;
    signal?.removeEventListener('abort', interrupt);
    preview?.close();
    control.close();
  }
  run.queryMs = quantiles(run.clock.map(row => row[1]));
  run.ageMs = quantiles(run.frames.map(row => row[1]));
  run.gapMs = quantiles(run.frames.slice(1).map(([t], i) => t - run.frames[i][0]));
  run.fps = run.elapsedMs ? run.frames.length * 1000 / run.elapsedMs : 0;
  run.maxSilenceMs = rgbd ? Math.max(run.frames[0]?.[0] ?? run.elapsedMs,
    run.gapMs[3] ?? 0, run.elapsedMs - (run.frames.at(-1)?.[0] ?? 0)) : null;
  run.passed = run.complete && run.clock.length > 0 && run.queryMs[2] <= 50 && !run.invalid &&
    !run.disconnects && (!rgbd || (run.fps >= 28 && run.maxSilenceMs < 500));
  return run;
}

async function main() {
  const config = options(process.argv.slice(2));
  const [features, prior] = await Promise.all([
    inventory(),
    config.compare ? readFile(config.compare, 'utf8').then(JSON.parse) : null,
  ]);
  if (config.compare && (prior?.schema !== 1 || !Array.isArray(prior.features))) throw new Error('无效对照报告');
  const report = { schema: 1, started: new Date().toISOString(), features, node: process.version };
  if (config.port) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      report.run = await probe(config, abort.signal);
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
  report.passed = !features.some(row => row.error) && (!report.run || report.run.passed);
  const html = render(report, prior);
  await Promise.all([
    writeFile(config.out + '.json', JSON.stringify(report) + '\n'),
    writeFile(config.out + '.html', html),
  ]);
  console.log(config.out + '.html', report.passed ? '通过' : '未通过');
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}

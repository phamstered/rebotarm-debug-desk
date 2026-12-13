import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory, options, quantiles, rgbdFrame, probe } from './bridge-baseline.mjs';
import { render } from './bridge-baseline-report.mjs';

test('all 12 feature groups retain their source and representative test entry points', async () => {
  const entries = await inventory();
  assert.equal(entries.length, 12);
  for (const entry of entries) {
    assert.ok(entry.cases > 0, entry.name + ' / ' + entry.error);
    assert.equal(entry.sha256.length, 64);
  }
  const missing = await inventory(new URL('./no-such-revision/', import.meta.url));
  assert.ok(missing.every(row => row.error));
});

test('offline by default, bounded duration, actual loopback port only', () => {
  assert.equal(options([]).port, null);
  const cfg = options(['--port', '51234', '--duration', '1800', '--rgbd']);
  assert.equal(cfg.port, 51234);
  assert.equal(cfg.duration, 1800);
  for (const args of [['--rgbd'], ['--port', 'host:80'], ['--port', '65536'],
    ['--duration', '-1'], ['--warmup', 'Infinity'], ['--command', 'move']]) {
    assert.throws(() => options(args));
  }
});

test('nearest rank includes actual P99 and max, empty samples have no latency', () => {
  assert.deepEqual(quantiles(Array.from({ length: 100 }, (_, i) => 100 - i)), [50, 95, 99, 100]);
  assert.deepEqual(quantiles([]), [null, null, null, null]);
});

function frame(fields = {}, nanos = 5000) {
  const header = Buffer.from('RCD1\0\0\0\0');
  const stamp = { sec: 1, nanosec: nanos };
  const meta = Buffer.from(JSON.stringify({ op: 'rgbd_frame', tf_ok: true, frame_age_ms: 10,
    rgb: { header: { stamp }, data_offset: 0, data_length: 3 },
    depth: { header: { stamp }, data_offset: 3, data_length: 2 },
    subscription_id: 'x', data_length: 5, target_frame: 'base_link', ...fields }));
  header.writeUInt32BE(meta.length, 4);
  return Buffer.concat([header, meta, Buffer.alloc(5)]);
}

test('reject stale, partial, untransformed and unrelated frames', () => {
  assert.equal(rgbdFrame(frame(), 'x').frame_age_ms, 10);
  for (const fields of [{ tf_ok: false }, { frame_age_ms: -1 }, { frame_age_ms: 500 },
    { frame_age_ms: null }, { subscription_id: 'old' }, { data_length: 7 }, { target_frame: 'tool' },
    { depth: null }, { rgb: { data_length: 3, data_offset: 0 } }]) {
    assert.throws(() => rgbdFrame(frame(fields), 'x'));
  }
  assert.throws(() => rgbdFrame(Buffer.alloc(2), 'x'));
});

function fixture({ close = false, modern = true, replay = false } = {}) {
  const sent = [];
  let preview;
  const key = 'a'.repeat(36);
  class Socket {
    constructor(url) {
      if (url.endsWith(key)) {
        preview = this;
        queueMicrotask(() => this.reply({ op: 'preview_attached' }));
      } else {
        queueMicrotask(() => this.onopen());
      }
    }
    reply(m) { this.onmessage({ data: JSON.stringify(m) }); }
    send(raw) {
      const { op, request_id, subscription_id } = JSON.parse(raw);
      sent.push(op);
      if (op === 'hello') {
        this.reply({ op: 'topic_message' });
        this.reply({ op, preview_key: key, delivery_stats_supported: modern, bridge_build_id: '<script>' });
      } else if (op === 'clock_sync_info' && close) {
        this.onclose({ code: 1006 });
      } else if (op === 'subscribe_rgbd') {
        this.reply({ op: 'subscribed_rgbd', request_id });
        preview.reply({ op: 'rgbd_frame', tf_error: 'warming up' });
        let counter = 0;
        this.timer = setInterval(() => preview.onmessage({ data: frame({ subscription_id }, replay ? 1 : ++counter) }), 10);
      } else if (op === 'delivery_stats') {
        this.reply({ op, request_id, queue_messages: 0, queue_bytes: 0, peak_bytes: 512, peak_messages: 1,
          sent: 4, coalesced: 0, dropped: 0, max_queue_us: 20, max_write_us: 50, preview_dropped: 0 });
      } else {
        this.reply({ op: op === 'unsubscribe_rgbd' ? 'unsubscribed_rgbd' : op, request_id });
      }
    }
    close() { clearInterval(this.timer); }
  }
  return { Socket, sent, key };
}
const config = { port: 18123, duration: 1, warmup: 0, rgbd: true };

test('isolates warmup and reads only subscribed frames, clock and advertised diagnostics', async () => {
  const { Socket, sent, key } = fixture();
  const run = await probe(config, undefined, Socket);
  assert.equal(run.warmErrors, 1);
  assert.equal(run.complete, true);
  assert.equal(run.invalid, 0);
  assert.ok(run.frames.length > 0);
  assert.equal(run.delivery.peak_bytes, 512);
  assert.ok(!JSON.stringify(run).includes(key));
  assert.deepEqual([...new Set(sent)], ['hello', 'subscribe_rgbd', 'clock_sync_info', 'unsubscribe_rgbd', 'delivery_stats']);
  const report = { run, features: [], passed: run.passed };
  const page = render(report, report);
  assert.ok(page.includes('本轮减此前'));
  assert.ok(!page.includes('<script>'));
  assert.match(render(report, { ...report, run: { ...run, duration: 60 } }), /不计算差值/);
});

test('unexpected control close is reported as incomplete without retries', async () => {
  const { Socket, sent } = fixture({ close: true, modern: false });
  const run = await probe({ ...config, rgbd: false }, undefined, Socket);
  assert.equal(run.complete, false);
  assert.equal(run.passed, false);
  assert.equal(run.disconnects, 1);
  assert.match(run.failure, /1006/);
  assert.deepEqual(sent, ['hello', 'clock_sync_info']);
});

test('repeated source timestamps cannot inflate the measured preview rate', async () => {
  const { Socket } = fixture({ replay: true });
  const run = await probe(config, undefined, Socket);
  assert.equal(run.passed, false);
  assert.ok(run.frames.length <= 1 && run.invalid > 0);
});

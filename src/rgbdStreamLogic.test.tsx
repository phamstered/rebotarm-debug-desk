import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as terminal from "./terminalLogLogic";
import { hasWristPreview, supportsDetectionSource, useRgbdStream } from "./rgbdStreamLogic";
import { decodeBridgeEnvelope } from "./bridgeWireLogic";
import { defaultProfile, type BridgeEnvelope } from "./types";
import type { RgbdFrameMeta } from "./rgbdPointCloudLogic";
function encodeMeta(overrides: Partial<RgbdFrameMeta> = {}): RgbdFrameMeta {
  return {
    op: "rgbd_frame",
    tf_ok: true,
    target_frame: "base_link",
    source_frame: "camera_color_optical_frame",
    stamp_diff_ns: 1_000_000,
    rgb: {
      height: 2,
      width: 2,
      encoding: "rgb8",
      step: 6,
      data_length: 12,
      data_offset: 0,
      is_bigendian: 0,
      header: { frame_id: "camera_color_optical_frame", stamp: { sec: 1, nanosec: 0 } },
    },
    depth: {
      height: 2,
      width: 2,
      encoding: "16UC1",
      step: 4,
      data_length: 8,
      data_offset: 12,
      is_bigendian: 0,
      header: { frame_id: "camera_color_optical_frame", stamp: { sec: 1, nanosec: 500_000 } },
    },
    camera_info: {
      width: 2,
      height: 2,
      k: [100, 0, 1, 0, 100, 1, 0, 0, 1],
    },
    pose: {
      translation: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    },
    ...overrides,
  };
}

/** 2x2 rgb8 + 16UC1 little-endian depths: 1000mm,0, 2000mm,0 */
function payload2x2(): Uint8Array {
  const rgb = [255, 0, 0, 0, 255, 0, 0, 0, 255, 128, 128, 128];
  const depth = [232, 3, 0, 0, 208, 7, 0, 0]; // 1000, 0, 2000, 0 LE
  return new Uint8Array([...rgb, ...depth]);
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const previewRoot = "/cameras/left_arm/wrist/preview/";
const previewTopics = ["color/image_raw", "aligned_depth_to_color/image_raw", "color/camera_info"].map(path => ({
  name: previewRoot + path, types: [path.endsWith("camera_info") ? "sensor_msgs/msg/CameraInfo" : "sensor_msgs/msg/Image"],
}));

function setup(strict = true, detection = false, runtime = false, ai = false, topics: typeof previewTopics = []) {
  vi.useFakeTimers();
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.set(++next, cb); return next; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const listeners = new Set<(m: BridgeEnvelope) => void>();
  const bridge = { send: vi.fn(), onMessage: (cb: (m: BridgeEnvelope) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } };
  const initialProps: {active: boolean; profile: typeof defaultProfile; connection: string; mode?: boolean} =
    { active: true, profile: defaultProfile, connection: 'a' };
  const hook = renderHook(({ active, profile, connection, mode = ai }) =>
    useRgbdStream(bridge, active, true, profile, strict, connection, detection, runtime, mode, topics), {
    initialProps,
  });
  const token = () => bridge.send.mock.calls.filter(([m]) => m.op === 'subscribe_rgbd').at(-1)![0].subscription_id;
  const emit = (patch: Partial<BridgeEnvelope> = {}) => act(() => {
    const message = { ...encodeMeta(), subscription_id: token(), rgbd_payload: payload2x2(), ...patch } as BridgeEnvelope;
    for (const cb of listeners) cb(message);
  });
  const flush = () => act(() => { const callbacks = [...frames.values()]; frames.clear(); for (const cb of callbacks) cb(performance.now()); });
  return { hook, token, emit, flush, bridge, listeners, frames };
}

function colorOnly(sec: number): Partial<BridgeEnvelope> {
  const { rgb, source_frame, target_frame } = encodeMeta();
  rgb.header!.stamp!.sec = sec;
  return {
    op: 'rgbd_frame', tf_ok: false, tf_error: 'TF missing', rgb_only: true, frame_age_ms: 80,
    rgb_topic: defaultProfile.rgbdRgbTopic, depth_topic: defaultProfile.rgbdDepthTopic,
    camera_info_topic: defaultProfile.rgbdCameraInfoTopic, source_frame, target_frame, rgb,
    pose: undefined, camera_info: undefined, depth: undefined, stamp_diff_ns: undefined,
    data_length: 12, rgbd_payload: payload2x2().subarray(0, 12),
  };
}

it('negotiates color-only in AI and keeps the binary image independent from any geometry', async () => {
  const { hook, bridge, listeners, token, flush, emit } = setup(true, false, false, true);
  expect(bridge.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'subscribe_rgbd', rgb_fallback: true }));
  const { rgbd_payload, ...metadata } = colorOnly(1);
  const header = new TextEncoder().encode(JSON.stringify({ ...metadata, subscription_id: token() }));
  const packet = new Uint8Array(8 + header.length + rgbd_payload!.length);
  packet.set([82, 67, 68, 49]);
  new DataView(packet.buffer).setUint32(4, header.length);
  packet.set(header, 8);
  packet.set(rgbd_payload!, 8 + header.length);
  act(() => listeners.forEach(cb => cb(decodeBridgeEnvelope(packet))));
  flush();
  const fallback = hook.result.current[0].rgbOnly;
  expect(fallback?.image.data_bytes).toEqual(rgbd_payload);
  expect(fallback?.image.data_bytes?.buffer).toBe(packet.buffer);
  expect(hook.result.current[0]).toMatchObject({ cloud: null, stale: true, tfOk: false });
  emit();
  flush();
  const ai = hook.result.current[0];
  expect(ai.rgbOnly).toBeUndefined();
  expect(ai.cloud?.positions).toHaveLength(0);
  expect(ai.cloud?.depthPreview?.bytes).toEqual(payload2x2().subarray(12));
  expect(ai.cloud?.rgbPreview?.data_bytes).toEqual(rgbd_payload);
  expect(bridge.send).toHaveBeenCalledTimes(1);
  hook.rerender({ active: true, profile: defaultProfile, connection: 'a', mode: false });
  expect(bridge.send.mock.calls.map(([m]) => m.op)).toEqual(['subscribe_rgbd', 'unsubscribe_rgbd', 'subscribe_rgbd']);
  expect(bridge.send.mock.lastCall?.[0]).not.toHaveProperty('rgb_fallback');
  emit(colorOnly(2)); flush();
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  emit(); flush();
  expect(hook.result.current[0].cloud?.count).toBe(2);
  hook.unmount();
});

it('isolates color-only frames across sessions, RAF, disconnect and malformed or unauthenticated captures', () => {
  const { hook, token, emit, flush, frames } = setup(false, false, false, true);
  const good = colorOnly(1);
  for (const patch of [
    { subscription_id: undefined }, { subscription_id: 'another' }, { rgb_topic: '/wrong' },
    { camera_info_topic: undefined }, { source_frame: 'wrong_frame' }, { tf_ok: true },
    { frame_age_ms: undefined }, { frame_age_ms: 500 }, { frame_age_ms: -1 }, { frame_age_ms: NaN },
    { pose: encodeMeta().pose }, { depth: encodeMeta().depth }, { data_length: 11 },
    { rgbd_payload: new Uint8Array() }, { rgb: { ...encodeMeta().rgb, data_offset: 1 } },
    { rgb: { ...encodeMeta().rgb, step: 4 } }, { rgb: { ...encodeMeta().rgb, encoding: "16UC1" } },
    { rgb: colorOnly(0).rgb }, { tf_error: undefined },
  ]) emit({ ...good, ...patch });
  expect(frames.size).toBe(0);
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  const old = token();
  emit(good); flush();
  expect(hook.result.current[0].rgbOnly).toBeDefined();
  emit(colorOnly(2));
  hook.rerender({ active: true, profile: defaultProfile, connection: 'b' });
  expect(token()).not.toBe(old);
  emit({ ...good, subscription_id: old }); flush();
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  emit(good); flush();
  expect(hook.result.current[0].rgbOnly).toBeDefined();
  emit({ op: "disconnected" }); emit(colorOnly(3)); flush();
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  hook.unmount();
});

it('does not let fallback replace a newer full frame or extend the last RGB deadline through a TF gap', async () => {
  const { hook, emit, flush } = setup(true, false, false, true);
  const full = { rgb: colorOnly(3).rgb, frame_age_ms: 300 };
  emit(full); emit(colorOnly(2)); flush();
  expect(hook.result.current[0].cloud?.depthPreview).toBeDefined();
  emit(colorOnly(3)); flush();
  expect(hook.result.current[0].cloud).not.toBeNull();
  emit({ tf_ok: false, tf_error: 'real TF failure' });
  expect(hook.result.current[0].cloud).toBeNull();
  expect(hook.result.current[0].rgbOnly?.image.data_bytes).toEqual(colorOnly(3).rgbd_payload);
  await act(async () => vi.advanceTimersByTimeAsync(199));
  emit(colorOnly(3)); flush();
  expect(hook.result.current[0].rgbOnly).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  emit({ ...colorOnly(4), desktop_received_at_ms: performance.now() - 100 });
  emit({ tf_ok: false, tf_error: 'TF missing' }); flush();
  const displayed = hook.result.current[0].rgbOnly;
  expect(displayed).toBeDefined();
  emit(full); flush();
  emit({ tf_ok: false, tf_error: 'RGBD 图像流缺失、配对失败或已过期' });
  expect(hook.result.current[0].rgbOnly).toBe(displayed);
  await act(async () => vi.advanceTimersByTimeAsync(319));
  emit(colorOnly(5));
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(420));
  flush();
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  hook.unmount();
});

it('reports the one-second rate of admitted RAF frames instead of instantaneous receive jitter', async () => {
  const { hook, emit, flush } = setup();
  emit(); flush();
  for (let i = 0; i < 10; ++i) {
    await act(async () => vi.advanceTimersByTimeAsync(i % 2 ? 120 : 80));
    emit(); emit(); flush();
  }
  expect(hook.result.current[0].fps).toBe(10);
  await act(async () => vi.advanceTimersByTimeAsync(4));
  emit(); flush();
  expect(hook.result.current[0].fps).toBe(10);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(hook.result.current[0].fps).toBe(0);
  hook.unmount();
});
it('accepts only the Runtime wrist stream and its matching capture identities in Gateway mode', () => {
  expect(supportsDetectionSource(defaultProfile, true)).toBe(true);
  for (const name of ['rgbdRgbTopic', 'rgbdDepthTopic', 'rgbdCameraInfoTopic']) {
    const profile = { ...defaultProfile, [name]: '/another_camera' };
    expect(supportsDetectionSource(profile, true)).toBe(false);
    expect(supportsDetectionSource(profile, false)).toBe(true);
  }
  const { hook, emit, flush } = setup(true, true, true);
  const box = { id: 1, center: [0,0,0] as [number,number,number],
    size: [.1,.1,.1] as [number,number,number], point_count: 30 };
  const objects = { status: "ok" as const, message: "ok", frame_seq: 4, items: [box] };
  const runtime = { generation: "4000000000000000001", sequence: "11" };
  emit({ objects: { ...objects, runtime, items: [{ ...box, object_id: "1" }] } });
  flush();
  expect(hook.result.current[0].cloud?.objects?.runtime).toEqual(runtime);
  emit({ objects });
  flush();
  expect(hook.result.current[0].cloud).toMatchObject({ count: 2, objects: { status: "error", items: [] } });
  emit({ objects: { ...objects, status: "error", items: [], message: "TF mismatch" } });
  flush();
  expect(hook.result.current[0].cloud?.objects?.message).toEqual("TF mismatch");
  hook.unmount();
});
it('coalesces complete frame groups and expires the last successful receive time at 500ms', async () => {
  const { hook, emit, flush, frames } = setup();
  emit({ pose: { translation: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } } });
  emit({ pose: { translation: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } } });
  expect(frames.size).toBe(1);
  flush();
  expect(hook.result.current[0].cloud?.positions[0]).toBeCloseTo(1.995, 5);
  await act(async () => vi.advanceTimersByTimeAsync(499));
  expect(hook.result.current[0].cloud).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0].cloud).toBeNull();
  expect(hook.result.current[0]).toMatchObject({ stale: true, tfOk: true, tfError: '', waitingReason: expect.stringContaining('过期') });
  emit(); flush();
  expect(hook.result.current[0].tfOk).toBe(true);
  hook.unmount();
});
it('late frames and soft pairing gaps never clear a valid cloud early or renew it', async () => {
  const { hook, emit, flush } = setup();
  emit({ frame_age_ms: 300 }); flush();
  const cloud = hook.result.current[0].cloud;
  expect(cloud?.count).toBe(2);
  await act(async () => vi.advanceTimersByTimeAsync(199));
  emit({ frame_age_ms: 501 });
  emit({ tf_ok: false, tf_error: 'RGBD 图像流缺失、配对失败或已过期' });
  expect(hook.result.current[0].cloud).toBe(cloud);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0]).toMatchObject({ cloud: null, stale: true });
  hook.unmount();
});
it('keeps a pending fresh pair when an expired packet arrives before RAF', async () => {
  const { hook, emit, flush, frames } = setup();
  emit({ frame_age_ms: 100 });
  emit({ frame_age_ms: 500 });
  emit({ tf_ok: false, tf_error: 'RGBD 相机时间戳无效或帧已过期' });
  expect(frames.size).toBe(1);
  flush();
  expect(hook.result.current[0].cloud?.count).toBe(2);
  await act(async () => vi.advanceTimersByTimeAsync(400));
  expect(hook.result.current[0].cloud).toBeNull();
  hook.unmount();
});
it('hard TF failure clears cloud and pending success immediately; later complete success recovers', () => {
  const { hook, emit, flush, frames } = setup();
  emit(); flush();
  expect(hook.result.current[0].cloud).not.toBeNull();
  emit();
  emit({ tf_ok: false, tf_error: 'real extrapolation failure' });
  expect(frames.size).toBe(0);
  expect(hook.result.current[0].cloud).toBeNull();
  expect(hook.result.current[0].tfError).toBe('real extrapolation failure');
  flush();
  expect(hook.result.current[0].tfOk).toBe(false);
  emit(); flush();
  expect(hook.result.current[0].tfError).toBe('');
  expect(hook.result.current[0].cloud?.count).toBe(2);
  hook.unmount();
});
it('isolates resubscription tokens, queued old callbacks, hidden views and connection changes', () => {
  const { hook, token, emit, flush, listeners, bridge } = setup();
  const oldToken = token(), oldListener = [...listeners][0];
  emit();
  hook.rerender({ active: false, profile: defaultProfile, connection: 'a' });
  expect(hook.result.current[0].cloud).toBeNull();
  expect(bridge.send).toHaveBeenCalledWith({ op: 'unsubscribe_rgbd' });
  act(() => oldListener({ ...encodeMeta(), subscription_id: oldToken, rgbd_payload: payload2x2() } as BridgeEnvelope));
  flush(); expect(hook.result.current[0].cloud).toBeNull();
  hook.rerender({ active: true, profile: defaultProfile, connection: 'b' });
  expect(token()).not.toBe(oldToken);
  emit({ subscription_id: oldToken }); flush();
  expect(hook.result.current[0].cloud).toBeNull();
  emit({ subscription_id: undefined }); flush();
  expect(hook.result.current[0].cloud).toBeNull();
  emit(); flush(); expect(hook.result.current[0].cloud).not.toBeNull();
  hook.unmount();
});
it('supports legacy frames while rejecting a mismatched topic configuration', () => {
  const { hook, emit, flush } = setup(false);
  emit({ subscription_id: undefined, rgb_topic: '/wrong/rgb' }); flush();
  expect(hook.result.current[0].cloud).toBeNull();
  emit({ subscription_id: undefined, rgb_topic: defaultProfile.rgbdRgbTopic }); flush();
  expect(hook.result.current[0].cloud?.count).toBe(2);
  hook.unmount();
});
it('does not refresh expiry with decode failures or a frame waiting beyond the display deadline', async () => {
  const { hook, emit, flush } = setup();
  emit();
  await act(async () => vi.advanceTimersByTimeAsync(501));
  flush();
  expect(hook.result.current[0].cloud).toBeNull();
  emit({ rgbd_payload: new Uint8Array() }); flush();
  expect(hook.result.current[0].tfOk).toBe(false);
  expect(hook.result.current[0].cloud).toBeNull();
  hook.unmount();
});
it('subtracts Jetson source age from the 500ms display lease and rejects invalid or expired source ages', async () => {
  const { hook, emit, flush } = setup();
  emit({ frame_age_ms: 450 }); flush();
  expect(hook.result.current[0].cloud).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(49));
  expect(hook.result.current[0].cloud).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0].cloud).toBeNull();
  for (const age of [500, 5000]) {
    emit({ frame_age_ms: age }); flush();
    expect(hook.result.current[0]).toMatchObject({ cloud: null, stale: true, tfOk: true, tfError: '' });
  }
  for (const age of [-1, NaN, Infinity]) {
    emit({ frame_age_ms: age }); flush();
    expect(hook.result.current[0].cloud).toBeNull();
    expect(hook.result.current[0].tfOk).toBe(false);
  }
  emit({ frame_age_ms: 0 }); flush();
  expect(hook.result.current[0].cloud?.count).toBe(2);
  hook.unmount();
});

it('rejects duplicate captures but can resume after clock loss and a source-time reset', async () => {
  const { hook, emit, flush } = setup(true, false, false, true);
  const full = { rgb: colorOnly(999).rgb, frame_age_ms: 450 };
  emit(full); flush();
  const deadline = hook.result.current[0].expiresAt;
  await act(async () => vi.advanceTimersByTimeAsync(10));
  emit(full); flush();
  expect(hook.result.current[0].expiresAt).toBe(deadline);
  emit({ tf_ok: false, tf_error: '时钟未同步' });
  expect(hook.result.current[0].cloud).toBeNull();
  expect(hook.result.current[0].rgbOnly?.expiresAt).toBe(deadline);
  await act(async () => vi.advanceTimersByTimeAsync(40));
  expect(hook.result.current[0].rgbOnly).toBeUndefined();
  emit(); flush();
  expect(hook.result.current[0].cloud?.depthPreview).toBeDefined();
  hook.unmount();
});

it('renders only the newest complete cloud and its own boxes when 30 Hz input outpaces drawing', () => {
  const { hook, emit, flush, frames } = setup(true, true);
  for (const seq of [1, 2, 3]) {
    vi.advanceTimersByTime(1000 / 30);
    emit({
      pose: { translation: { x: seq, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      objects: { status: "ok", message: "ok", frame_seq: seq,
        items: [{ id: seq, center: [seq, 0, 0], size: [.1, .1, .1], point_count: 30 }] },
    });
  }
  expect(frames.size).toBe(1);
  flush();
  const cloud = hook.result.current[0].cloud;
  expect(cloud?.positions[0]).toBeCloseTo(2.995, 5);
  expect(cloud?.objects).toMatchObject({ frame_seq: 3, items: [{ id: 3 }] });
  emit({ objects: { status: "error", message: "检测忙", frame_seq: 4, items: [] } });
  flush();
  expect(hook.result.current[0].cloud).toMatchObject({
    count: 2, objects: { status: "error", frame_seq: 4, items: [] },
  });
  hook.unmount();
});

it('transports object enablement and replaces boxes with each complete frame or failure', () => {
  const { hook, emit, flush, bridge, token } = setup(true, true);
  expect(bridge.send.mock.calls[0][0]).toMatchObject({detect_objects:true,request_id:token()});
  const objects={status:"ok" as const,message:"可见点云包围盒",frame_seq:1,items:[{id:1,center:[0,0,0] as [number,number,number],size:[.1,.1,.1] as [number,number,number],point_count:30}]};
  emit({objects});flush();expect(hook.result.current[0].cloud?.objects?.items).toHaveLength(1);
  emit({objects:{...objects,status:"empty",items:[],frame_seq:2}});flush();expect(hook.result.current[0].cloud?.objects?.items).toEqual([]);
  emit();flush();expect(hook.result.current[0].cloud?.objects).toMatchObject({status:"error",items:[]});
  emit({objects});flush();emit({op:"error",request_id:token(),error:"Invalid object config"});
  expect(hook.result.current[0].cloud).toBeNull();expect(hook.result.current[0].tfError).toContain("Invalid object config");
  hook.unmount();
});
it('retains the subscription lease when depth expires and clears it on leaving',async()=>{
 const {hook,emit,flush,token}=setup();
 expect(hook.result.current[0].subscriptionId).toBe(token());emit();flush();
 await act(async()=>vi.advanceTimersByTimeAsync(500));
 expect(hook.result.current[0].cloud).toBeNull();expect(hook.result.current[0].subscriptionId).toBe(token());
 hook.rerender({active:false,profile:defaultProfile,connection:'a'});
 expect(hook.result.current[0].subscriptionId).toBeUndefined();hook.unmount();
});

it('expires the displayed cloud while a replacement awaits RAF, including fractional source ages', async () => {
  const { hook, emit, flush } = setup();
  emit({ frame_age_ms: 399.25 }); flush();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(hook.result.current[0].cloud).not.toBeNull();
  emit();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hook.result.current[0]).toMatchObject({ cloud: null, stale: true, tfError: '' });
  flush(); expect(hook.result.current[0].cloud?.count).toBe(2);
  hook.unmount();
});

it('reports one sustained outage, includes the last pairing failure and timing, and rearms on recovery', async () => {
  const write = vi.spyOn(terminal, 'terminalPublish').mockImplementation(() => {});
  const { hook, emit, flush } = setup();
  emit({frame_age_ms: 450}); flush();
  await act(async () => vi.advanceTimersByTimeAsync(60));
  expect(hook.result.current[0].cloud).toBeNull();
  expect(write).not.toHaveBeenCalled();
  for (let i = 0; i < 5; i++) {
    emit({tf_ok:false, tf_error:'RGBD 图像流缺失、配对失败或已过期'});
    await act(async () => vi.advanceTimersByTimeAsync(1000));
  }
  expect(hook.result.current[0].tfError).toBe('');
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0]).toMatchObject({source:'Camera', level:'warn',message:expect.stringContaining('配对失败')});
  expect(write.mock.calls[0][0].message).toContain('Bridge 帧龄 450 ms');
  emit(); flush();
  expect(write.mock.calls[1][0]).toMatchObject({level:'info',message:expect.stringContaining('恢复')});
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(write.mock.calls[2][0]).toMatchObject({level:'warn'});
  hook.unmount();
});

it('isolates first-frame timeout and recovery from old subscriptions and explicit errors', async () => {
  const write = vi.spyOn(terminal, 'terminalPublish').mockImplementation(() => {});
  const { hook, token, emit, flush } = setup();
  const first = token();
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  hook.rerender({active:true,profile:defaultProfile,connection:'b'});
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(write).not.toHaveBeenCalled();
  emit({tf_ok:false, tf_error:'real TF failure'});
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(hook.result.current[0].tfError).toBe('real TF failure');
  expect(write).not.toHaveBeenCalled();
  hook.rerender({active:true,profile:defaultProfile,connection:'c'});
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(write).toHaveBeenCalledTimes(1);
  emit({subscription_id:first}); flush();
  expect(write).toHaveBeenCalledTimes(1);
  hook.rerender({active:false,profile:defaultProfile,connection:'c'});
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(write).toHaveBeenCalledTimes(1);
  hook.unmount();
});

it('sends the configured preview frame rate and switches object detection explicitly', () => {
  const {hook, bridge} = setup();
  expect(bridge.send).toHaveBeenLastCalledWith(expect.objectContaining({op:'subscribe_rgbd',max_fps:30}));
  expect(bridge.send.mock.lastCall?.[0]).not.toHaveProperty('detect_objects');
  hook.rerender({active:true,profile:{...defaultProfile,rgbdMaxFps:12},connection:'a'});
  expect(bridge.send).toHaveBeenLastCalledWith(expect.objectContaining({op:'subscribe_rgbd',max_fps:12}));
  hook.unmount();
  const detection = setup(true,true);
  expect(detection.bridge.send).toHaveBeenLastCalledWith(expect.objectContaining({op:'subscribe_rgbd',max_fps:30,detect_objects:true}));
  detection.hook.rerender({active:true,profile:{...defaultProfile,rgbdMaxFps:8},connection:'a'});
  expect(detection.bridge.send).toHaveBeenLastCalledWith(expect.objectContaining({op:'subscribe_rgbd',max_fps:8,detect_objects:true}));
  detection.hook.unmount();
});

it('only selects the complete typed preview graph for default AI without detection', () => {
  expect(hasWristPreview(defaultProfile, previewTopics)).toBe(true);
  expect(hasWristPreview(defaultProfile, previewTopics.slice(0, 2))).toBe(false);
  expect(hasWristPreview(defaultProfile, [...previewTopics.slice(0, 2), { ...previewTopics[2], types: ["sensor_msgs/msg/Image"] }])).toBe(false);
  for (const override of [{rgbdMaxWidth: 640}, {rgbdMaxHeight: 480}, {rgbdRgbTopic: "/custom"},
    {rgbdDepthTopic: "/custom"}, {rgbdCameraInfoTopic: "/custom"}]) {
    expect(hasWristPreview({...defaultProfile, ...override}, previewTopics)).toBe(false);
  }
  for (const [strict, detection, ai] of [[false,false,true], [true,true,true], [true,false,false]]) {
    const {bridge, hook} = setup(strict, detection, false, ai, previewTopics);
    expect(bridge.send.mock.calls[0][0].rgb_topic).toBe(defaultProfile.rgbdRgbTopic);
    hook.unmount();
  }
});

it('keeps the frame deadline and changes lease exactly once when preview stalls', () => {
  const {bridge, token, hook, emit, flush} = setup(true, false, false, true, previewTopics);
  const old = token();
  expect(bridge.send.mock.calls[0][0]).toMatchObject({ rgb_topic: previewTopics[0].name,
    depth_topic: previewTopics[1].name, camera_info_topic: previewTopics[2].name, rgb_fallback: true });
  emit({frame_age_ms: 480});
  flush();
  expect(hook.result.current[0].cloud).toBeTruthy();
  act(() => vi.advanceTimersByTime(21));
  expect(hook.result.current[0].cloud).toBeNull();
  expect(token()).toBe(old);
  act(() => vi.advanceTimersByTime(2100));
  expect(token()).toBe(old);
  flush();
  expect(token()).not.toBe(old);
  expect(bridge.send.mock.calls.map(([m])=>m.op)).toEqual(['subscribe_rgbd','unsubscribe_rgbd','subscribe_rgbd']);
  expect(bridge.send.mock.calls.at(-1)![0].rgb_topic).toBe(defaultProfile.rgbdRgbTopic);
  emit({subscription_id: old});
  flush();
  expect(hook.result.current[0].cloud).toBeNull();
  act(() => vi.advanceTimersByTime(8000));
  expect(bridge.send).toHaveBeenCalledTimes(3);
  hook.rerender({active:true, profile:defaultProfile, connection:'b'});
  expect(bridge.send.mock.calls.at(-1)![0].rgb_topic).toBe(previewTopics[0].name);
  hook.unmount();
});

it('keeps the lightweight subscription across a suspended paint without renewing visible geometry', () => {
  const {bridge, token, hook, emit, flush} = setup(true, false, false, true, previewTopics);
  const old = token();
  emit();
  flush();
  expect(hook.result.current[0].cloud).toBeTruthy();
  for (let sec = 2; sec <= 10; ++sec) {
    act(() => vi.advanceTimersByTime(400));
    const meta = encodeMeta();
    meta.rgb.header!.stamp!.sec = sec;
    meta.depth.header!.stamp!.sec = sec;
    emit({rgb: meta.rgb, depth: meta.depth});
  }
  expect(hook.result.current[0].cloud).toBeNull();
  flush();
  expect(token()).toBe(old);
  expect(hook.result.current[0].cloud).toBeTruthy();
  expect(bridge.send).toHaveBeenCalledTimes(1);
  hook.unmount();
});

it('rechecks an outage at paint and cancels pending fallback on cleanup', () => {
  const {bridge, token, hook, emit, flush, frames} = setup(true, false, false, true, previewTopics);
  act(() => vi.advanceTimersByTime(5000));
  emit();
  flush();
  expect(bridge.send).toHaveBeenCalledTimes(1);
  expect(hook.result.current[0].cloud).toBeTruthy();
  const old = token();
  act(() => vi.advanceTimersByTime(2200));
  emit({frame_age_ms: 500});
  flush();
  expect(token()).not.toBe(old);
  hook.rerender({active:true, profile:defaultProfile, connection:'b'});
  act(() => vi.advanceTimersByTime(2200));
  expect(frames.size).toBe(1);
  hook.unmount();
  expect(frames.size).toBe(0);
});

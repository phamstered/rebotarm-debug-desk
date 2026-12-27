import { renderHook } from "@testing-library/react";
import { useBrowserMonitorSubscriptions } from "./useBrowserMonitorSubscriptions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, decodeBridgeEnvelope } from "./bridge";
import { defaultProfile } from "./types";

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  send(payload: string) { this.sent.push(payload); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.onopen?.(); }
  message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  binaryMessage(value: ArrayBuffer) { this.onmessage?.({ data: value }); }
}

describe("BridgeClient", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  it("connects to the forwarded port, sends hello, and returns remote identity", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect({ ...defaultProfile, localPort: 19001 });
    const socket = FakeWebSocket.instances[0];
    expect(socket.url).toBe("ws://127.0.0.1:19001");
    socket.open();
    expect(JSON.parse(socket.sent[0])).toEqual({ op: "hello" });
    socket.message({
      op: "hello",
      bridge_version: "0.1.0",
      bridge_build_id: "abc1234def56",
      ros_distro: "humble",
      controllers_info_supported: true,
      friction_direction_supported: true,
      friction_triple_supported: true,
      managed_gravity_supported: true,
      wide_identification_supported: true,
    });
    await expect(connected).resolves.toEqual({
      bridge_version: "0.1.0",
      bridge_build_id: "abc1234def56",
      ros_distro: "humble",
      controllers_info_supported: true,
      friction_direction_supported: true,
      friction_triple_supported: true,
      managed_gravity_supported: true,
      wide_identification_supported: true,
    });
    expect(socket.binaryType).toBe("arraybuffer");
  });

  it("retains unchanged Monitor topics and ignores an obsolete subscription failure", async () => {
    const bridge = new BridgeClient();
    const request = vi.spyOn(bridge, "request").mockResolvedValue({op: "subscribed"});
    const onError = vi.fn();
    let fail!: (reason: Error) => void;
    request.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { rerender, unmount } = renderHook(
      (topics: Record<string, string>) => useBrowserMonitorSubscriptions(bridge, topics, onError),
      { initialProps: { "/a": "A", "/b": "B" } as Record<string, string> },
    );
    rerender({"/b": "B", "/c": "C"});
    expect(request.mock.calls.map(([m]) => [m.op, m.topic])).toEqual([
      ["subscribe", "/a"], ["subscribe", "/b"], ["unsubscribe", "/a"], ["subscribe", "/c"],
    ]);
    fail(new Error("obsolete"));
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalledWith(expect.stringContaining("obsolete"));
    unmount();
    expect(request.mock.calls.slice(-2).map(([m]) => m)).toEqual([
      {op: "unsubscribe", topic: "/b"}, {op: "unsubscribe", topic: "/c"},
    ]);
  });

  it("keeps browser system and Monitor interests when Inspector releases a shared topic", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", topic_unsubscribe_supported: true, runtime_gateway:true,
      object_detection_supported:true, visual_pick_supported:false });
    expect(await connected).toMatchObject({topic_unsubscribe_supported:true, runtime_gateway:true,
      object_detection_supported:true, visual_pick_supported:false});
    const topic = "/joints";
    const sub = { op: "subscribe", topic, type: "sensor_msgs/msg/JointState" };
    const unsub = { op: "unsubscribe", topic };
    bridge.send(sub);
    bridge.send(sub, "inspector");
    bridge.send(sub, "monitor");
    const before = socket.sent.length;
    await bridge.request(unsub, 10000, undefined, "inspector");
    await bridge.request(unsub);
    expect(socket.sent).toHaveLength(before);
    const pending = bridge.request(unsub, 10000, undefined, "monitor");
    const release = JSON.parse(socket.sent[before]);
    expect(release).toMatchObject(unsub);
    socket.message({ op: "unsubscribed", topic, request_id: release.request_id });
    await expect(pending).resolves.toMatchObject({ op: "unsubscribed", topic });
    bridge.close();
  });

  it("forgets rejected consumers without revoking a newer subscription", async () => {
    const bridge = new BridgeClient();
    const ready = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", topic_unsubscribe_supported: true });
    await ready;
    const topic = "/shared", sub = {op: "subscribe", topic, type: "std_msgs/msg/String"};
    const rejected = bridge.request(sub, 10000, undefined, "monitor");
    const obsolete = bridge.request(sub, 10000, undefined, "inspector");
    const latest = bridge.request(sub, 10000, undefined, "inspector");
    const id = (n: number) => JSON.parse(socket.sent[n]).request_id;
    socket.message({op: "subscribed", topic, request_id: id(3)});
    socket.message({op: "error", request_id: id(2), message: "old"});
    socket.message({op: "error", request_id: id(1), message: "invalid"});
    await expect(rejected).rejects.toThrow("invalid");
    await expect(obsolete).rejects.toThrow("old");
    await expect(latest).resolves.toMatchObject({op:"subscribed"});
    await bridge.request({op: "unsubscribe", topic}, 10000, undefined, "unrelated");
    expect(socket.sent).toHaveLength(4);
    const release = bridge.request({op: "unsubscribe", topic}, 10000, undefined, "inspector");
    expect(socket.sent).toHaveLength(5);
    socket.message({op:"unsubscribed", topic, request_id:id(4)});
    await release;
    bridge.close();
  });

  it("prevents a late browser socket from taking over a newer session", async () => {
    const bridge = new BridgeClient();
    const old = bridge.connect(defaultProfile);
    const next = bridge.connect(defaultProfile);
    const [stale, active] = FakeWebSocket.instances;
    active.open();
    active.message({op:"hello"});
    await next;
    stale.open();
    await expect(old).rejects.toThrow("已取消");
    bridge.send({op:"topics"});
    expect(stale.sent).toHaveLength(0);
    expect(JSON.parse(active.sent.at(-1)!)).toEqual({op:"topics"});
    bridge.close();
  });

  it("isolates a failed consumer while other listeners continue receiving telemetry", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello" });
    await connected;
    bridge.onMessage(() => { throw new Error("bad view"); });
    const healthy = vi.fn();
    bridge.onMessage(healthy);
    socket.message({ op: "topic_message", topic: "/camera" });
    socket.message({ op: "topic_message", topic: "/status" });
    expect(healthy).toHaveBeenCalledTimes(2);
    expect(healthy).toHaveBeenLastCalledWith(expect.objectContaining({ topic: "/status" }));
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    bridge.close();
  });

  it("decodes a binary image envelope without Base64 copying", async () => {
    const metadata = new TextEncoder().encode(JSON.stringify({
      op: "topic_message",
      topic: "/camera/color/image_raw",
      data: { width: 1, height: 1, encoding: "rgb8", step: 3, data_length: 3 },
    }));
    const frame = new Uint8Array(8 + metadata.length + 3);
    frame.set([0x52, 0x43, 0x49, 0x31]);
    new DataView(frame.buffer).setUint32(4, metadata.length, false);
    frame.set(metadata, 8);
    frame.set([4, 5, 6], 8 + metadata.length);

    const decoded = decodeBridgeEnvelope(frame.buffer);

    expect(decoded).toMatchObject({ op: "topic_message", topic: "/camera/color/image_raw" });
    expect([...(decoded.data as { data_bytes: Uint8Array }).data_bytes]).toEqual([4, 5, 6]);
  });

  it("decodes a binary RGBD envelope (RCD1)", () => {
    const metadata = new TextEncoder().encode(JSON.stringify({
      op: "rgbd_frame",
      tf_ok: true,
      data_length: 4,
      rgb: { width: 1, height: 1 },
      depth: { width: 1, height: 1 },
      camera_info: { k: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
    }));
    const frame = new Uint8Array(8 + metadata.length + 4);
    frame.set([0x52, 0x43, 0x44, 0x31]);
    new DataView(frame.buffer).setUint32(4, metadata.length, false);
    frame.set(metadata, 8);
    frame.set([1, 2, 3, 4], 8 + metadata.length);
    const decoded = decodeBridgeEnvelope(frame.buffer);
    expect(decoded.op).toBe("rgbd_frame");
    expect([...(decoded.rgbd_payload as Uint8Array)]).toEqual([1, 2, 3, 4]);
  });

  it("correlates request responses and lists topics", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await connected;
    const listed = bridge.listTopics();
    const request = JSON.parse(socket.sent.at(-1)!);
    expect(request.op).toBe("topics");
    expect(request.request_id).toBeTruthy();
    socket.message({ op: "topics", request_id: request.request_id, topics: [{ name: "/a", types: ["std_msgs/msg/String"] }] });
    await expect(listed).resolves.toEqual([{ name: "/a", types: ["std_msgs/msg/String"] }]);
  });

  it("requests ROS node/topic graph topology", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await connected;
    const graph = bridge.getGraph();
    const request = JSON.parse(socket.sent.at(-1)!);
    expect(request.op).toBe("graph");
    socket.message({
      op: "graph",
      request_id: request.request_id,
      nodes: [{ id: "topic:/joint_states", label: "/joint_states", kind: "topic", types: ["sensor_msgs/msg/JointState"] }],
      edges: [{ source: "node:/driver", target: "topic:/joint_states", relation: "publish" }],
    });
    await expect(graph).resolves.toEqual({
      nodes: [{ id: "topic:/joint_states", label: "/joint_states", kind: "topic", types: ["sensor_msgs/msg/JointState"] }],
      edges: [{ source: "node:/driver", target: "topic:/joint_states", relation: "publish" }],
    });
  });

  it("requests topic endpoint QoS and node details with correlated responses", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await connected;
    const topicDetails = bridge.getTopicInfo("/stm32/joint_commands");
    const topicRequest = JSON.parse(socket.sent.at(-1)!);
    expect(topicRequest).toMatchObject({ op: "topic_info", topic: "/stm32/joint_commands" });
    socket.message({ op: "topic_info", request_id: topicRequest.request_id, topic_info: { name: "/stm32/joint_commands", types: [], publishers: [], subscriptions: [] } });
    await expect(topicDetails).resolves.toMatchObject({ name: "/stm32/joint_commands" });

    const nodeDetails = bridge.getNodeInfo("/driver");
    const nodeRequest = JSON.parse(socket.sent.at(-1)!);
    expect(nodeRequest).toMatchObject({ op: "node_info", node: "/driver" });
    socket.message({ op: "node_info", request_id: nodeRequest.request_id, node_info: { name: "/driver", namespace: "/", publishers: [], subscriptions: [], services: [], clients: [] } });
    await expect(nodeDetails).resolves.toMatchObject({ name: "/driver" });
  });

  it("rejects bridge errors and emits topic/disconnect events", async () => {
    const bridge = new BridgeClient();
    const connected = bridge.connect(defaultProfile);
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await connected;
    const listener = vi.fn();
    bridge.onMessage(listener);
    const pending = bridge.request({ op: "resource", uri: "package://x/a.stl" });
    const request = JSON.parse(socket.sent.at(-1)!);
    socket.message({ op: "error", request_id: request.request_id, message: "missing" });
    await expect(pending).rejects.toThrow("missing");
    socket.message({ op: "topic_message", topic: "/a", data: 1 });
    socket.close();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ op: "topic_message", topic: "/a" }));
    expect(listener).toHaveBeenCalledWith({ op: "disconnected" });
  });

  it("supports a longer timeout for large URDF resources", async () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    try {
      const bridge = new BridgeClient();
      const connected = bridge.connect(defaultProfile);
      const socket = FakeWebSocket.instances[0];
      socket.open();
      socket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
      await connected;
      const pending = bridge.request({ op: "resource", uri: "package://robot/large.stl" }, 30_000);
      const request = JSON.parse(socket.sent.at(-1)!);
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      socket.message({ op: "resource", request_id: request.request_id, base64: "AQID" });
      await expect(pending).resolves.toMatchObject({ base64: "AQID" });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("rejects pending requests and ignores messages from a closed session", async () => {
    const bridge = new BridgeClient();
    const firstConnection = bridge.connect(defaultProfile);
    const firstSocket = FakeWebSocket.instances[0];
    firstSocket.open();
    firstSocket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await firstConnection;
    const listener = vi.fn();
    bridge.onMessage(listener);
    const pending = bridge.request({ op: "resource", uri: "package://robot/old.stl" });

    bridge.close();
    await expect(pending).rejects.toThrow("Bridge 连接已关闭");

    const secondConnection = bridge.connect(defaultProfile);
    const secondSocket = FakeWebSocket.instances[1];
    secondSocket.open();
    secondSocket.message({ op: "hello", bridge_version: "0.1.0", bridge_build_id: "testbuild0001", ros_distro: "humble" });
    await secondConnection;
    firstSocket.message({ op: "topic_message", topic: "/old", data: 1 });
    secondSocket.message({ op: "topic_message", topic: "/new", data: 2 });

    expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ topic: "/old" }));
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ topic: "/new" }));
  });

  it("throws if sending while disconnected", () => {
    expect(() => new BridgeClient().send({ op: "hello" })).toThrow("Bridge 尚未连接");
  });
});

function resourceFrame(id: string, length = 3, actual = 3) {
  const metadata = new TextEncoder().encode(JSON.stringify({ op: "resource", request_id: id, uri: "package://robot/a.stl", mime: "model/stl", data_length: length }));
  const frame = new Uint8Array(8 + metadata.length + actual);
  frame.set([82, 67, 82, 49]); new DataView(frame.buffer).setUint32(4, metadata.length, false); frame.set(metadata, 8);
  return frame.buffer;
}

describe("binary resource transport", () => {
  beforeEach(() => { FakeWebSocket.instances = []; vi.stubGlobal("WebSocket", FakeWebSocket); });
  it("validates frames and exposes a zero-copy byte view", () => {
    const frame = resourceFrame("request");
    const result = decodeBridgeEnvelope(frame);
    expect(result.resource_bytes?.buffer).toBe(frame);
    expect(result.resource_bytes?.byteLength).toBe(3);
    expect(() => decodeBridgeEnvelope(resourceFrame("request", 4, 3))).toThrow("长度");
    const invalid = new Uint8Array(frame.slice(0)); new DataView(invalid.buffer).setUint32(4, 100000, false);
    expect(() => decodeBridgeEnvelope(invalid.buffer)).toThrow("不完整");
  });
  it("caches binary resources, falls back to old Base64 replies and clears on reconnect", async () => {
    const bridge = new BridgeClient();
    const ready = bridge.connect(defaultProfile);
    const ws = FakeWebSocket.instances[0]; ws.open(); ws.message({ op: "hello" }); await ready;
    const resource = bridge.getResource("package://robot/a.stl");
    await Promise.resolve(); await Promise.resolve();
    const request = JSON.parse(ws.sent.at(-1)!);
    expect(request.encoding).toBe("binary");
    ws.binaryMessage(resourceFrame(request.request_id));
    expect((await resource).bytes.length).toBe(3);
    const sent = ws.sent.length;
    await bridge.getResource("package://robot/a.stl"); expect(ws.sent).toHaveLength(sent);
    bridge.close();
    const next = bridge.connect(defaultProfile); const newer = FakeWebSocket.instances[1]; newer.open(); newer.message({ op: "hello" }); await next;
    const legacy = bridge.getResource("package://robot/a.stl");
    await Promise.resolve(); await Promise.resolve();
    newer.message({ op: "resource", request_id: JSON.parse(newer.sent.at(-1)!).request_id, base64: "AQID" });
    expect([...(await legacy).bytes]).toEqual([1, 2, 3]); bridge.close();
  });
  it("aborts obsolete requests and does not leak request timeouts on send failure", async () => {
    const bridge = new BridgeClient();
    const abort = new AbortController();
    await expect(bridge.request({ op: "topics" })).rejects.toThrow("尚未连接");
    const ready = bridge.connect(defaultProfile); const ws = FakeWebSocket.instances[0]; ws.open(); ws.message({ op: "hello" }); await ready;
    const pending = bridge.request({ op: "resource" }, 30000, abort.signal);
    const id = JSON.parse(ws.sent.at(-1)!).request_id;
    abort.abort(); await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    ws.binaryMessage(resourceFrame(id)); // A late response cannot recreate the cancelled request.
    bridge.close();
  });
  it("lets native windows share the Rust byte cache without retaining another copy in each WebView", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    let bridge: BridgeClient;
    try { bridge = new BridgeClient(); }
    finally { delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; }
    const request = vi.spyOn(bridge, "request").mockResolvedValue({ op: "resource", resource_bytes: new Uint8Array([1, 2]), mime: "model/stl" });
    const [a, b] = await Promise.all([bridge.getResource("package://robot/a.stl"), bridge.getResource("package://robot/a.stl")]);
    expect(a).toBe(b);
    expect(request).toHaveBeenCalledOnce();
    await bridge.getResource("package://robot/a.stl");
    expect(request).toHaveBeenCalledTimes(2); // This second IPC reads the shared native cache.
    bridge.close();
  });
});

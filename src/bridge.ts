import type { BridgeEnvelope, ConnectionProfile, NodeDetails, RosGraph, TopicDetails, TopicInfo, NativeMonitorConfig, MonitorHistoryPage } from "./types";

export type BridgeHello = {
  runtime_gateway?: boolean;
  friction_sweep_supported?: boolean;
  friction_direction_supported?: boolean;
  friction_triple_supported?: boolean;
  wide_identification_supported?: boolean;
  managed_gravity_supported?: boolean;
  gravity_profiles_supported?: boolean;
  gravity_table_supported?: boolean;
  split_preview?: boolean;
  split_resources?: boolean;
  motor_control_supported?: boolean;
  controllers_info_supported?: boolean;
  topic_unsubscribe_supported?: boolean;
  delivery_stats_supported?: boolean;
  rgbd_subscription_id_supported?: boolean;
  object_detection_supported?: boolean;
  visual_pick_supported?: boolean;
  rgb_target_tracking_supported?: boolean;
  bridge_version?: string;
  bridge_build_id?: string;
  ros_distro?: string;
};

import { decodeBase64 } from "./urdfLogic";
import { SessionResourceCache, loadAborted } from "./resourceCacheLogic";

type Listener = (message: BridgeEnvelope) => void;

export { decodeBridgeEnvelope } from "./bridgeWireLogic";
import { decodeBridgeEnvelope } from "./bridgeWireLogic";
import { terminalPublish } from "./terminalLogLogic";
import { NativeBridgeTransport } from "./nativeBridgeLogic";

export class BridgeClient {
  private generation = 0;
  private native: NativeBridgeTransport | null = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
    ? new NativeBridgeTransport(message => {
      if (message.op === "disconnected") this.resources.clear();
      this.deliver(message);
    }) : null;
  private socket: WebSocket | null = null;
  // Browser-only ownership. Native windows share Rust's SubscriptionRegistry.
  private browserConsumers = new Map<string, Map<string, string | undefined>>();
  // Desktop retains bytes once in Rust; the WebView only coalesces in-flight
  // loads. Browser fallback owns its own bounded connection cache.
  private resources = new SessionResourceCache(this.native ? 0 : 128 * 1024 * 1024);
  private listeners = new Set<Listener>();
  private pending = new Map<
    string,
    { resolve(message: BridgeEnvelope): void; reject(error: Error): void }
  >();

  private lastListenerError = new WeakMap<Listener, number>();

  private deliver(message: BridgeEnvelope) {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch (reason) {
        // A broken view must not interrupt other consumers or close a healthy socket.
        const now = performance.now();
        if (now - (this.lastListenerError.get(listener) ?? -Infinity) < 5000) continue;
        this.lastListenerError.set(listener, now);
        terminalPublish({ source: "Connection", level: "error",
          message: `Bridge 页面分发失败（${message.op}），${String(reason)}` });
      }
    }
  }

  private rejectPending(error: Error) {
    this.pending.forEach(({ reject }) => reject(error));
    this.pending.clear();
  }

  private connectOnce(profile: ConnectionProfile): Promise<BridgeHello> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${profile.localPort}`);
      socket.binaryType = "arraybuffer";
      const generation = this.generation;
      let opened = false;
      let helloResolved = false;
      const timer = window.setTimeout(() => {
        socket.close();
        reject(new Error(opened ? "Bridge hello 超时" : "Bridge WebSocket 连接超时"));
      }, 8000);
      const finishHello = (hello: BridgeHello) => {
        if (helloResolved) return;
        helloResolved = true;
        window.clearTimeout(timer);
        resolve(hello);
      };
      socket.onopen = () => {
        if (generation !== this.generation) {
          window.clearTimeout(timer);
          socket.close();
          reject(new Error("Bridge 连接已取消"));
          return;
        }
        opened = true;
        this.socket = socket;
        this.send({ op: "hello" });
      };
      socket.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("无法连接 Jetson Bridge"));
      };
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        let message: BridgeEnvelope;
        try { message = decodeBridgeEnvelope(event.data as string | ArrayBuffer); }
        catch (reason) { this.rejectPending(new Error(`Bridge 协议错误：${String(reason)}`)); socket.close(); return; }
        if (message.request_id && this.pending.has(message.request_id)) {
          const pending = this.pending.get(message.request_id)!;
          if (message.op === "error") pending.reject(new Error(message.message ?? "Bridge 请求失败"));
          else pending.resolve(message);
          this.pending.delete(message.request_id);
        }
        if (message.op !== "resource") this.deliver(message);
        if (!helloResolved && message.op === "hello") {
          finishHello({
            runtime_gateway: message.runtime_gateway,
            friction_sweep_supported: message.friction_sweep_supported,
            friction_direction_supported: message.friction_direction_supported,
            friction_triple_supported: message.friction_triple_supported,
            wide_identification_supported: message.wide_identification_supported,
            managed_gravity_supported: message.managed_gravity_supported,
            gravity_profiles_supported: message.gravity_profiles_supported,
            gravity_table_supported: message.gravity_table_supported,
            rgbd_subscription_id_supported: message.rgbd_subscription_id_supported,
            object_detection_supported: message.object_detection_supported,
            visual_pick_supported: message.visual_pick_supported,
            rgb_target_tracking_supported: message.rgb_target_tracking_supported,
            topic_unsubscribe_supported: message.topic_unsubscribe_supported,
            delivery_stats_supported: message.delivery_stats_supported,
            motor_control_supported: message.motor_control_supported,
            controllers_info_supported: message.controllers_info_supported,
            bridge_version: message.bridge_version,
            bridge_build_id: message.bridge_build_id,
            ros_distro: message.ros_distro,
          });
        }
      };
      socket.onclose = () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.browserConsumers.clear();
        this.resources.clear();
        this.rejectPending(new Error("Bridge 连接已断开"));
        if (opened) this.deliver({ op: "disconnected" });
        if (!helloResolved) {
          window.clearTimeout(timer);
          reject(new Error("Bridge 连接在 hello 完成前断开"));
        }
      };
    });
  }

  async connect(profile: ConnectionProfile): Promise<BridgeHello> {
    this.close();
    const generation = this.generation;
    let lastError: unknown = new Error("Bridge 尚未就绪");
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (generation !== this.generation) throw new Error("Bridge 连接已取消");
      try {
        const hello = this.native ? await this.native.connect(profile.localPort, profile) : await this.connectOnce(profile);
        if (generation !== this.generation) throw new Error("Bridge 连接已取消");
        return hello;
      } catch (error) {
        if (generation !== this.generation) throw new Error("Bridge 连接已取消");
        lastError = error;
        await new Promise((resolve) => window.setTimeout(resolve, 500));
      }
    }
    throw lastError;
  }

  close() {
    this.generation++;
    this.native?.close();
    this.browserConsumers.clear();
    this.resources.clear();
    const socket = this.socket;
    this.socket = null;
    this.rejectPending(new Error("Bridge 连接已关闭"));
    socket?.close();
  }

  async attach(): Promise<BridgeHello> {
    if (!this.native) throw new Error("独立页面需要桌面运行环境");
    this.close();
    return this.native.connect();
  }

  onMessage(listener: Listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  configureMonitor(config: NativeMonitorConfig): Promise<void> {
    if (!this.native) return Promise.reject(new Error("原生 Monitor 历史需要桌面环境"));
    return this.native.configureMonitor(config);
  }

  monitorHistory(after: number): Promise<MonitorHistoryPage> {
    if (!this.native) return Promise.reject(new Error("原生 Monitor 历史需要桌面环境"));
    return this.native.monitorHistory(after);
  }

  send(message: BridgeEnvelope, consumer = "default") {
    if (this.native) { this.native.send(message, consumer); return; }
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Bridge 尚未连接");
    }
    this.socket.send(JSON.stringify(message));
    if (message.op === "subscribe" && message.topic) {
      const owners = this.browserConsumers.get(message.topic) ?? new Map<string, string | undefined>();
      owners.set(consumer, message.request_id);
      this.browserConsumers.set(message.topic, owners);
    }
  }

  request(message: BridgeEnvelope, timeoutMs = 10000, signal?: AbortSignal, consumer = "default"): Promise<BridgeEnvelope> {
    if (this.native) return this.native.request(message, timeoutMs, signal, consumer);
    if (signal?.aborted) return Promise.reject(loadAborted());
    if (message.op === "unsubscribe" && message.topic) {
      const owners = this.browserConsumers.get(message.topic);
      owners?.delete(consumer);
      if (owners?.size) return Promise.resolve({ op: "unsubscribed", topic: message.topic });
      this.browserConsumers.delete(message.topic);
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        window.clearTimeout(timer); signal?.removeEventListener("abort", abort);
        this.pending.delete(requestId);
      };
      const abort = () => { cleanup(); reject(loadAborted()); };
      const timer = window.setTimeout(() => { cleanup(); reject(new Error(`${message.op} 请求超时`)); }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (response) => { cleanup(); resolve(response); },
        reject: (error) => {
          // A rejected subscription is not an owner. An older rejection must
          // never remove a consumer that already subscribed again.
          if (message.op === "subscribe" && message.topic) {
            const owners = this.browserConsumers.get(message.topic);
            if (owners?.get(consumer) === requestId) {
              owners.delete(consumer);
              if (!owners.size) this.browserConsumers.delete(message.topic);
            }
          }
          cleanup();
          reject(error);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.send({ ...message, request_id: requestId }, consumer); }
      catch (reason) { cleanup(); reject(reason); }
    });
  }

  getResource(uri: string, signal?: AbortSignal) {
    return this.resources.get(uri, async (requestSignal) => {
      const response = await this.request({ op: "resource", uri, encoding: "binary" }, 30_000, requestSignal);
      if (!response.resource_bytes && response.base64 == null) throw new Error(`Bridge 未返回资源：${uri}`);
      return { bytes: response.resource_bytes ?? decodeBase64(response.base64!), mime: response.mime ?? "application/octet-stream" };
    }, signal);
  }

  async listTopics(refresh = false): Promise<TopicInfo[]> {
    const response = await this.request({ op: "topics", ...(refresh ? { refresh: true } : {}) });
    return response.topics ?? [];
  }

  async getGraph(): Promise<RosGraph> {
    const response = await this.request({ op: "graph" });
    return { nodes: response.nodes ?? [], edges: response.edges ?? [] };
  }

  async getTopicInfo(topic: string): Promise<TopicDetails> {
    const response = await this.request({ op: "topic_info", topic });
    if (!response.topic_info) throw new Error("Bridge 未返回 Topic 详情");
    return response.topic_info;
  }

  async getNodeInfo(node: string): Promise<NodeDetails> {
    const response = await this.request({ op: "node_info", node });
    if (!response.node_info) throw new Error("Bridge 未返回 Node 详情");
    return response.node_info;
  }
}

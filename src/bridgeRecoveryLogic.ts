import { useEffect, useRef, useState } from "react";
import type { BridgeClient, BridgeHello } from "./bridge";
import type { ConnectionProfile, TopicInfo } from "./types";
import { terminalPublish } from "./terminalLogLogic";

type Recovery = {
  bridge: BridgeClient;
  main: boolean;
  connected: boolean;
  profile: ConnectionProfile;
  port: number | null;
  reset(): void;
  restored(profile: ConnectionProfile, hello: BridgeHello, topics: TopicInfo[]): void;
  failed(reason: string): void;
};

/** Reuse only the authenticated forward. Native attach validates the actual
 * port and profile. Never start a new remote service or replay a request. */
export function useBridgeRecovery(options: Recovery) {
  const current = useRef(options);
  current.current = options;
  const attempt = useRef(0);
  const [recovering, setRecovering] = useState(false);
  const { bridge, main } = options;
  useEffect(() => {
    if (!main) return;
    let pending = false;
    const unsubscribe = bridge.onMessage(message => {
      if (message.op === "preview_link") {
        terminalPublish({ source: "Camera", level: message.ready ? "info" : "warn",
          message: message.ready ? (message.message || "图像通道已恢复") : `图像通道重连中，${message.message}` });
        return;
      }
      const session = current.current;
      if (message.op !== "disconnected" || !session.connected || pending) return;
      const reason = message.message || "Bridge WebSocket 意外关闭";
      if (!session.port) { session.failed(reason); return; }
      pending = true;
      const generation = ++attempt.current;
      const profile = { ...session.profile, localPort: session.port };
      session.reset();
      setRecovering(true);
      terminalPublish({ source: "Connection", level: "warn",
        message: `${reason}。正在通过原 SSH 隧道恢复 Bridge 连接` });
      void (async () => {
        try {
          const hello = await bridge.connect(profile);
          if (generation !== attempt.current) return;
          const topics = await bridge.listTopics();
          if (generation !== attempt.current) return;
          current.current.restored(profile, hello, topics);
          terminalPublish({ source: "Connection", level: "info", message: "Bridge 已重连，正在恢复只读订阅" });
        } catch (error) {
          if (generation !== attempt.current) return;
          bridge.close();
          current.current.failed(`${reason}。Bridge 自动重连失败，${String(error)}`);
        } finally {
          pending = false;
          if (generation === attempt.current) setRecovering(false);
        }
      })();
    });
    return () => {
      unsubscribe();
      attempt.current++;
      if (pending) bridge.close();
    };
  }, [bridge, main]);

  return { recovering, cancel() {
    attempt.current++;
    setRecovering(false);
    bridge.close();
  } };
}

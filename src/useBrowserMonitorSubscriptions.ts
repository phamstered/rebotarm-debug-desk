import { useEffect, useRef } from "react";
import type { BridgeClient } from "./bridge";

// Only for the browser fallback. Native Monitor owns its subscriptions in Rust.
// Retain unchanged streams when users add or remove a panel.
export function useBrowserMonitorSubscriptions(
  bridge: BridgeClient, topics: Record<string, string> | null, onError: (message: string) => void,
) {
  const active = useRef(new Map<string, { type: string }>());
  const key = JSON.stringify(topics);
  useEffect(() => {
    const current = active.current;
    const desired = new Map(Object.entries(JSON.parse(key) ?? {}) as [string, string][]);
    for (const [topic, previous] of current) {
      if (desired.get(topic) === previous.type) continue;
      current.delete(topic);
      void bridge.request({ op: "unsubscribe", topic }, 10000, undefined, "monitor").catch(() => {});
    }
    if (key === "null") return;
    onError("");
    for (const [topic, type] of desired) {
      if (current.has(topic)) continue;
      const entry = { type };
      current.set(topic, entry);
      void bridge.request({ op: "subscribe", topic, type }, 10000, undefined, "monitor").catch(reason => {
        if (current.get(topic) === entry) onError(`Monitor 订阅失败 ${topic}：${String(reason)}`);
      });
    }
  }, [bridge, key, onError]);
  useEffect(() => () => {
    for (const topic of active.current.keys()) {
      void bridge.request({ op: "unsubscribe", topic }, 10000, undefined, "monitor").catch(() => {});
    }
    active.current.clear();
  }, [bridge]);
}

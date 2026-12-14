import { useCallback, useEffect, useRef, useState } from "react";
import type { BridgeClient } from "./bridge";
import { createCommandPayload } from "./motorLogic";
import { terminalPublish } from "./terminalLogLogic";
import type { BridgeEnvelope, RobotTaskState } from "./types";
import "./robotRuntime.css";

const phases: Record<RobotTaskState["phase"], string> = {
  idle: "空闲", accepted: "已受理", running: "执行中", paused: "已暂停", stopping: "等待停止确认",
  uncertain: "等待现场核验", succeeded: "已完成", failed: "失败", canceled: "已取消",
};
export function runtimeState(reply: BridgeEnvelope, id?: string) {
  const value = reply.runtime;
  if (reply.op !== "runtime_state" || !value || (id && value.command_id !== id) ||
      !Object.hasOwn(phases, value.phase) || typeof value.revision !== "string" || !/^\d{1,20}$/.test(value.revision) ||
      typeof value.command_id !== "string" || typeof value.supervised !== "boolean" ||
      (value.phase === "idle" ? !!value.command_id : !/^[a-zA-Z0-9-]{1,60}$/.test(value.command_id)) ||
      [value.kind, value.plan, value.stage, value.message].some(field => typeof field !== "string") ||
      value.terminal !== ["succeeded", "failed", "canceled"].includes(value.phase) ||
      value.busy !== (!value.terminal && value.phase !== "idle")) {
    throw new Error("Runtime 响应无效，请按任务编号重新核验");
  }
  return value;
}
const report = (message: string, level: "warn" | "error" | "info" = "info", task = "") =>
  terminalPublish({ source: "Robot Runtime", message, level, task });

/** Desktop supervision is opt-in. Viewing an existing task never adopts or renews it. */
export function RobotRuntimePanel({bridge, active}: {bridge: BridgeClient; active: boolean}) {
  const [state, setState] = useState<RobotTaskState>();
  const [plan, setPlan] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [owned, setOwned] = useState("");
  const [unresolved, setUnresolved] = useState("");
  const current = useRef("");
  const epoch = useRef(0);
  const revision = useRef(-1n);
  const inFlight = useRef<BridgeEnvelope["operation"]>(undefined);
  const latest = useRef(active);
  latest.current = active;

  const release = useCallback((id: string) => {
    if (id !== current.current) return;
    current.current = "";
    setOwned("");
    setConfirmed(false);
  }, []);

  const cancel = useCallback((id: string) => {
    if (!id) return;
    release(id);
    setUnresolved(id);
    const token = ++epoch.current;
    inFlight.current = undefined;
    setWaiting(false);
    void bridge.request({op:"runtime_task", operation:"cancel", command_id:id}, 3000).then(reply => {
      if (token !== epoch.current) return;
      const result = runtimeState(reply, id);
      setState(result);
      if (result.terminal) setUnresolved("");
      report(result.message || phases[result.phase], "warn", id);
    }).catch(error => {
      if (token === epoch.current) report(`取消结果待核验 · ${String(error)}`, "warn", id);
    });
  }, [bridge, release]);

  useEffect(() => {
    if (!active) {
      setConfirmed(false);
      cancel(current.current);
    }
  }, [active, cancel]);

  useEffect(() => () => {
    ++epoch.current;
    const id = current.current;
    current.current = "";
    if (id) void bridge.request({op:"runtime_task",operation:"cancel",command_id:id},3000).catch(() => {});
  }, [bridge]);

  const call = useCallback(async (operation: NonNullable<BridgeEnvelope["operation"]>, id: string,
                                    extra: Partial<BridgeEnvelope> = {}) => {
    if (!latest.current) return;
    // An operator action supersedes a pending heartbeat. Ignore its delayed
    // response so it cannot roll the UI back to the pre-pause phase.
    if (inFlight.current && (inFlight.current !== "heartbeat" || operation === "heartbeat")) return;
    inFlight.current = operation;
    const token = ++epoch.current;
    if (operation !== "heartbeat") setWaiting(true);
    try {
      const reply = await bridge.request({op:"runtime_task", operation, ...(id ? {command_id:id} : {}), ...extra}, 2500);
      if (token !== epoch.current) return;
      if (operation === "submit" && reply.op === "runtime_rejected" && reply.command_id === id) {
        release(id);
        report(reply.message || "任务未受理", "warn", id);
        return;
      }
      const result = runtimeState(reply, id);
      if (operation === "submit") {
        if (!result.supervised || !result.command_id) throw new Error("任务归属不匹配");
        if (!latest.current) { cancel(id); return; }
        if (result.busy) setOwned(id);
      }
      if (operation !== "heartbeat" || BigInt(result.revision) > revision.current) {
        revision.current = BigInt(result.revision);
        setState(result);
        report(result.message || phases[result.phase], result.phase === "failed" ? "error" : "info", result.command_id);
      }
      if (result.terminal) { release(result.command_id); setUnresolved(""); }
    } catch (error) {
      if (token !== epoch.current) return;
      report(`${String(error)}${id ? " · " + id : ""}`, "error", id);
      if (operation !== "observe") {
        release(id);
        setUnresolved(id);
      }
      setState(undefined);
    } finally {
      if (token === epoch.current) { inFlight.current = undefined; setWaiting(false); }
    }
  }, [bridge, cancel, release]);

  useEffect(() => {
    if (!active || !owned) return;
    const timer = window.setInterval(() => void call("heartbeat",owned), 500);
    return () => window.clearInterval(timer);
  }, [active, owned, call]);

  const submit = (kind: "inspect" | "group") => {
    if (!active || current.current || unresolved || state?.busy || inFlight.current) return;
    const id = crypto.randomUUID();
    current.current = id;
    setConfirmed(false);
    void call("submit", id, kind === "group" ? {kind, plan, confirmation:"ARMED"} : {kind});
  };
  const disabled = !active || !!owned || waiting || !!unresolved || !!state?.busy;
  const stopOutput = () => {
    cancel(current.current);
    void bridge.request(createCommandPayload(3)).then(() =>
      report("已请求 DISABLE，请通过新鲜固件反馈核实输出关闭", "warn"))
      .catch(error => report(String(error), "error"));
  };
  return <section className="edge-runtime" aria-label="Jetson 任务管理">
    <div className="edge-heading">
      <div><h2>Jetson 任务</h2><span>本机自主任务由 Jetson 管理。离开本页会请求取消本页发起的监督任务。</span></div>
      <button type="button" disabled={waiting || !active} onClick={() => void call("observe",unresolved || owned)}>手动检查状态</button>
    </div>
    <div className="edge-state" role="status">
      <strong>{unresolved ? "待核验" : state ? phases[state.phase] : "未查询"}</strong>
      {state?.command_id && <span>{state.supervised ? "远程监督" : "本机自主"} · {state.plan || state.kind} · {state.stage}</span>}
      <code>{unresolved || state?.command_id}</code>
    </div>
    <div className="edge-line">
      <button type="button" disabled={disabled} onClick={() => submit("inspect")}>验证感知链路</button>
      <span>检查 3 组新鲜观测，不下发运动</span>
    </div>
    <div className="edge-line">
      <label>已安装的动作组<input aria-label="动作组配置名" value={plan} placeholder="配置名" maxLength={64}
        disabled={disabled} onChange={event => {setPlan(event.target.value);setConfirmed(false);}} /></label>
      <label><input type="checkbox" checked={confirmed} disabled={disabled && !(owned && state?.phase === "paused")}
        onChange={event => setConfirmed(event.target.checked)}/>已核对动作组和现场，允许机械臂与夹爪运动</label>
      {owned && state?.kind === "group" ? (state.phase === "paused" ?
        <button type="button" disabled={!confirmed || waiting} onClick={() => {setConfirmed(false);void call("resume",owned,{confirmation:"ARMED"});}}>继续执行</button> :
        <button type="button" disabled={waiting || state.phase !== "running"} onClick={() => void call("pause",owned,{confirmation:"ARMED"})}>暂停</button>) :
        <button type="button" disabled={disabled || !confirmed || !/^[A-Za-z0-9-]{1,64}$/.test(plan)} onClick={() => submit("group")}>启动监督任务</button>}
    </div>
    <div className="edge-line">
      <button type="button" className="edge-stop" disabled={!(owned || unresolved || current.current)} onClick={() => cancel(current.current || unresolved)}>取消本次任务</button>
      <details><summary>直接关闭输出</summary><p>机械臂和夹爪会失去输出，请先可靠支撑。</p>
        <button type="button" className="edge-stop" onClick={stopOutput}>停止并 DISABLE</button>
      </details>
    </div>
  </section>;
}

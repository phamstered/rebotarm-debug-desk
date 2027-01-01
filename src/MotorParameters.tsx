import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { ActionButton, ActionIcon } from "./ActionButton";
import type { BridgeClient } from "./bridge";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import type { MotorControlCapabilities } from "./types";
import {
  changedParameter, decodeMotorParameters, motorParameterFields, parameterGroups,
  parameterReadGate, parameterText, type MotorParameterSnapshot,
} from "./motorParameterLogic";
import "./motorParameters.css";

async function exportSnapshot(snapshot: MotorParameterSnapshot) {
  const content = JSON.stringify(snapshot, null, 2);
  const filename = "motor-parameters-" + snapshot.received_at.replace(/[:.]/g, "-") + ".json";
  if (nativeDesktop()) {
    const localPath = await save({ defaultPath: filename, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!localPath) return false;
    await invoke("save_diagnostics_snapshot", { localPath, content });
  } else {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([content], { type: "application/json" }));
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 0);
  }
  return true;
}

const ParameterTable = memo(function ParameterTable({ snapshot, previous }: {
  snapshot: MotorParameterSnapshot; previous?: MotorParameterSnapshot;
}) {
  const [group, setGroup] = useState<string>("全部");
  const [joint, setJoint] = useState(0);
  const columns = snapshot.motors.filter(motor => !joint || motor.joint === joint);
  return <>
    <div className="parameter-filters">
      <div role="group" aria-label="参数分组">
        {["全部", ...parameterGroups].map(item =>
          <ActionButton key={item} aria-pressed={group === item} onClick={() => setGroup(item)}>{item}</ActionButton>)}
      </div>
      <select aria-label="查看关节" value={joint} onChange={event => setJoint(Number(event.target.value))}>
        <option value={0}>七轴对比</option>
        {snapshot.motors.map(m => <option key={m.joint} value={m.joint}>J{m.joint}</option>)}
      </select>
    </div>
    <div className="parameter-scroll" role="region" aria-label="参数表滚动区" tabIndex={0}>
      <table className={joint ? "single-axis" : ""} aria-label="电机寄存器快照">
        <thead><tr><th scope="col">参数 <small>RID</small></th>{columns.map(motor => {
          const failed = motor.parameters.filter(cell => cell.result !== "OK").length;
          return <th scope="col" key={motor.joint}>J{motor.joint}
            <small className={failed ? "parameter-warning" : ""}>{failed ? failed + " 项异常" : "24 / 24"}</small>
          </th>;
        })}</tr></thead>
        <tbody>{motorParameterFields.map((field, index) => {
          if (group !== "全部" && field.group !== group) return null;
          return <tr key={field.rid}>
            <th scope="row"><span>{field.label}</span><small>{field.name} · {field.rid}</small></th>
            {columns.map(motor => {
              const cell = motor.parameters[index];
              const last = previous?.motors[motor.joint - 1].parameters[index];
              const changed = changedParameter(cell, last);
              const detail = ["J" + motor.joint, field.name, field.type, cell.value ?? cell.result, cell.raw].filter(x => x != null).join(" · ");
              return <td key={motor.joint} title={detail} className={cell.result !== "OK" ? "parameter-warning" : changed ? "parameter-changed" : ""}>
                {parameterText(cell)}
                {changed && last && <small>上次 {parameterText(last)}</small>}
                {!!joint && cell.raw && <small>{cell.raw}</small>}
              </td>;
            })}
          </tr>;
        })}</tbody>
      </table>
    </div>
    <p className="parameter-note">按驱动器寄存器原值显示。ACC、DEC 的单位和 Deta 是否生效取决于驱动器版本。单轴视图可查原始字。</p>
  </>;
});

type Props = {
  bridge: BridgeClient;
  caps: MotorControlCapabilities | null;
  busy: boolean;
  unavailable?: string;
};
export const MotorParameters = memo(function MotorParameters({ bridge, caps, busy, unavailable }: Props) {
  const [snapshot, setSnapshot] = useState<MotorParameterSnapshot>();
  const [previous, setPrevious] = useState<MotorParameterSnapshot>();
  const [expanded, setExpanded] = useState(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
  const panel = useRef<HTMLElement>(null);
  const gate = !caps && unavailable ? unavailable : parameterReadGate(caps, busy);
  const identity = [caps?.source_id, caps?.boot_id, caps?.control_epoch, caps?.last_command_sequence].join("/");
  useLayoutEffect(() => {
    if (current.current) {
      current.current.abort();
      current.current = null;
      setLoading(false);
      setError("驱动状态已变化，本次读取已取消");
    }
  }, [gate, identity]);
  useLayoutEffect(() => () => current.current?.abort(), []);

  // Keep DISABLE pinned. When the scan opens, position its first row below
  // the actual wrapped toolbar, including after a narrow-window resize.
  useLayoutEffect(() => {
    const element = panel.current;
    if (!expanded || !snapshot || !element) return;
    const toolbar = element.parentElement?.querySelector<HTMLElement>(".motor-command-toolbar");
    if (!toolbar) return;
    const page = element.closest(".motor-page");
    let offset = 0;
    const measure = () => {
      const top = element.getBoundingClientRect().top - (page?.getBoundingClientRect().top ?? 0);
      const aligned = !offset || Math.abs(top - offset) < 2;
      offset = (parseFloat(getComputedStyle(toolbar).top) || 0) + toolbar.offsetHeight + 12;
      element.style.setProperty("--parameter-offset", offset + "px");
      if (aligned) element.scrollIntoView?.({ block: "start", behavior: "instant" });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [expanded, snapshot]);

  async function read() {
    if (!caps || gate || current.current || saving) return;
    const request = new AbortController();
    current.current = request;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const reply = await bridge.request({ op: "motor_parameters" }, 11000, request.signal);
      if (request.signal.aborted) return;
      if (reply.op !== "motor_parameters") throw new Error(reply.message || "未收到参数快照，请核对 Bridge 版本");
      const next = decodeMotorParameters(reply.motor_parameters, caps);
      setPrevious(snapshot);
      setSnapshot(next);
      setExpanded(true);
    } catch (reason) {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (current.current === request) {
        current.current = null;
        setLoading(false);
      }
    }
  }

  async function download() {
    if (!snapshot || saving || current.current) return;
    setSaving(true);
    setNotice("");
    try {
      if (await exportSnapshot(snapshot)) setNotice("已导出 JSON 快照");
    } catch (reason) {
      setNotice("导出失败，" + (reason instanceof Error ? reason.message : String(reason)));
    } finally { setSaving(false); }
  }

  const { valid, count, changed, compared } = useMemo(() => {
    let valid = 0, count = 0, changed = 0, compared = 0;
    snapshot?.motors.forEach((motor, i) => motor.parameters.forEach((cell, j) => {
      const last = previous?.motors[i].parameters[j];
      ++count;
      if (cell.result !== "OK") return;
      ++valid;
      if (last?.result === "OK") ++compared;
      if (changedParameter(cell, last)) ++changed;
    }));
    return { valid, count, changed, compared };
  }, [snapshot, previous]);
  const historical = snapshot && (error || loading || gate || snapshot.control_epoch !== caps?.control_epoch ||
    snapshot.command_sequence !== caps?.last_command_sequence);
  return <section ref={panel} className="motor-parameters" aria-label="电机参数">
    <div className="parameter-top">
      <div className="parameter-title">
        <h2>电机参数</h2><span>只读</span>
        <p aria-live="polite">{loading ? "正逐轴读取 168 项参数…" : gate || (!snapshot ? "7 个驱动器，每轴 24 项" : "")}</p>
      </div>
      <div className="parameter-actions">
        {snapshot && <>
          <ActionButton aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "查看快照"}</ActionButton>
          <ActionButton onClick={() => void download()} disabled={saving || loading}><ActionIcon name="download" />{saving ? "导出中…" : "导出 JSON"}</ActionButton>
        </>}
        <ActionButton className="parameter-read" onClick={() => void read()} disabled={!!gate || loading || saving} aria-busy={loading} title={gate || undefined}>
          <ActionIcon name="refresh" />{loading ? "读取中…" : snapshot ? "重新读取" : "读取七轴参数"}
        </ActionButton>
      </div>
    </div>
    {error && <p className="parameter-warning" role="alert">读取失败，{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {snapshot && <>
      <div className="parameter-summary" role="status">
        <time dateTime={snapshot.received_at}>{historical ? "历史快照" : valid ? "采集完成" : "未读到有效参数"} · {new Date(snapshot.received_at).toLocaleString("zh-CN", { hour12: false })}</time>
        <span className={valid < count ? "parameter-warning" : ""}>{valid} / {count} 项有效{valid < count && " · " + (count - valid) + " 项异常"}</span>
        <span>耗时 {snapshot.duration_ms} ms</span>
        {previous && <span>{compared ? "较上次 " + changed + " 项数值变化" : "两次快照无可比读数"}</span>}
      </div>
      {expanded && <ParameterTable snapshot={snapshot} previous={previous} />}
    </>}
  </section>;
});

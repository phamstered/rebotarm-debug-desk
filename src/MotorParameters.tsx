import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { ActionButton, ActionIcon } from "./ActionButton";
import type { BridgeClient } from "./bridge";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import type { MotorControlCapabilities } from "./types";
import {
  changedParameter, decodeMotorParameters, parameterReadGate, type MotorParameterSnapshot,
} from "./motorParameterLogic";
import { MotorParameterTable } from "./MotorParameterTable";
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

type Props = {
  bridge: BridgeClient;
  caps: MotorControlCapabilities | null;
  busy: boolean;
  unavailable?: string;
};
export const MotorParameters = memo(function MotorParameters({ bridge, caps, busy, unavailable }: Props) {
  const [snapshot, setSnapshot] = useState<MotorParameterSnapshot>();
  const [previous, setPrevious] = useState<MotorParameterSnapshot>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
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
  const state = historical ? "历史快照" : !valid ? "未读到有效参数" : valid < count ? "部分异常" : "采集完成";
  return <section className="motor-parameters" aria-label="电机参数">
    <div className="parameter-top">
      <div className="parameter-summary" role="status">
        <h2><ActionIcon name="lock" />只读</h2>
        {snapshot ? <>
          <time dateTime={snapshot.received_at} className={historical ? "parameter-warning" : ""}>
            {state} · {new Date(snapshot.received_at).toLocaleString("zh-CN", { hour12: false })}
          </time>
          <strong className={valid < count ? "parameter-warning" : ""}>{valid} / {count} 项有效{valid < count && " · " + (count - valid) + " 项异常"}</strong>
          <span>耗时 {snapshot.duration_ms} ms</span>
          {previous && <span>{compared ? "较上次 " + changed + " 项数值变化" : "两次快照无可比读数"}</span>}
        </> : <><strong>七轴参数目录</strong><span>7 个驱动器 × 24 项寄存器</span></>}
      </div>
      <div className="parameter-actions">
        {snapshot && <ActionButton onClick={() => void download()} disabled={saving || loading}>
          <ActionIcon name="download" />{saving ? "导出中…" : "导出 JSON"}
        </ActionButton>}
        <ActionButton className="parameter-read primary" onClick={() => void read()} disabled={!!gate || loading || saving} aria-busy={loading} title={gate || undefined}>
          <ActionIcon name="refresh" />{loading ? "读取中…" : snapshot ? "重新读取" : "读取七轴参数"}
        </ActionButton>
      </div>
    </div>
    {(gate || loading) && <p className="parameter-gate" aria-live="polite">{loading ? "正逐轴读取 168 项参数…" : gate}</p>}
    {error && <p className="parameter-warning" role="alert">读取失败，{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <MotorParameterTable snapshot={snapshot} previous={previous} />
  </section>;
});

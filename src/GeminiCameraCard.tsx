import { ActionButton } from "./ActionButton";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionProfile } from "./types";

type CameraStatus = { ok: boolean; usbPresent: boolean; rgbReady: boolean; depthReady: boolean; tfReady: boolean; resolution: string; message: string };
const profiles = [
  { action: "start", label: "实时", resolution: "640 × 480" },
  { action: "start_preview", label: "预览", resolution: "848 × 530" },
  { action: "start_full", label: "全幅", resolution: "1280 × 800" },
] as const;
type Startup = typeof profiles[number]["action"];

function measuredProfile(status: CameraStatus) {
  if (!status.rgbReady || !status.resolution) return "待确认";
  const active = profiles.find(item => item.resolution === status.resolution);
  return active ? `${active.label} · ${status.resolution}` : status.resolution;
}

export function GeminiCameraCard({ profile, connected, onReport }: { profile: ConnectionProfile; connected: boolean; onReport?: (message: string, error: boolean) => void }) {
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [startup, setStartup] = useState<Startup>("start");
  const inFlight = useRef(false);
  const generation = useRef(0);
  const identity = JSON.stringify(profile);
  useEffect(() => { generation.current++; inFlight.current = false; setBusy(false); setStatus(null); return () => { generation.current++; }; }, [identity, connected]);
  async function run(action: "check" | typeof startup) {
    if (!connected || inFlight.current) return;
    const current = generation.current;
    inFlight.current = true; setBusy(true);
    try {
      const result = await invoke<CameraStatus>("gemini_camera_action", { profile, action });
      if (current !== generation.current) return;
      setStatus(result);
      onReport?.(`Gemini 305 · ${result.message}。实测档位 ${measuredProfile(result)}，USB ${result.usbPresent ? "正常" : "缺失"}，RGB ${result.rgbReady ? "正常" : "缺失"}，深度 ${result.depthReady ? "正常" : "缺失"}，TF ${result.tfReady ? "正常" : "缺失"}`, !result.ok);
    } catch (error) {
      if (current === generation.current) { setStatus(null); onReport?.(`Gemini 305：${String(error)}`, true); }
    } finally {
      if (current === generation.current) { inFlight.current = false; setBusy(false); }
    }
  }
  return <article className="status-card" aria-label="Gemini 305 相机">
    <header className="status-card-header"><h2>Orbbec Gemini 305</h2></header>
    <p>{status ? (status.ok ? "最近检查正常" : "最近检查未就绪") : "尚未手动检查"}</p>
    <dl className="status-card-rows">{([["USB", status?.usbPresent], ["RGB", status?.rgbReady], ["对齐深度", status?.depthReady], ["base_link → 光学帧", status?.tfReady]] as const).map(([label, ready]) => <div key={label} className="status-card-row"><dt>{label}</dt><dd>{ready === undefined ? "待检查" : ready ? "正常" : "未就绪"}</dd></div>)}</dl>
    {status && <div className="status-card-row"><span>最近实测档位</span><strong>{measuredProfile(status)}</strong></div>}
    <div className="status-card-row"><label htmlFor="gemini-startup">启动分辨率</label>
      <select id="gemini-startup" disabled={busy} value={startup}
        onChange={e => setStartup(e.target.value as typeof startup)}>
        {profiles.map(item => <option key={item.action} value={item.action}>{item.label} · {item.resolution}</option>)}
      </select>
    </div>
    <div className="status-card-actions"><ActionButton className="status-card-action" disabled={!connected || busy} onClick={() => void run("check")}>检查 Gemini 305 状态</ActionButton><ActionButton className="status-card-action" disabled={!connected || busy} onClick={() => void run(startup)}>{busy ? "处理中…" : "启动 Gemini 305 / 补齐 TF"}</ActionButton></div>
    <p className="status-card-note">仅新启动时应用所选档位。再次点击会保留现有相机并补齐缺失的 TF。切换分辨率后请重新采集标定样本。</p>
  </article>;
}

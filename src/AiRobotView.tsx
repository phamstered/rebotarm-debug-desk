import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { ActionButton, ActionIcon } from "./ActionButton";
import { baseDirections, cameraAim, centerAim, sampleWrist, wristDepthImage } from "./aiCameraLogic";
import type { BridgeClient } from "./bridge";
import { D435iPreview, type AuxCameraState } from "./D435iPreview";
import { decodeRosImage } from "./imageTopicLogic";
import { JogPanel } from "./JogPanel";
import { jogFresh } from "./jogLogic";
import { MotionControlPanel, type MotionControlInfo } from "./MotionControlPanel";
import type { ColoredPointCloud, RgbdSessionState } from "./rgbdPointCloudLogic";
import "./aiRobotView.css";

type Props = {
  bridge: BridgeClient;
  auxState: AuxCameraState;
  cloud: ColoredPointCloud | null;
  rgbOnly?: RgbdSessionState["rgbOnly"];
  status?: Pick<RgbdSessionState, "enabled" | "stale" | "fps" | "tfError" | "waitingReason" | "expiresAt"> | null;
  info: MotionControlInfo;
  error: string;
  jog: ComponentProps<typeof JogPanel>;
};

export function AiRobotView({ bridge, auxState, cloud, rgbOnly, status, info, error, jog }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [depth, setDepth] = useState(false);
  const [multiple, setMultiple] = useState(false);
  const [aim, setAim] = useState(centerAim);
  const [decodeError, setDecodeError] = useState("");
  const now = performance.now();
  const fallback = status?.enabled !== false && rgbOnly && now < rgbOnly.expiresAt ? rgbOnly : null;
  const rgb = fallback?.image ?? cloud?.rgbPreview, plane = fallback ? undefined : cloud?.depthPreview;
  const expired = status?.expiresAt !== undefined && now >= status.expiresAt;
  const unavailable = status?.enabled === false ? "未开启 RGBD 预览"
    : fallback ? (depth ? "暂无对齐深度，可切换到 RGB 观察" : "")
    : status?.tfError || (status?.stale || expired ? status?.waitingReason || "腕部相机画面已过期"
      : !rgb ? status?.waitingReason || "等待腕部相机画面" : depth && !plane ? "无对齐深度" : "");

  // Never leave a shared motion acknowledgement behind when changing tabs or sessions.
  const setArmed = jog.motion?.setArmed;
  useEffect(() => () => setArmed?.(false), [setArmed]);
  useEffect(() => { setAim(centerAim); }, [rgb?.width, rgb?.height]);

  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node || !rgb || unavailable) return;
    try {
      const { width, height, rgba } = depth && plane ? wristDepthImage(plane) : decodeRosImage(rgb);
      if (node.width !== width) node.width = width;
      if (node.height !== height) node.height = height;
      const ctx = node.getContext("2d");
      if (!ctx) throw new Error("无法绘制相机画面");
      ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
      setDecodeError("");
    } catch (e) {
      setDecodeError(e instanceof Error ? e.message : "相机帧解码失败");
    }
  }, [rgb, plane, depth, unavailable]);

  const displayIssue = unavailable || decodeError;
  const issue = displayIssue || (fallback ? "仅 RGB，暂停取样与点动" : "");
  const matched = cloud?.targetFrame === jog.model?.rootLink;
  const tcp = matched && jogFresh(jog.jointAt) ? jog.pose?.position : undefined;
  const sample = !issue && plane ? sampleWrist(plane, aim, tcp) : null;
  const directions = !issue && matched && plane ? baseDirections(plane) : null;

  return <div className="ai-robot" role="region" aria-label="AI 操作模式">
    <div className="ai-vision">
      <div className="ai-camera-bar">
        <strong><ActionIcon name="focus" />腕部相机</strong>
        <span>{!displayIssue && status && status.fps > 0 ? status.fps.toFixed(1) : "—"} Hz</span>
        <div role="group" aria-label="腕部相机画面">
          <ActionButton aria-pressed={!depth} onClick={() => setDepth(false)}>RGB</ActionButton>
          <ActionButton aria-pressed={depth} disabled={!plane && !depth} onClick={() => setDepth(true)}>深度</ActionButton>
        </div>
        <ActionButton aria-pressed={multiple} onClick={() => setMultiple(v => !v)}>
          <ActionIcon name="layout" />多画面
        </ActionButton>
      </div>
      <div className={multiple ? "ai-cameras multiple" : "ai-cameras"}>
        <div className="ai-wrist">
          <canvas ref={canvas} hidden={!!displayIssue} aria-label={depth ? "腕部相机对齐深度" : "腕部相机实时 RGB"}
            onClick={e => {
              if (issue) return;
              const node = e.currentTarget;
              const point = cameraAim(node.getBoundingClientRect(), node.width, node.height, e.clientX, e.clientY);
              if (point) setAim(point);
            }} />
          {displayIssue ? <span className="ai-camera-issue" role="status">{displayIssue}</span>
            : fallback ? <span className="ai-color-only" role="status" title={fallback.reason}>仅 RGB · 观察</span> : <>
            {rgb && <div className="ai-image-overlay" style={{ aspectRatio: rgb.width + "/" + rgb.height, width: "min(100%, " + (100 * rgb.width / rgb.height) + "cqh)" }}>
              <span className="ai-crosshair" style={{ left: aim.x * 100 + "%", top: aim.y * 100 + "%" }} />
            </div>}
            {directions && <div className="ai-axes" aria-label="基座轴在腕部画面中的方向">
              基座 {directions.map((d, i) => <b key={i}>{"XYZ"[i]}+ {d}</b>)}
            </div>}
            {depth && <span className="ai-depth-legend">近 <i /> 1.5 m+</span>}
          </>}
        </div>
        {multiple && <div className="ai-reserved" aria-label="其他相机窗口">
          <section aria-label="俯视相机">
            <ActionIcon name="expand" /><b>俯视相机</b><span>未接入</span>
          </section>
          <D435iPreview bridge={bridge} state={auxState} />
        </div>}
      </div>
      <div className="ai-sample">
        <div><strong>取样点相对 TCP</strong><span>基座 · mm</span>
          <ActionButton disabled={!!issue} onClick={() => setAim(centerAim)}>居中</ActionButton>
        </div>
        <div className="ai-offset">
          {["X","Y","Z"].map((name, i) => <span key={name}>{name} <b>{sample?.offset?.[i].toFixed(1) ?? "—"}</b></span>)}
          <span>深度 <b>{sample?.depthMm.toFixed(1) ?? "—"}</b></span>
        </div>
        <small title={fallback?.reason}>{issue ? "等待完整 RGBD 与坐标变换，暂停取样与点动" : !matched ? "相机与机械臂基座坐标系不一致" :
          !sample ? "该像素无有效深度" : !tcp ? "等待新鲜 TCP 实测位姿" :
          "点击画面取样 · 固定像素，不跟踪物体"}</small>
      </div>
      <MotionControlPanel info={info} />
    </div>
    <JogPanel {...jog} aiCameraIssue={issue || error} aiCameraExpiresAt={status?.expiresAt} />
  </div>;
}

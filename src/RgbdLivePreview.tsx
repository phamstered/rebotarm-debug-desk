import { memo, useLayoutEffect, useRef, useState } from "react";
import { decodeRosImage, type RosImageMessage } from "./imageTopicLogic";

export const RgbdLivePreview = memo(function RgbdLivePreview({ frame }: { frame?: RosImageMessage }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState("");

  // useRgbdStream already coalesces the pair on RAF. Draw before paint so
  // the RGB view and cloud change together, including after expiry.
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element || !frame) return;
    try {
      const { width, height, rgba } = decodeRosImage(frame);
      if (element.width !== width) element.width = width;
      if (element.height !== height) element.height = height;
      const context = element.getContext("2d");
      if (!context) throw new Error("无法创建 RGB 画布");
      context.putImageData(new ImageData(rgba, width, height), 0, 0);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "RGB 解码失败");
    }
  }, [frame]);

  return (
    <div className="viewer-rgbd-live">
      {frame && <canvas ref={canvas} aria-label="腕部相机实时 RGB" hidden={Boolean(error)} />}
      {!frame ? <span>等待实时 RGB</span> : error
        ? <span title={error}>RGB 图像不可用</span>
        : <span className="viewer-rgbd-live-label">实时 RGB</span>}
    </div>
  );
});

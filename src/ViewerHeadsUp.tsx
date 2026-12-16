import type { ReactNode } from "react";
import { useMotionLayout } from "./MotionLayout";
import { ViewerFloatingPanels } from "./ViewerFloatingPanels";

export function ViewerHeadsUp({ error, leading, children, rgbd, rgbPreview, jogCommand, revealControls = 0 }: { jogCommand?: string; revealControls?: number; error: string; leading?: ReactNode; children: ReactNode; rgbd?: ReactNode; rgbPreview?: ReactNode }) {
  const layout = useMotionLayout();
  if (layout) return <ViewerFloatingPanels jogCommand={jogCommand} revealControls={revealControls} error={error} leading={leading} rgbd={rgbd} rgbPreview={rgbPreview}>{children}</ViewerFloatingPanels>;
  return <div className="viewer-heads-up">
    {leading}
    {error && <div className="viewer-error" role="alert">{error}</div>}
    <div className="viewer-overlay" aria-live="polite">{children}{rgbPreview}{rgbd}</div>
  </div>;
}

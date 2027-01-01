import { useId, useState, type ReactNode } from "react";
import { ActionButton, ActionIcon } from "./ActionButton";

const views = [
  { id: "control", label: "关节控制", icon: "settings" },
  { id: "parameters", label: "电机参数", icon: "layout" },
] as const;
type View = typeof views[number]["id"];

// The stream and command drafts are owned by MotorControl, above this view.
// Keep the read session mounted after its first visit, including while hidden.
export function MotorWorkspace({ status, alerts, parameters, children, onInspect, onStop }: {
  status: ReactNode;
  alerts: ReactNode;
  parameters: ReactNode;
  children: ReactNode;
  onInspect(): void;
  onStop(): void;
}) {
  const id = useId();
  const [view, setView] = useState<View>("control");
  const [visitedParameters, setVisitedParameters] = useState(false);
  function select(next: View) {
    if (next === view) return;
    if (next === "parameters") {
      setVisitedParameters(true);
      onInspect();
    }
    setView(next);
  }

  return <div className="motor-control motor-unified">
    <div className="motor-workspace-bar">
      <div role="tablist" aria-label="Motor 工作区" className="motor-view-tabs">
        {views.map(({ id: tab, label, icon }, index) => (
          <button key={tab} type="button" role="tab" id={id + tab} aria-controls={id + tab + "-panel"}
            aria-selected={view === tab} tabIndex={tab === view ? 0 : -1}
            onClick={() => select(tab)}
            onKeyDown={event => {
              const next = event.key === "Home" ? 0 : event.key === "End" ? views.length - 1
                : event.key === "ArrowRight" ? (index + 1) % views.length
                : event.key === "ArrowLeft" ? (index + views.length - 1) % views.length : -1;
              if (next < 0) return;
              event.preventDefault();
              select(views[next].id);
              document.getElementById(id + views[next].id)?.focus();
            }}>
            <ActionIcon name={icon} />{label}
          </button>
        ))}
      </div>
      <div className="motor-workspace-state">{status}</div>
      <ActionButton className="stop-command" onClick={onStop}>停止并 DISABLE</ActionButton>
    </div>
    <div className="motor-live-alerts">{alerts}</div>
    <div role="tabpanel" id={id + "control-panel"} aria-labelledby={id + "control"}
      className="motor-control-view" hidden={view !== "control"}>
      {view === "control" && children}
    </div>
    <div role="tabpanel" id={id + "parameters-panel"} aria-labelledby={id + "parameters"}
      className="motor-parameter-view" hidden={view !== "parameters"}>
      {visitedParameters && parameters}
    </div>
  </div>;
}

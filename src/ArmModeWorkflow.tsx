import { useTerminalMessage } from "./terminalLogLogic";
import { isIdentification, identificationNames } from "./identificationModeLogic";
import { workflowSteps, type ArmWorkflow } from "./armModeWorkflowLogic";

export function ArmModeWorkflow({ workflow, logOnly = false }: { workflow: ArmWorkflow | null; logOnly?:boolean }) {
  useTerminalMessage("Controller",workflow?.message,workflow?.failed?"error":"info");
  if (logOnly || !workflow) return null;
  const steps = workflowSteps(workflow.mode);
  const index = steps.findIndex((step) => step.id === workflow.stage);
  const complete = workflow.stage === "ready" && !workflow.failed && !workflow.running;
  const completed = complete ? steps.length : Math.max(0, index);
  const label = complete ? "完成" : `${workflow.failed ? "失败于" : "正在执行"}：${steps[index]?.label ?? "等待阶段反馈"}`;
  return <section className="arm-workflow" aria-label="控制器启动流程" aria-live="polite">
    <header className="arm-workflow-heading"><strong>{isIdentification(workflow.mode) ? identificationNames[workflow.mode] : workflow.mode === "trajectory" ? `Trajectory${workflow.profile ? ` · ${workflow.profile}` : ""}` : "控制流程"}</strong><span>{label} · {completed}/{steps.length}</span></header>
    <progress aria-label="控制流程阶段进度" max={steps.length} value={completed} aria-valuetext={label} />
    <ol>{steps.map((step, i) => {
      const state = i < index || (workflow.stage === "ready" && !workflow.failed) ? "done" : i === index ? workflow.failed ? "failed" : "current" : "waiting";
      return <li key={step.id} data-state={state} aria-current={state === "current" || state === "failed" ? "step" : undefined}>
        <span>{state === "done" ? "✓" : state === "failed" ? "!" : i + 1}</span>{step.label}
      </li>;
    })}</ol>
    {workflow.failed && <p className="arm-workflow-failure" role="alert">控制操作失败，详细原因见底部 Terminal</p>}
  </section>;
}

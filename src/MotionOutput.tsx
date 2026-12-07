import { TerminalLink } from "./TerminalLink";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { MotionGroupResult } from "./MotionGroupResult";
import type { MotionGroup } from "./motionGroupsLogic";
import type { PositionMotionState } from "./positionMotionLogic";

type Report = { state: PositionMotionState; snapshot: MotionGroup | null };
const Context = createContext<{
  report: Report | null;
  publish(owner: symbol, report: Report | null): void;
  release(owner: symbol): void;
  openReport(): void;
} | null>(null);
export function MotionOutputProvider({ children, onOpenReport }: { children: ReactNode; onOpenReport(): void }) {
  const [current, setCurrent] = useState<{ owner: symbol; report: Report | null } | null>(null);
  const publish = useCallback((owner: symbol, report: Report | null) => setCurrent({ owner, report }), []);
  const release = useCallback((owner: symbol) => setCurrent(previous => previous?.owner === owner ? null : previous), []);
  return <Context.Provider value={{ report: current?.report ?? null, publish, release, openReport: onOpenReport }}>{children}</Context.Provider>;
}

/** Publish the immutable execution result without coupling the editor to output layout. */
export function useMotionReport(state: PositionMotionState | undefined, snapshot: MotionGroup | null | undefined) {
  const context = useContext(Context);
  const publish = context?.publish, release = context?.release;
  const owner = useRef(Symbol("motion-report"));
  useEffect(() => { publish?.(owner.current, state ? { state, snapshot: snapshot ?? null } : null); }, [publish, state, snapshot]);
  useEffect(() => { const id = owner.current; return () => release?.(id); }, [release]);
  return context?.openReport;
}

export function MotionOutputPanel() {
  const context = useContext(Context);
  if (!context) return null;
  const { report } = context;
  return <section className="motion-output-panel" aria-label="Motion 执行报告">
    <header className="motion-output-header"><h2>执行报告</h2><TerminalLink source="Motion">查看 Motion 日志</TerminalLink></header>
    <div className="motion-output-report" tabIndex={0}>{report ? <MotionGroupResult state={report.state} snapshot={report.snapshot}/> : <p className="muted">暂无动作组执行报告。执行后可在此查看结果与诊断。</p>}</div>
  </section>;
}

import { ActionButton, IconButton } from "./ActionButton";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useWorkspacePreference } from "./workspacePreferences";
import { useMotionLayout } from "./MotionLayout";
import { boundViewerPanel, defaultViewerPanel, FLOATING_HEADER_HEIGHT, loadViewerFloating, panelIds, VIEWER_FLOATING_KEY,
  type FloatingPanelState, type ViewerBounds, type ViewerPanelId } from "./viewerFloatingLogic";

const titles = { status: "运动控制", rgbd: "时钟同步 / RGBD", controls: "TCP / 关节操作" };
const labels = { status: "运动状态面板", rgbd: "RGBD 面板", controls: "Robot View 操作面板" };

export function ViewerFloatingPanels({ error, leading, children, rgbd, rgbPreview, jogCommand, revealControls = 0 }: {
  jogCommand?: string;
  revealControls?: number;
  error: string; leading?: ReactNode; children: ReactNode; rgbd?: ReactNode; rgbPreview?: ReactNode;
}) {
  const layout = useMotionLayout();
  const [docked,setDocked]=useWorkspacePreference<boolean>("viewer-docked",layout?.compact??false);
  const previousReveal=useRef(revealControls);
  useEffect(()=>{if(previousReveal.current!==revealControls){previousReveal.current=revealControls;setSaved(old=>({...old,controls:{...boundViewerPanel(old.controls??defaultViewerPanel('controls',bounds),bounds),collapsed:false}}));}},[revealControls]);
  const [saved, setSaved] = useState(loadViewerFloating);
  const [bounds, setBounds] = useState<ViewerBounds>({ width: 1000, height: 600 });
  const [order, setOrder] = useState<ViewerPanelId[]>([...panelIds]);
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Only a new command while the floating panels are visible may change their layout.
    if (!jogCommand || layout?.focusMode) return;
    setSaved(old => ({ ...old, status: { ...boundViewerPanel(old.status ?? defaultViewerPanel("status",bounds),bounds), collapsed:false } }));
    host.current?.querySelector(".viewer-floating-status .viewer-floating-body")?.scrollTo?.(0,0);
  }, [jogCommand]);
  const cleanup = useRef<(() => void) | null>(null);
  const previousReset = useRef(layout?.resetVersion);
  const active = layout?.active ?? true;
  const visibleIds = panelIds.filter(id => id !== "rgbd" || Boolean(rgbd));
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setBounds({ width, height });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element); window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);
  useEffect(() => {
    if (previousReset.current !== layout?.resetVersion) {
      previousReset.current = layout?.resetVersion; setSaved({}); setDocked(layout?.compact??false); cleanup.current?.();
    }
  }, [layout?.resetVersion]);
  useEffect(() => { try { localStorage.setItem(VIEWER_FLOATING_KEY, JSON.stringify(saved)); } catch { /* Use in-memory layout. */ } }, [saved]);
  useEffect(() => { if (!active) cleanup.current?.(); return () => cleanup.current?.(); }, [active, bounds.width, bounds.height]);
  const panel = (id: ViewerPanelId) => {
    const folded = !!layout?.compact && (id === "status" || (id === "rgbd" && !rgbPreview));
    const value = boundViewerPanel(saved[id] ?? { ...defaultViewerPanel(id, bounds), collapsed: folded }, bounds);
    return docked && id==='controls' ? {...value,x:Math.max(0,bounds.width-value.width),y:0,height:bounds.height} : value;
  };
  useEffect(()=>{
    const viewer=host.current?.closest<HTMLElement>('.viewer-layout');
    const state=panel('controls');
    viewer?.style.setProperty('--viewer-controls-width',`${docked&&!state.collapsed&&!layout?.focusMode?state.width:0}px`);
    return ()=>{viewer?.style.removeProperty('--viewer-controls-width');};
  },[docked,saved.controls?.collapsed,saved.controls?.width,bounds.width,layout?.focusMode]);
  const raise = (id: ViewerPanelId) => setOrder(old => [...old.filter(item => item !== id), id]);
  function change(id: ViewerPanelId, patch: Partial<FloatingPanelState>) {
    setSaved(old => ({ ...old, [id]: boundViewerPanel({ ...boundViewerPanel(old[id] ?? defaultViewerPanel(id, bounds), bounds), ...patch }, bounds) }));
  }
  function start(event: ReactPointerEvent<HTMLButtonElement>, id: ViewerPanelId, resize: boolean) {
    if (!active || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.focus(); cleanup.current?.(); raise(id);
    const initial = panel(id), x = event.clientX, y = event.clientY, pointerId = event.pointerId;
    if (docked && id === "controls" && !resize) {
      initial.height = boundViewerPanel(saved.controls ?? defaultViewerPanel(id, bounds), bounds).height;
    }
    let detach = docked && id === "controls" && !resize;
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      const dx = pointer.clientX - x, dy = pointer.clientY - y;
      if (detach) {
        if (Math.hypot(dx, dy) < 3) return;
        detach = false;
        setDocked(false);
      }
      change(id, resize ? { width: initial.width + dx, height: initial.height + dy } : { ...initial, x: initial.x + dx, y: initial.y + dy });
    };
    const stop = (pointer?: PointerEvent | Event) => {
      if (pointer && "pointerId" in pointer && pointer.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop); window.removeEventListener("blur", stop);
      cleanup.current = null;
    };
    cleanup.current = stop;
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop); window.addEventListener("blur", stop);
  }
  return <div className={`viewer-heads-up viewer-floating-layer${layout?.focusMode ? " viewer-focus" : ""}`}>
    <div className="viewer-floating-toolbar" role="toolbar" aria-label="Robot View 浮窗">
      {visibleIds.map(id => <ActionButton key={id} type="button" aria-pressed={!panel(id).collapsed} onClick={() => {
        cleanup.current?.(); change(id, { collapsed: !panel(id).collapsed }); raise(id);
      }}>{titles[id]}</ActionButton>)}
      <IconButton icon="layout" label="重置浮窗" type="button" onClick={() => { cleanup.current?.(); setSaved({}); }} />
      <ActionButton type="button" aria-pressed={docked} onClick={()=>setDocked(v=>!v)}>{docked ? "切换为浮窗" : "固定到右侧"}</ActionButton>
    </div>
    <div ref={host} className="viewer-floating-area">
      {visibleIds.map(id => {
        const state = panel(id);
        return <section key={id} className={`viewer-floating-window viewer-floating-${id}${docked && id==='controls' ? " viewer-controls-docked" : ""}${state.collapsed ? " collapsed" : ""}`}
          aria-label={labels[id]} style={{ left: state.x, top: state.y, width: state.width,
            height: state.collapsed ? Math.min(FLOATING_HEADER_HEIGHT, bounds.height) : state.height, zIndex: order.indexOf(id) + 1 }}
          onPointerDown={event => { event.stopPropagation(); raise(id); }} onFocusCapture={() => raise(id)}
          onWheel={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
          <header className="viewer-floating-header">
            <button type="button" className="viewer-floating-drag" aria-label={`移动${titles[id]}浮窗`}
              title={docked && id === "controls" ? "拖动标题脱离停靠；方向键移动，Shift 加速" : "拖动标题移动；方向键微调，Shift 加速"} onPointerDown={event => start(event, id, false)}
              onKeyDown={event => {
                if (!active || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault(); cleanup.current?.();
                if (docked && id === "controls") setDocked(false);
                const step = event.shiftKey ? 40 : 10;
                change(id, { x: state.x + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0),
                  y: state.y + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0) });
              }}>{titles[id]}{id === "status" && error ? " · 异常" : ""}</button>
            <button type="button" aria-label={`${state.collapsed ? "展开" : "折叠"}${titles[id]}浮窗`} aria-expanded={!state.collapsed}
              onClick={() => { cleanup.current?.(); change(id, { collapsed: !state.collapsed }); }}>{state.collapsed ? "＋" : "−"}</button>
          </header>
          <div className="viewer-floating-body" hidden={state.collapsed}>
            {id === "status" ? <>{leading}{error && <div className="viewer-error" role="alert">{error}</div>}</>
              : id === "rgbd" ? <div className="viewer-rgbd-panel">{rgbPreview}{rgbd}</div>
              : <div className="viewer-overlay" aria-live="polite">{children}</div>}
          </div>
          {!state.collapsed && <button type="button" className="viewer-floating-resize" aria-label={`调整${titles[id]}浮窗大小`}
            title="拖动调整大小；方向键微调" onPointerDown={event => start(event, id, true)}
            onKeyDown={event => {
              if (!active || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
              event.preventDefault(); const step = event.shiftKey ? 40 : 10;
              change(id, { width: state.width + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0),
                height: state.height + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0) });
            }}>◢</button>}
        </section>;
      })}
    </div>
  </div>;
}

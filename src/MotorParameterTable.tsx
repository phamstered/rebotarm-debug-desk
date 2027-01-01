import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionButton, ActionIcon, IconButton } from "./ActionButton";
import {
  matchesParameter, parameterGroups, parameterJoints, parameterRows, parameterText,
  type MotorParameterSnapshot, type ParameterCategory, type ParameterFilter,
} from "./motorParameterLogic";

const filters = [
  { key: "different", label: "轴间差异", hint: "同一参数在至少两个轴上的有效原始值不同" },
  { key: "changed", label: "较上次变化", hint: "同一轴两次读取均成功，且原始值发生变化" },
  { key: "failed", label: "读取异常", hint: "超时、发送失败或非有限值" },
] as const;

type Row = ReturnType<typeof parameterRows>["rows"][number];

function ParameterCell({ value, single }: { value: Row["cells"][number]; single: boolean }) {
  const { cell, last, axis, changed } = value;
  if (!cell) return <td className="parameter-unread" aria-label={"J" + axis + " 未读取"}>—</td>;
  const detail = ["J" + axis, cell.name, cell.type, cell.value ?? cell.result, cell.raw].filter(x => x != null).join(" · ");
  return <td title={detail} className={cell.result !== "OK" ? "parameter-warning" : changed ? "parameter-changed" : ""}>
    <div className="parameter-values">
      <span>{parameterText(cell)}</span>
      {single && <code>{cell.raw ?? "—"}</code>}
      {single && <small>{cell.type}</small>}
      {last && (changed || single) && <small title={last.raw ?? last.result}>上次 {parameterText(last)}</small>}
    </div>
  </td>;
}

export const MotorParameterTable = memo(function MotorParameterTable({ snapshot, previous }: {
  snapshot?: MotorParameterSnapshot; previous?: MotorParameterSnapshot;
}) {
  const [group, setGroup] = useState<ParameterCategory>("全部");
  const [joint, setJoint] = useState(0);
  const [query, setQuery] = useState("");
  const [compact, setCompact] = useState(true);
  const [filter, setFilter] = useState<ParameterFilter | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const { columns, rows } = useMemo(() => parameterRows(snapshot, previous, joint), [snapshot, previous, joint]);
  const inGroup = rows.filter(({ field }) => (group === "全部" || field.group === group) && matchesParameter(field, query));
  const visible = inGroup.filter(row => !filter || row[filter]);
  const filtered = !!query || group !== "全部" || !!filter;

  // Keep the scroll position on refresh, but show the first match on navigation.
  useLayoutEffect(() => {
    if (scroll.current) {
      scroll.current.scrollTop = 0;
      scroll.current.scrollLeft = 0;
    }
  }, [group, joint, filter, query]);

  function showAxis(axis: number) {
    if (axis && filter === "different") setFilter(null);
    setJoint(axis);
  }

  function resetFilters() {
    setQuery("");
    setFilter(null);
    setGroup("全部");
  }

  return <div className="parameter-explorer">
    <aside className="parameter-sidebar" aria-label="参数筛选">
      <div role="group" aria-label="参数分组">
        <h3>参数分组</h3>
        {(["全部", ...parameterGroups] as const).map(item =>
          <button type="button" key={item} aria-pressed={group === item} onClick={() => setGroup(item)}>
            {item}<span aria-hidden="true">{item === "全部" ? rows.length : rows.filter(row => row.field.group === item).length}</span>
          </button>)}
      </div>
      <div role="group" aria-label="快速筛选">
        <h3>快速筛选</h3>
        {filters.map(({ key, label, hint }) => {
          const reason = !snapshot ? "请先读取七轴参数" : key === "different" && joint ? "请切回七轴对比"
            : key === "changed" && !previous ? "需要两次读取结果" : "";
          const count = inGroup.filter(row => row[key]).length;
          return <button type="button" key={key} disabled={!!reason} title={reason || hint} className={count ? "filter-" + key : undefined}
            aria-pressed={filter === key} onClick={() => setFilter(filter === key ? null : key)}>
            {label}<span aria-hidden="true">{reason ? "—" : count}</span>
          </button>;
        })}
      </div>
    </aside>
    <div className={compact ? "parameter-data compact" : "parameter-data"}>
      <div className="parameter-tools">
        <div role="group" className="parameter-axes" aria-label="查看范围">
          <button type="button" aria-pressed={!joint} onClick={() => showAxis(0)}>七轴对比</button>
          {parameterJoints.map(axis => <button type="button" key={axis} aria-pressed={joint === axis}
            onClick={() => showAxis(axis)}>J{axis}</button>)}
        </div>
        <div className="parameter-step">
          <button type="button" disabled={!joint} aria-label="上一视图" onClick={() => showAxis(joint - 1)}>‹</button>
          <select aria-label="查看关节" value={joint} onChange={event => showAxis(Number(event.target.value))}>
            <option value={0}>七轴对比</option>
            {parameterJoints.map(axis => <option key={axis} value={axis}>J{axis} 单轴</option>)}
          </select>
          <button type="button" disabled={joint === parameterJoints.length} aria-label="下一视图" onClick={() => showAxis(joint + 1)}>›</button>
        </div>
        <button type="button" className="parameter-density" aria-label="紧凑行高" aria-pressed={compact}
          title="切换紧凑行高" onClick={() => setCompact(!compact)}>紧凑</button>
        <div className="parameter-search">
          <input type="search" aria-label="搜索参数" placeholder="名称、缩写或 RID" value={query}
            onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setQuery(""); }} />
          {query && <IconButton label="清空搜索" icon="close" size="compact" onClick={() => setQuery("")} />}
        </div>
      </div>
      <div ref={scroll} className="parameter-scroll" role="region" aria-label="参数表滚动区" tabIndex={0}>
        <table className={joint ? "single-axis" : ""} aria-label={snapshot ? "电机寄存器快照" : "电机参数目录"}>
          <thead><tr><th scope="col"><div className="parameter-name"><span>参数名称</span><small>寄存器</small><small>RID</small></div></th>
            {columns.map(({ axis, failed }) => (
              <th scope="col" key={axis}>
                <button type="button" onClick={() => showAxis(joint ? 0 : axis)}
                  title={joint ? "返回七轴对比" : "查看 J" + axis + " 原始字"} aria-label={joint ? "返回七轴对比" : "查看 J" + axis + " 详情"}>
                  <strong>J{axis}</strong>
                  <small className={failed ? "parameter-warning" : ""}>
                    {failed === undefined ? "未读取" : failed ? failed + " 项异常" : "24 / 24"}
                  </small>
                </button>
                {!!joint && <div className="parameter-column-labels"><span>当前值</span><span>原始字</span><span>类型</span>{previous && <span>上次读数</span>}</div>}
              </th>
            ))}
          </tr></thead>
          {parameterGroups.map(item => {
            const fields = visible.filter(row => row.field.group === item);
            return fields.length ? <tbody key={item} aria-label={item}>
              {group === "全部" && <tr className="parameter-section"><td colSpan={columns.length + 1}><span>{item}</span></td></tr>}
              {fields.map(({ field, cells, different }) => <tr key={field.rid}>
                <th scope="row">
                  <div className="parameter-name">
                    <span>{field.label}{different && <i aria-label="轴间差异" title="各轴有效原始值存在差异">≠</i>}</span>
                    <small>{field.name}</small><small>{field.rid}</small>
                  </div>
                </th>
                {cells.map(cell => <ParameterCell key={cell.axis} value={cell} single={!!joint} />)}
              </tr>)}
            </tbody> : null;
          })}
        </table>
        {!visible.length && <div className="parameter-empty">
          <strong>没有匹配的参数</strong>
          <ActionButton onClick={resetFilters}>清除筛选</ActionButton>
        </div>}
      </div>
      <div className="parameter-foot">
        <span aria-live="polite">{visible.length} / {rows.length} 行</span>
        {filtered && <button type="button" onClick={resetFilters}><ActionIcon name="reset" />重置筛选</button>}
        <span>{!snapshot ? "未读取时以 — 占位" : joint ? "点击轴号返回七轴对比" : "≠ 轴间差异 · 点击轴号查看原始字"}</span>
        <span>ACC、DEC 的单位和 Deta 是否生效取决于驱动器版本。</span>
      </div>
    </div>
  </div>;
});

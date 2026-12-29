import { gravityTableBodies } from "./gravityTableModel";

// Mirrors microros_stm32h723_bridge/gravity_table.hpp. A 5 mrad grid bounds
// between-node vertical travel by 6 × 1200 × 0.005 / 2 = 18 mm.
export const TABLE_PLAN_MM = 80;
export const TABLE_LIVE_MM = 60;
const GRID_RAD = .005;
type Height = { link: string; mm: number; gripperMm: number };
export type TablePreview = { issue: string; segments: Height[] };

const valid = (q?: readonly number[]): q is readonly number[] =>
  q?.length === 6 && Array.from(q).every(Number.isFinite);

// Compose only the base-frame z row. Matrix columns are in the generated
// model, with finger travel included in the outward-rounded local bounds.
export function gravityTableHeight(q: readonly number[], rows = new Float64Array((gravityTableBodies.length + 1) * 4)): Height {
  if (!valid(q)) throw new Error("桌面净空检查需要六轴有限角度");
  rows[2] = 1;
  let mm = Infinity, gripperMm = Infinity, link = "";
  for (const [i, body] of gravityTableBodies.entries()) {
    const p = body.parent * 4, j = (i + 1) * 4;
    const dot = (v: readonly number[]) => rows[p] * v[0] + rows[p + 1] * v[1] + rows[p + 2] * v[2];
    const x = dot(body.rotation[0]), y = dot(body.rotation[1]);
    const angle = body.spin ? q[i] * body.spin : 0;
    const c = Math.cos(angle), s = Math.sin(angle);
    rows[j] = x * c + y * s;
    rows[j + 1] = y * c - x * s;
    rows[j + 2] = dot(body.rotation[2]);
    rows[j + 3] = rows[p + 3] + dot(body.xyz);
    let z = rows[j + 3] - body.radius;
    for (let k = 0; k < 3; k++) z += Math.min(rows[j + k] * body.low[k], rows[j + k] * body.high[k]);
    if (!Number.isFinite(z)) throw new Error("桌面净空计算失败");
    if (body.link.startsWith("gripper_")) gripperMm = Math.min(gripperMm, z);
    if (z < mm) { mm = z; link = body.link; }
  }
  return { mm, gripperMm, link };
}

function segment(from: readonly number[], to: readonly number[]) {
  const delta = to.map((x, j) => x - from[j]);
  const steps = Math.max(1, Math.ceil(Math.max(...delta.map(Math.abs)) / GRID_RAD));
  if (!(steps <= 2000)) throw new Error("桌面净空检查的关节行程无效");
  const q = Array<number>(6), rows = new Float64Array((gravityTableBodies.length + 1) * 4);
  let mm = Infinity, gripperMm = Infinity, link = "";
  for (let i = 0; i <= steps; i++) {
    for (let j = 0; j < 6; j++) q[j] = i === steps ? to[j] : from[j] + delta[j] * i / steps;
    const h = gravityTableHeight(q, rows);
    gripperMm = Math.min(gripperMm, h.gripperMm);
    if (h.mm < mm) { mm = h.mm; link = h.link; }
  }
  return { mm, link, gripperMm };
}

// Cache the fixed 11 transitions. Each new feedback snapshot and both user
// confirmations recompute the entire first segment from the measured start.
export function gravityTablePlan(poses: readonly number[][]) {
  const invalid = (issue: string): TablePreview => ({ issue, segments: [] });
  if (poses.length !== 12 || !Array.from(poses).every(valid)) return () => invalid("缺少完整的 12 姿路径");
  let fixed: Height[];
  try { fixed = poses.slice(1).map((q, i) => segment(poses[i], q)); }
  catch (error) { return () => invalid(String(error)); }
  return (start?: readonly number[]): TablePreview => {
    if (!valid(start)) return invalid("等待新鲜的六轴实测起点");
    try {
      const segments = [segment(start, poses[0]), ...fixed];
      const i = segments.findIndex(h => !(h.mm >= TABLE_PLAN_MM));
      if (i < 0) return { issue: "", segments };
      const h = segments[i];
      return { segments, issue: "前往第 " + (i + 1) + " 姿时桌面净空不足，" + h.link +
        " 包络最低 " + (Math.floor(h.mm * 10) / 10).toFixed(1) + " mm，要求至少 " + TABLE_PLAN_MM + " mm" };
    } catch (error) { return invalid(String(error)); }
  };
}

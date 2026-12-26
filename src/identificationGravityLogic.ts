import {
  applyPoint, applyVector, identity4, mul4, normalizeAxis, rotationFromAxisAngle,
  rotationFromRpy, translation4, type Mat4, type Vec3,
} from "./kinematicsLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";

type Link = { mass: number; center: Vec3; children: Joint[] };
type Joint = { child: Link; origin: Mat4; index: number; axis: Vec3 };

function child(element: Element, tag: string): Element | undefined {
  const matches = Array.from(element.children).filter(node => node.tagName === tag);
  if (matches.length > 1) throw new Error(`URDF 中 ${element.getAttribute("name") || element.tagName} 重复声明 ${tag}`);
  return matches[0];
}

function vector(raw: string | null | undefined, label: string): Vec3 {
  if (raw == null) return [0, 0, 0];
  const values = raw.trim().split(/\s+/).map(Number);
  if (values.length !== 3 || !values.every(Number.isFinite)) {
    throw new Error(`URDF 中 ${label} 应为三个有限数值`);
  }
  return [values[0], values[1], values[2]];
}

// The viewer can fall back to a default axis or pose. A bad coordinate in a
// torque model would silently change the fit, so validate it before compiling.
function parseTree(xml: string) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const robot = doc.documentElement;
  if (doc.querySelector("parsererror") || robot.tagName !== "robot") throw new Error("URDF XML 解析失败，请提供完整的 robot 模型");
  const links = new Map<string, Link>();
  for (const node of Array.from(robot.children).filter(el => el.tagName === "link")) {
    const name = node.getAttribute("name")?.trim();
    if (!name || links.has(name)) throw new Error("URDF 连杆名称缺失或重复");
    const inertia = child(node, "inertial");
    const rawMass = inertia && child(inertia, "mass")?.getAttribute("value")?.trim();
    const mass = !inertia ? 0 : rawMass ? Number(rawMass) : NaN;
    if (!Number.isFinite(mass) || mass < 0) throw new Error(`URDF 中 ${name} 的质量缺失或无效`);
    const center = vector(inertia && child(inertia, "origin")?.getAttribute("xyz"), `${name} 质心`);
    links.set(name, { mass, center, children: [] });
  }

  const names = new Set<string>();
  const attached = new Set<Link>();
  for (const node of Array.from(robot.children).filter(el => el.tagName === "joint")) {
    const name = node.getAttribute("name")?.trim();
    if (!name || names.has(name)) throw new Error("URDF 关节名称缺失或重复");
    names.add(name);
    const parent = links.get(child(node, "parent")?.getAttribute("link") ?? "");
    const target = links.get(child(node, "child")?.getAttribute("link") ?? "");
    if (!parent || !target || attached.has(target)) throw new Error(`URDF 中 ${name} 的父子连杆缺失或重复连接`);
    attached.add(target);

    const index = ARM_JOINT_NAMES.findIndex(joint => joint === name);
    const type = node.getAttribute("type") ?? "";
    if (index >= 0 && (!["revolute", "continuous"].includes(type) || child(node, "mimic"))) {
      throw new Error(`URDF 中 ${name} 必须为独立旋转关节`);
    }
    if (!["revolute", "continuous", "prismatic", "fixed", "floating", "planar"].includes(type)) {
      throw new Error(`URDF 中 ${name} 的关节类型无效`);
    }
    const origin = child(node, "origin");
    const xyz = vector(origin?.getAttribute("xyz"), `${name} xyz`);
    const rpy = vector(origin?.getAttribute("rpy"), `${name} rpy`);
    const axisNode = child(node, "axis");
    const axis: Vec3 = axisNode ? vector(axisNode.getAttribute("xyz"), `${name} 旋转轴`) : [1, 0, 0];
    const length = Math.hypot(...axis);
    if (index >= 0 && (!Number.isFinite(length) || length < 1e-9)) throw new Error(`URDF 中 ${name} 的旋转轴无效`);
    parent.children.push({
      index, child: target, axis: normalizeAxis(axis),
      origin: mul4(translation4(xyz), rotationFromRpy(rpy)),
    });
  }
  for (const name of ARM_JOINT_NAMES) {
    if (!names.has(name)) throw new Error(`URDF 缺少关节 ${name}`);
  }
  const roots = [...links.values()].filter(link => !attached.has(link));
  if (roots.length !== 1) throw new Error("URDF 需要一棵无环的连杆树");
  return { root: roots[0], count: links.size };
}

/** Joint1..6 in radians → actuator torques in N·m, with all other joints neutral. */
export function buildGravityModel(xml: string): (position: readonly number[]) => number[] {
  const { root, count } = parseTree(xml);
  // Compile a parent-first traversal once, including fixed tools and gripper links.
  const steps: (Joint & { parent: number; ancestors: number[] })[] = [];
  for (let parent = 0; parent <= steps.length; parent++) {
    const previous = steps[parent - 1];
    const ancestors = previous?.ancestors ?? [];
    for (const joint of (previous?.child ?? root).children) {
      steps.push({ ...joint, parent, ancestors: joint.index < 0 ? ancestors : [...ancestors, joint.index] });
    }
  }
  if (steps.length + 1 !== count) throw new Error("URDF 存在未连接的关节环");
  if (!steps.some(step => step.ancestors.length && step.child.mass > 0)) {
    throw new Error("URDF 缺少机械臂的惯性质量数据");
  }

  return position => {
    if (position.length !== ARM_JOINT_NAMES.length || !ARM_JOINT_NAMES.every((_, i) => Number.isFinite(position[i]))) {
      throw new Error("重力模型需要 joint1 至 joint6 的六个有限位置值（rad）");
    }
    const torques = ARM_JOINT_NAMES.map(() => 0);
    const frames = [identity4()];
    const axes: Vec3[] = [];
    const pivots: Vec3[] = [];
    for (const step of steps) {
      const { index, axis, child: link } = step;
      let frame = mul4(frames[step.parent], step.origin);
      if (index >= 0) {
        pivots[index] = applyPoint(frame, [0, 0, 0]);
        axes[index] = applyVector(frame, axis);
        frame = mul4(frame, rotationFromAxisAngle(axis, position[index]));
      }
      frames.push(frame);
      if (link.mass === 0) continue;
      const [x, y] = applyPoint(frame, link.center);
      // d(m g z)/dq = m g (axis × (center − pivot))_z in the Z-up URDF frame.
      for (const j of step.ancestors) {
        const [ax, ay] = axes[j];
        const [px, py] = pivots[j];
        torques[j] += 9.81 * link.mass * (ax * (y - py) - ay * (x - px));
      }
    }
    if (!torques.every(Number.isFinite)) throw new Error("重力力矩计算溢出，请核对 URDF 参数");
    return torques;
  };
}

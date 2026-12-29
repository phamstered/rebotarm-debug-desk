import { gravityTableBodies } from "./gravityTableModel";
import { basis, type GravitySolution } from "./identificationActionLogic";
import type { IdentificationSample } from "./identificationFitLogic";

const columns = 10;
const zero = (n: number) => Array<number>(n).fill(0);
const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);

// The same B601 vertical height derivatives used by gravity_regressor.cpp.
// These coefficients are base parameters, not independent link masses.
export function gravityRows(q: readonly number[]) {
  if (q.length !== 6 || !Array.from(q).every(Number.isFinite)) throw new Error("无效的关节角度");
  const rows = Array.from({ length: 6 }, () => zero(columns));
  const gradients: number[][] = [];
  let z = [0, 0, 1];
  for (let j = 0; j < 6; j++) {
    const { rotation, spin } = gravityTableBodies[j];
    const c = Math.cos(spin * q[j]),
      s = Math.sin(spin * q[j]);
    const rotate = (v: number[]) => {
      const [x, y, w] = rotation.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
      return [c * x + s * y, c * y - s * x, w];
    };
    z = rotate(z);
    for (let i = 0; i < j; i++) gradients[i] = rotate(gradients[i]);
    gradients.push([spin * z[1], -spin * z[0], 0]);
    if (j > 0)
      gradients.forEach((g, i) => {
        rows[i][2 * j - 2] = 9.81 * g[0];
        rows[i][2 * j - 1] = 9.81 * g[1];
      });
  }
  return rows;
}

export function predictGravity(q: number[], beta: number[]) {
  return gravityRows(q).map((row) => dot(row, beta));
}

// One-sided Jacobi SVD with only ten columns. Avoid the squared condition
// number of the normal equations, and expose loss of rank before dividing.
function leastSquares(matrix: number[][], y: number[]) {
  const a = Array.from({ length: columns }, (_, j) => matrix.map((row) => row[j]));
  const v = a.map((_, j) => {
    const e = zero(columns);
    e[j] = 1;
    return e;
  });
  // Numerical null columns require no further relative rotation.
  const negligible = Math.max(...a.map((column) => dot(column, column))) * 1e-26;
  for (let sweep = 0; sweep < 64; sweep++) {
    let converged = true;
    for (let i = 0; i < columns; i++)
      for (let j = i + 1; j < columns; j++) {
        const xx = dot(a[i], a[i]),
          yy = dot(a[j], a[j]),
          xy = dot(a[i], a[j]);
        if (Math.min(xx, yy) <= negligible || Math.abs(xy) <= 1e-13 * Math.sqrt(xx * yy)) continue;
        const theta = (yy - xx) / (2 * xy);
        const t = (theta < 0 ? -1 : 1) / (Math.abs(theta) + Math.hypot(1, theta));
        const c = 1 / Math.hypot(1, t),
          s = c * t;
        for (const m of [a, v])
          for (let k = 0; k < m[i].length; k++) {
            const x = m[i][k],
              w = m[j][k];
            m[i][k] = c * x - s * w;
            m[j][k] = s * x + c * w;
          }
        converged = false;
      }
    if (converged) break;
    if (sweep === 63) throw new Error("重力回归矩阵未收敛");
  }
  const sigma = a.map((x) => Math.sqrt(dot(x, x)));
  const high = Math.max(...sigma);
  const rank = sigma.filter((x) => x > high * 1e-9).length;
  if (rank !== columns) throw new Error(`重力矩阵秩不足 ${rank} / 10，请增加不同方向的姿态`);
  const beta = zero(columns);
  for (let j = 0; j < columns; j++) {
    const gain = dot(a[j], y) / sigma[j] ** 2;
    for (let i = 0; i < columns; i++) beta[i] += gain * v[j][i];
  }
  if (!beta.every(Number.isFinite)) throw new Error("重力参数超出计算范围");
  return { beta, rank, condition: high / Math.min(...sigma) };
}

function meanPose(samples: IdentificationSample[]) {
  const rows = Array.from({ length: 6 }, () => zero(columns)),
    torque = zero(6),
    baseline = zero(6);
  for (const frame of samples) {
    const b = gravityRows(frame.position);
    for (let j = 0; j < 6; j++) {
      torque[j] += frame.effort[j] / samples.length;
      baseline[j] += frame.gravity![j] / samples.length;
      for (let k = 0; k < columns; k++) rows[j][k] += b[j][k] / samples.length;
    }
  }
  return { rows, torque, baseline };
}

type Pose = ReturnType<typeof meanPose>;
function robustModel(poses: Pose[], mask: number) {
  const matrix: number[][] = [],
    y: number[] = [];
  for (const pose of poses)
    pose.rows.forEach((row, j) => {
      if (mask & (1 << j)) {
        matrix.push(row);
        y.push(pose.torque[j]);
      }
    });
  let model = leastSquares(matrix, y);
  for (let pass = 1; pass < 5; pass++) {
    const residuals = matrix.map((row, i) => Math.abs(dot(row, model.beta) - y[i]));
    const sorted = residuals.slice().sort((a, b) => a - b);
    const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
    const delta = Math.max(0.01, 1.345 * 1.4826 * median);
    if (sorted.at(-1)! <= delta) break;
    const weights = residuals.map((v) => Math.sqrt(delta / Math.max(v, delta)));
    model = leastSquares(
      matrix.map((row, i) => row.map((v) => weights[i] * v)),
      y.map((v, i) => weights[i] * v),
    );
  }
  return model;
}

export function solveWindows(windows: IdentificationSample[][], mask = 30): GravitySolution {
  if (windows.length < 4 || windows.some((w) => w.length < 5))
    throw new Error("至少需要 4 个不同静稳姿态，建议采集 12 或 24 姿");
  if (!Number.isInteger(mask) || !mask || mask & ~62) throw new Error("回归关节无效");
  const poses = windows.map(meanPose);
  const full = robustModel(poses, mask);
  const folds = Array.from({ length: 4 }, (_, f) =>
    robustModel(
      poses.filter((_, i) => i % 4 !== f),
      mask,
    ),
  );
  const rmse = (which: "fit" | "test" | "baseline") =>
    zero(6).map((_, j) =>
      Math.sqrt(
        poses.reduce((sum, p, i) => {
          const value =
            which === "baseline" ? p.baseline[j] : dot(p.rows[j], which === "fit" ? full.beta : folds[i % 4].beta);
          return sum + (value - p.torque[j]) ** 2;
        }, 0) / poses.length,
      ),
    );
  const held_out = rmse("test"),
    baseline = rmse("baseline"),
    rmse_per_joint = rmse("fit");
  const error = (values: number[]) => {
    const fit = values.filter((_, i) => mask & (1 << i));
    return Math.sqrt(dot(fit, fit) / fit.length);
  };
  if (![...held_out, ...baseline, ...rmse_per_joint].every(Number.isFinite)) throw new Error("重力误差超出计算范围");
  return {
    ...full,
    basis,
    pose_count: poses.length,
    joint_mask: mask,
    held_out,
    baseline,
    rmse_per_joint,
    training_error: error(rmse_per_joint),
    validation_error: error(held_out),
    baseline_error: error(baseline),
  };
}

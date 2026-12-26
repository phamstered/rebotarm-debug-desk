/** Six arm joints in joint1…joint6 order. Angles in rad, torque in N·m. */
export type IdentificationSample = {
  timeS: number;
  position: number[];
  velocity: number[];
  effort: number[];
  gravity?: number[];
};

type Point = { x: number; y: number };
type Observation = Point & { frames: number };
export type JointFit = {
  /** Independent poses or matched pairs, after outlier rejection. */
  count: number;
  /** Raw frames not represented in points. */
  rejected: number;
  span: number;
  error?: string;
  intercept?: number;
  slope?: number;
  rmse?: number;
  points: Point[];
};

const AXES = [0, 1, 2, 3, 4, 5];
const STILL = 0.02;
const POSE_TOLERANCE = 0.01;
const GAP_S = 0.2;
const EPS = 1e-6; // Allow for subtraction of epoch timestamps.

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : values[middle - 1] / 2 + values[middle] / 2;
}

function samePose(a: IdentificationSample, b: IdentificationSample, movingAxis = -1) {
  return AXES.every(j => j === movingAxis || Math.abs(a.position[j] - b.position[j]) <= POSE_TOLERANCE);
}

/** A long dwell or a return to a previously sampled pose must not dominate the fit. */
function staticPoses(samples: readonly IdentificationSample[]) {
  const poses: IdentificationSample[][] = [];
  let window: IdentificationSample[] = [];
  function flush() {
    // Split at jumps, but reject sustained slow drift as one unstable window.
    // Otherwise a continuous creep could manufacture multiple static poses.
    if (window.length >= 5 && window.at(-1)!.timeS - window[0].timeS >= 0.25 - EPS &&
        window.every(sample => samePose(sample, window[0]))) {
      const previous = poses.find(pose => samePose(window[0], pose[0]));
      if (previous) previous.push(...window);
      else poses.push(window);
    }
    window = [];
  }

  for (const sample of samples) {
    if (!sample.velocity.every(v => Math.abs(v) <= STILL)) {
      flush();
      continue;
    }
    if (window.length && (sample.timeS - window.at(-1)!.timeS > GAP_S + EPS || !samePose(window.at(-1)!, sample))) {
      flush();
    }
    window.push(sample);
  }
  flush();
  return poses;
}

// motor_bridge.c motor_limits and damiao_protocol.c: 12-bit feedback,
// ±10 rad/s on DM4340P (J1–3), ±30 rad/s on DM4310 (J4–6).
// Opposite signs can decode one code apart, plus float32 rounding.
function sameSpeed(j: number, a: number, b: number) {
  const step = (j < 3 ? 20 : 60) / 4095;
  const tolerance = Math.max(0.008, 0.1 * Math.min(Math.abs(a), Math.abs(b)), step + 2e-6);
  return Math.abs(a - b) <= tolerance;
}

// Use the encoder slope over the entire verified plateau. Regressing torque
// against individual coarse speed codes would bias the viscous coefficient.
function encoderSpeed(run: IdentificationSample[], j: number) {
  const t0 = run[0].timeS;
  const meanTime = run.reduce((sum, s) => sum + (s.timeS - t0), 0) / run.length;
  const meanPosition = run.reduce((sum, s) => sum + s.position[j], 0) / run.length;
  let tq = 0, tt = 0;
  for (const sample of run) {
    const dt = sample.timeS - t0 - meanTime;
    tq += dt * (sample.position[j] - meanPosition);
    tt += dt * dt;
  }
  return tq / tt;
}

type SteadySample = IdentificationSample & { speed: number };

/** Ignore reversals, starts and stops. Confirm that the encoder actually traversed the interval. */
function steadyMotion(samples: readonly IdentificationSample[], j: number) {
  const steady: SteadySample[] = [];
  let run: IdentificationSample[] = [];
  function flush() {
    const first = run[0], last = run.at(-1)!;
    if (run.length >= 5 && last.timeS - first.timeS >= 0.2 - EPS) {
      const travelSpeed = (last.position[j] - first.position[j]) / (last.timeS - first.timeS);
      const speed = encoderSpeed(run, j);
      const measured = median(run.map(s => s.velocity[j]));
      if (Math.abs(speed) >= 0.04 - EPS && Math.abs(speed - measured) <= Math.abs(measured) * 0.25 &&
          Math.abs(travelSpeed - measured) <= Math.abs(measured) * 0.25) {
        for (const sample of run) {
          if (sample.timeS - first.timeS >= 0.05 - EPS && last.timeS - sample.timeS >= 0.05 - EPS) {
            steady.push({ ...sample, speed });
          }
        }
      }
    }
    run = [];
  }

  for (const sample of samples) {
    const speed = sample.velocity[j];
    if (Math.abs(speed) < 0.04 || sample.velocity.some((v, k) => k !== j && Math.abs(v) > STILL)) {
      flush();
      continue;
    }
    if (run.length && (sample.timeS - run.at(-1)!.timeS > GAP_S + EPS ||
        !sameSpeed(j, speed, run[0].velocity[j]) || !samePose(run[0], sample, j))) {
      flush();
    }
    run.push(sample);
  }
  flush();
  return steady;
}

/** At equal poses, the half-difference removes gravity and constant torque offset. */
function frictionPairs(samples: readonly IdentificationSample[], j: number): Observation[] {
  const moving = steadyMotion(samples, j);
  const cell = (s: IdentificationSample) => Math.floor(s.position[j] / POSE_TOLERANCE);
  const reverse = new Map<number, Set<SteadySample>>();
  for (const sample of moving) {
    if (sample.velocity[j] >= 0) continue;
    const key = cell(sample);
    if (!reverse.has(key)) reverse.set(key, new Set());
    reverse.get(key)!.add(sample);
  }
  const pairs: Observation[] = [];
  for (const forward of moving) {
    const speed = forward.velocity[j];
    if (speed < 0) continue;
    let nearest: SteadySample | undefined;
    let distance = Infinity;
    for (const key of [cell(forward), cell(forward) - 1, cell(forward) + 1]) {
      for (const candidate of reverse.get(key) ?? []) {
        if (!sameSpeed(j, speed, -candidate.velocity[j]) || !sameSpeed(j, forward.speed, -candidate.speed) ||
            !samePose(forward, candidate)) continue;
        const d = AXES.reduce((sum, k) => sum + (forward.position[k] - candidate.position[k]) ** 2, 0);
        if (d < distance) {
          nearest = candidate;
          distance = d;
        }
      }
    }
    if (!nearest) continue;
    reverse.get(cell(nearest))!.delete(nearest);
    pairs.push({
      x: forward.speed / 2 - nearest.speed / 2,
      y: forward.effort[j] / 2 - nearest.effort[j] / 2,
      frames: 2,
    });
  }
  return pairs;
}

/** Start with repeated median slopes on bounded, evenly spaced anchors.
 * Refit all inliers after rejecting residuals beyond 3.5 robust standard deviations. */
function inliers(sorted: Observation[], span: number) {
  const steps = Math.min(60, sorted.length - 1);
  const anchors = Array.from({ length: steps + 1 }, (_, i) => sorted[Math.round(i * (sorted.length - 1) / steps)]);
  const slopes: number[] = [];
  for (const a of anchors) {
    const distant = anchors.filter(b => Math.abs(b.x - a.x) >= 0.1 * span);
    if (distant.length) slopes.push(median(distant.map(b => (b.y - a.y) / (b.x - a.x))));
  }
  const slope = median(slopes);
  const offsets = sorted.map(p => p.y - slope * p.x);
  const center = median([...offsets]);
  const residuals = offsets.map(value => Math.abs(value - center));
  const limit = Math.max(0.02, 3.5 * 1.4826 * median([...residuals]));
  return sorted.filter((_, i) => residuals[i] <= limit);
}

function fitLine(gravity: boolean, observations: Observation[], total: number): JointFit {
  let rows = observations.sort((a, b) => a.x - b.x);
  const span = () => rows.length ? rows.at(-1)!.x - rows[0].x : 0;
  function report(): JointFit {
    return {
      count: rows.length,
      rejected: total - rows.reduce((n, row) => n + row.frames, 0),
      span: span(),
      points: rows.map(({ x, y }) => ({ x, y })),
    };
  }
  function problem() {
    if (gravity) {
      if (rows.length < 4) return "至少需要 4 个不同的静稳姿态";
      if (span() < 0.15 - EPS) return "模型力矩跨度不足 0.15 N·m";
    } else {
      if (rows.length < 6) return "至少需要 6 对同姿态、同速的正反向匀速样本";
      if (rows.at(-3)!.x - rows[2].x < 0.05 - EPS) return "至少两档速度相差 0.05 rad/s，每档至少 3 对";
    }
    if (!Number.isFinite(span())) return "样本跨度超出计算范围";
  }
  let error = problem();
  if (error) return { ...report(), error };
  rows = inliers(rows, span());
  error = problem();
  if (error) return { ...report(), error: "剔除异常值后，" + error };

  const meanX = rows.reduce((s, p) => s + p.x, 0) / rows.length;
  const meanY = rows.reduce((s, p) => s + p.y, 0) / rows.length;
  const xx = rows.reduce((s, p) => s + (p.x - meanX) ** 2, 0);
  const xy = rows.reduce((s, p) => s + (p.x - meanX) * (p.y - meanY), 0);
  let slope = xy / xx;
  let intercept = meanY - slope * meanX;
  if (gravity && slope <= 0) return { ...report(), error: "重力比例非正，请检查模型、力矩和轴方向" };
  if (!gravity) {
    if (intercept < -0.02 || slope * span() < -0.02 || meanY <= 0) {
      return { ...report(), error: "摩擦参数为负或无阻力信号，请检查力矩方向与匀速区间" };
    }
    // For sub-noise negative estimates use the corresponding nonnegative LS boundary.
    if (slope < 0) {
      slope = 0;
      intercept = meanY;
    } else if (intercept < 0) {
      intercept = 0;
      slope = rows.reduce((s, p) => s + p.x * p.y, 0) / rows.reduce((s, p) => s + p.x ** 2, 0);
    }
  }
  const rmse = Math.sqrt(rows.reduce((s, p) => s + (p.y - (slope * p.x + intercept)) ** 2, 0) / rows.length);
  if (![intercept, slope, rmse].every(Number.isFinite)) return { ...report(), error: "拟合结果超出计算范围" };
  return { ...report(), slope, intercept, rmse };
}

function sixValues(values?: number[]) {
  return Array.isArray(values) && values.length === 6 && AXES.every(j => Number.isFinite(values[j]));
}

export function fitIdentification(kind: "gravity" | "friction", samples: readonly IdentificationSample[]): JointFit[] {
  const gravity = kind === "gravity";
  const invalid = (error: string) => AXES.map(() => ({ count: 0, rejected: samples.length, span: 0, points: [], error }));
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    if (!Number.isFinite(sample.timeS) || (i > 0 && sample.timeS <= samples[i - 1].timeS)) {
      return invalid("时间必须为严格递增的有限秒数");
    }
    if (![sample.position, sample.velocity, sample.effort].every(sixValues)) {
      return invalid("位置、速度、力矩必须各含 6 个有限值");
    }
    if (gravity && !sixValues(sample.gravity)) return invalid("重力辨识需要完整的六轴模型力矩");
  }
  const poses = gravity ? staticPoses(samples) : [];
  return AXES.map(j => {
    const observations = gravity ? poses.map(pose => ({
      x: median(pose.map(s => s.gravity![j])),
      y: median(pose.map(s => s.effort[j])),
      frames: pose.length,
    })) : frictionPairs(samples, j);
    return fitLine(gravity, observations, samples.length);
  });
}

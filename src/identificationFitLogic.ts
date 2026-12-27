import { tripleSchedule, type TripleCapture } from "./frictionSweepLogic";

/** Six arm joints in joint1…joint6 order. Angles in rad, torque in N·m. */
export type IdentificationSample = {
  timeS: number;
  position: number[];
  velocity: number[];
  effort: number[];
  gravity?: number[];
};

type Point = { x: number; y: number; target?: number };
type Observation = Point & { frames: number };
export type FrictionBand = { target?: number; speed?: number; torque?: number; matched?: number; count: number };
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
  /** Sampling diagnostics stay on the desktop, separate from exportable coefficients. */
  pairing?: { forward: number; reverse: number; matched: number; windowed: boolean; covered: boolean; stages?: FrictionBand[] };
};

const AXES = [0, 1, 2, 3, 4, 5];
const STILL = 0.02;
const POSE_TOLERANCE = 0.01;
const MIN_SPEED_SEPARATION = 0.05;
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
const speedStep = (j: number) => (j < 3 ? 20 : 60) / 4095;
function sameSpeed(j: number, a: number, b: number) {
  const step = speedStep(j);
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

// Without this guard even a smooth acceleration can be split into short
// "plateaus". Reject sustained trends explaining at least half the velocity
// variation, but do not mistake a single encoder code transition for a ramp.
function sustainedRamp(run: IdentificationSample[], j: number) {
  const t0 = run[0].timeS;
  const meanT = run.reduce((sum, s) => sum + (s.timeS - t0), 0) / run.length;
  const meanV = run.reduce((sum, s) => sum + s.velocity[j], 0) / run.length;
  let vv = 0, vt = 0, tt = 0, min = Infinity, max = -Infinity;
  for (const s of run) {
    const v = s.velocity[j], dv = v - meanV, dt = s.timeS - t0 - meanT;
    min = Math.min(min, v);
    max = Math.max(max, v);
    vv += dv * dv;
    vt += dv * dt;
    tt += dt * dt;
  }
  return max - min > speedStep(j) + 2e-6 && vt * vt >= .5 * tt * vv;
}

type SteadySample = IdentificationSample & { speed: number; measured: number };

/** Ignore reversals, starts and stops. Confirm that the encoder actually traversed the interval. */
function steadyMotion(samples: readonly IdentificationSample[], j: number) {
  const steady: SteadySample[] = [];
  let run: IdentificationSample[] = [];
  function flush() {
    const first = run[0], last = run.at(-1)!;
    if (run.length >= 5 && last.timeS - first.timeS >= 0.2 - EPS && !sustainedRamp(run, j)) {
      const travelSpeed = (last.position[j] - first.position[j]) / (last.timeS - first.timeS);
      const speed = encoderSpeed(run, j);
      const measured = median(run.map(s => s.velocity[j]));
      if (Math.abs(speed) >= 0.04 - EPS && Math.abs(speed - measured) <= Math.abs(measured) * 0.25 &&
          Math.abs(travelSpeed - measured) <= Math.abs(measured) * 0.25) {
        for (const sample of run) {
          if (sample.timeS - first.timeS >= 0.05 - EPS && last.timeS - sample.timeS >= 0.05 - EPS) {
            steady.push({ ...sample, speed, measured });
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

// A velocity code is an instantaneous measurement. At low speed a sequence
// of valid codes can fluctuate far more than the actual travel rate. Accept
// a centre frame only with independent evidence on BOTH sides of it.
function windowMotion(samples: readonly IdentificationSample[], i: number, j: number, radius: number): SteadySample | undefined {
  const center = samples[i];
  const sign = Math.sign(center.velocity[j]);
  let lo = i, hi = i;
  // Bound the work even for very dense or malformed imports. Live capture
  // is capped at 50 Hz. A window never crosses a feedback gap or reversal.
  while (lo > 0 && i - lo < 64 && center.timeS - samples[lo - 1].timeS <= radius + EPS) lo--;
  while (hi + 1 < samples.length && hi - i < 64 && samples[hi + 1].timeS - center.timeS <= radius + EPS) hi++;
  const first = samples[lo], last = samples[hi];
  const before = center.timeS - first.timeS, after = last.timeS - center.timeS;
  if (hi - lo < 8 || Math.min(before, after) < .8 * radius - EPS) return;
  const elapsed = before + after;
  const travel = (last.position[j] - first.position[j]) / elapsed;
  if (sign * travel < .04 - EPS) return;
  const run = samples.slice(lo, hi + 1);
  const speed = encoderSpeed(run, j);
  if (sign * speed < .04 - EPS || !sameSpeed(j, speed, travel)) return;
  const left = (center.position[j] - first.position[j]) / before;
  const right = (last.position[j] - center.position[j]) / after;
  if (Math.max(Math.abs(left - speed), Math.abs(right - speed)) > .25 * Math.abs(speed)) return;

  // Check the integral of the velocity feedback independently of the encoder.
  // A spike on another axis cannot contribute a torque point; its neighbours
  // still need a quiet average AND bounded position range on each held joint.
  const min = first.position.slice(), max = first.position.slice(), motion = AXES.map(() => 0);
  let moving = 0, meanResidual = 0;
  for (let k = lo; k <= hi; k++) {
    const s = samples[k];
    if (s.velocity[j] * sign < -STILL) return;
    if (s.velocity[j] * sign >= .04) moving++;
    meanResidual += s.position[j] - speed * (s.timeS - center.timeS);
    if (k === lo) continue;
    const prev = samples[k - 1], dt = s.timeS - prev.timeS;
    if (dt > GAP_S + EPS || (s.position[j] - prev.position[j]) * sign < -2 * 25 / 65535) return;
    for (const axis of AXES) {
      min[axis] = Math.min(min[axis], s.position[axis]);
      max[axis] = Math.max(max[axis], s.position[axis]);
      const a = s.velocity[axis], b = prev.velocity[axis];
      motion[axis] += dt * (axis === j ? a + b : Math.abs(a) + Math.abs(b)) / 2;
    }
  }
  if (moving < .6 * run.length || AXES.some(k => k !== j &&
      (max[k] - min[k] > POSE_TOLERANCE || motion[k] / elapsed > STILL))) return;
  const measured = motion[j] / elapsed;
  if (sign * measured < .04 - EPS || !sameSpeed(j, speed, measured) || sustainedRamp(run, j)) return;
  meanResidual /= run.length;
  const tolerance = .12 * Math.abs(travel) * elapsed;
  if (run.some(s => Math.abs(s.position[j] - speed * (s.timeS - center.timeS) - meanResidual) > tolerance)) return;
  return { ...center, speed, measured };
}

function withWindowMotion(samples: readonly IdentificationSample[], j: number, strict: SteadySample[]) {
  const byTime = new Map(strict.map(s => [s.timeS, s]));
  const moving: SteadySample[] = [];
  samples.forEach((s, i) => {
    if (Math.abs(s.velocity[j]) < .04 || s.velocity.some((v, k) => k !== j && Math.abs(v) > STILL)) return;
    const candidate = byTime.get(s.timeS) ?? windowMotion(samples, i, j, .5) ?? windowMotion(samples, i, j, .25);
    if (candidate) moving.push(candidate);
  });
  return moving;
}

/** At equal poses, the half-difference removes gravity and constant torque offset. */
function frictionPairs(moving: readonly SteadySample[], j: number): Observation[] {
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
            !sameSpeed(j, forward.measured, -candidate.measured) ||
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

// Only revisit missing speed coverage. Never retry based on the fitted
// coefficients, residuals or torque sign. Every raw frame is paired at most once.
function coversSpeeds(rows: Point[]) {
  if (rows.length < 6) return false;
  const speeds = rows.map(r => r.x).sort((a, b) => a - b);
  if (speeds.at(-3)! - speeds[2] < MIN_SPEED_SEPARATION - EPS) return false;
  if (rows[0].target === undefined) return true;
  // A single noisy block must not count as two speeds.
  const targets = new Set(rows.map(row => row.target));
  const centers = [...targets].map(target => rows.filter(r => r.target === target).map(r => r.x))
    .filter(group => group.length >= 3).map(median);
  return centers.length >= 2 && Math.max(...centers) - Math.min(...centers) >= MIN_SPEED_SEPARATION - EPS;
}

function matchBlock(samples: readonly IdentificationSample[], j: number, target?: number) {
  const strict = steadyMotion(samples, j);
  let moving = strict, pairs = frictionPairs(moving, j);
  if (target === undefined ? !coversSpeeds(pairs) : pairs.length < 3) {
    const extra = withWindowMotion(samples, j, strict);
    if (extra.length > strict.length) {
      const combined = frictionPairs(extra, j);
      if (combined.length >= pairs.length || (target === undefined && coversSpeeds(combined))) {
        moving = extra;
        pairs = combined;
      }
    }
  }
  const forward = moving.filter(s => s.speed > 0).length;
  if (target !== undefined) for (const pair of pairs) pair.target = target;
  return { pairs, forward, reverse: moving.length - forward, windowed: moving !== strict };
}

function stageBand(points: Point[], target: number, matched: number): FrictionBand {
  const measured = points.filter(p => p.target === target);
  const count = measured.length;
  if (!count) return { target, count, matched };
  return {
    target, count, matched,
    speed: measured.reduce((sum, p) => sum + p.x / count, 0),
    torque: measured.reduce((sum, p) => sum + p.y / count, 0),
  };
}

function fitFriction(samples: readonly IdentificationSample[], j: number, sweep?: TripleCapture): JointFit {
  if (sweep && j !== sweep.axis) return {
    count: 0, rejected: samples.length, span: 0, points: [], error: `本轮仅测试 J${sweep.axis + 1}`,
  };
  const schedule = sweep && tripleSchedule(sweep.profile);
  const origin = samples[0]?.timeS ?? 0;
  const slack = (samples.at(-1)?.timeS ?? 0) - origin - (schedule?.duration ?? 0);
  // The capture brackets the action. Its start relative to the first feedback
  // stamp is uncertain. Use only the overlap of the earliest and latest possible
  // blocks, allowing two 50 Hz sampling periods at the edges. No clock mixing.
  const late = Math.max(slack, 0) + .04, early = Math.min(slack, 0) - .04;
  const mismatch = schedule && (slack < -GAP_S || schedule.blocks.some(b => b.start + late >= b.end + early));
  const groups = schedule ? schedule.blocks.map(({ start, end, target }) =>
    matchBlock(mismatch ? [] : samples.filter(s => s.timeS - origin >= start + late && s.timeS - origin <= end + early), j, target))
    : [matchBlock(samples, j)];
  const pairs = groups.flatMap(group => group.pairs);
  const forward = groups.reduce((n, group) => n + group.forward, 0);
  const reverse = groups.reduce((n, group) => n + group.reverse, 0);
  const fit = fitLine(false, pairs, samples.length);
  fit.pairing = {
    forward, reverse, matched: pairs.length, windowed: groups.some(group => group.windowed), covered: coversSpeeds(fit.points),
    stages: schedule?.blocks.map((b, i) => stageBand(fit.points, b.target, groups[i].pairs.length)),
  };
  if (!pairs.length) {
    if (mismatch) fit.error = "记录时长与三档行程不符，无法可靠分档，请核对样本和反馈时间";
    else if (!forward && !reverse) fit.error = "未找到正反向匀速段，请核对位移、速度和其他轴是否静止";
    else if (!forward || !reverse) fit.error = "只找到单向匀速段，请核对正反向实际行程";
    else fit.error = "正反向匀速段的姿态或速率不匹配，请核对重合区间";
  }
  return fit;
}

/** A scale comparison for review, not a statistical confidence interval. */
export function weakViscousSignal(fit?: JointFit) {
  return !!fit?.pairing && fit.slope !== undefined && fit.rmse !== undefined &&
    fit.rmse > Math.max(EPS, fit.slope * fit.span);
}

/** Descriptive only. fitLine returns retained pairs ordered by measured speed.
 * Split at gaps without assuming the commanded speeds or a valid model. */
export function frictionMeasurements(fit: JointFit) {
  const groups: { speed: number; torque: number; count: number }[] = [];
  if (!fit.pairing) return groups;
  const { points } = fit;
  let start = 0;
  for (let i = 1; i <= points.length; ++i) {
    if (i < points.length && points[i].x - points[i - 1].x < MIN_SPEED_SEPARATION - EPS) continue;
    const count = i - start;
    let speed = 0, torque = 0;
    for (let j = start; j < i; ++j) {
      speed += points[j].x / count;
      torque += points[j].y / count;
    }
    groups.push({ speed, torque, count });
    start = i;
  }
  return groups;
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
      points: rows.map(({ x, y, target }) => target === undefined ? { x, y } : { x, y, target }),
    };
  }
  function problem() {
    if (gravity) {
      if (rows.length < 4) return "至少需要 4 个不同的静稳姿态";
      if (span() < 0.15 - EPS) return "模型力矩跨度不足 0.15 N·m";
    } else {
      if (rows.length < 6) return "至少需要 6 对同姿态、同速的正反向匀速样本";
      if (!coversSpeeds(rows)) return "至少两档速度相差 0.05 rad/s，每档至少 3 对";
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
    if (meanY > 0 && slope * span() < -0.02) {
      return { ...report(), error: "阻力随速率升高而下降，非负黏性模型不适用。请复核匀速段和力矩方向" };
    }
    if (intercept < -0.02 || meanY <= 0) {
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

export function fitIdentification(kind: "gravity" | "friction", samples: readonly IdentificationSample[], sweep?: TripleCapture): JointFit[] {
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
    if (!gravity) return fitFriction(samples, j, sweep);
    const observations = poses.map(pose => ({
      x: median(pose.map(s => s.gravity![j])),
      y: median(pose.map(s => s.effort[j])),
      frames: pose.length,
    }));
    return fitLine(gravity, observations, samples.length);
  });
}

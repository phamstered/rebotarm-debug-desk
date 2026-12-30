import { identificationStartReasons, type StartCheck } from "./types";
import type { IdentificationSample } from "./identificationFitLogic";

// Mirrors the manager's StartCheck. The two consumers see different frames,
// so neither channel can grant execution on behalf of the other.
export const previewLimit = 0.03;
export const stillSpeed = 0.02;
const spanLimit = 0.002;
const duration = 300_000_000n;
const observation = 2_000_000_000n;
const gap = 50_000_000n;
export function validStartCheck(value: unknown): value is StartCheck {
  const x = value as StartCheck;
  return (
    !!x &&
    typeof x === "object" &&
    typeof x.ready === "boolean" &&
    Number.isSafeInteger(x.revision) &&
    x.revision >= 0 &&
    Number.isInteger(x.quiet_ms) &&
    x.quiet_ms >= 0 &&
    x.quiet_ms <= 300 &&
    identificationStartReasons.includes(x.reason) &&
    x.ready === (x.reason === "ready") &&
    (x.ready || x.reason === "history") === (x.quiet_ms === 300) &&
    Number.isInteger(x.axis) &&
    x.axis >= 0 &&
    x.axis <= 6 &&
    x.axis > 0 === ["speed", "span", "observing", "oscillation"].includes(x.reason) &&
    Number.isFinite(x.value) &&
    x.value >= 0 &&
    typeof x.invalidated === "string"
  );
}

// Do not round an over-limit sample down to the displayed limit.
export function feedbackValue(value: number, limit = stillSpeed, digits = 5) {
  const text = value.toFixed(digits);
  return Math.abs(value) > limit && Math.abs(Number(text)) <= limit ? String(value) : text;
}

export function startIssue(q: number[], origin: number[]) {
  const j = q.findIndex((v, i) => !(v >= origin[i] - previewLimit && v <= origin[i] + previewLimit));
  return j < 0
    ? ""
    : `J${j + 1} 实测起点变化超过 0.030 rad，偏差 ${feedbackValue(Math.abs(q[j] - origin[j]), previewLimit, 6)} rad，请重新预览。`;
}

export function explainStart(check: StartCheck) {
  const { axis, value, reason, quiet_ms: ms } = check;
  const last = "最近一次中断";
  switch (reason) {
    case "speed":
      return `${last} J${axis} 速度绝对值 ${feedbackValue(value)} rad/s，须 ≤ 0.02 rad/s。`;
    case "span":
      return `${last} J${axis} 角度峰峰值 ${feedbackValue(value, spanLimit)} rad，须 ≤ 0.002 rad。`;
    case "gap":
      return `上次反馈间隔 ${value.toFixed(1)} ms，超过 50 ms，重新计时。`;
    case "observing":
      return ms
        ? "角度变化后重新累计静稳时间。"
        : `J${axis} 角度变化超过 0.002 rad，继续观察 ${(Math.ceil(value / 100) / 10).toFixed(1)} s。`;
    case "oscillation":
      return ms ? `J${axis} 往返波动后重新计时。` : `J${axis} 反复往返，暂不能启动。请排查接触、负载与保持状态。`;
    case "history":
      return `正在建立 2 s 反馈历史，还需 ${(Math.ceil(value / 100) / 10).toFixed(1)} s。`;
    case "feedback":
      return "等待连续新鲜反馈。";
    case "warming":
      return "等待六轴连续静稳。";
    default:
      return "";
  }
}

class Reversals {
  low = 0;
  high = 0;
  direction = 0;
  previous = 0n;
  last = 0n;
  inhibitUntil = 0n;
  repeatedUntil = 0n;

  observe(now: bigint, q: number, first: boolean) {
    if (first) {
      this.low = this.high = q;
      this.direction = 0;
      this.previous = this.last = 0n;
    }
    this.low = Math.min(this.low, q);
    this.high = Math.max(this.high, q);
    const next = q - this.low > spanLimit ? 1 : this.high - q > spanLimit ? -1 : 0;
    if (next) {
      // New displacements always restart observation. Only alternating
      // directions count towards the repeated-motion diagnosis.
      this.inhibitUntil = now + observation;
      if (next !== this.direction) {
        if (this.previous > 0n && now - this.previous <= 3_000_000_000n) this.repeatedUntil = this.inhibitUntil;
        this.previous = this.last;
      }
      this.last = now;
      this.direction = next;
      this.low = this.high = q;
    }
    return now < this.inhibitUntil;
  }
}

const initial = (): StartCheck => ({
  ready: false,
  revision: 0,
  quiet_ms: 0,
  reason: "feedback",
  axis: 0,
  value: 0,
  invalidated: "",
});
type Point = Pick<IdentificationSample, "position" | "velocity">;
type Entry = Point & { stamp: bigint };

export class StartMonitor {
  private legs = Array.from({ length: 6 }, () => new Reversals());
  private history: Entry[] = [];
  private low: number[] = [];
  private high: number[] = [];
  private since = 0n;
  private first = 0n;
  private origin?: number[];
  private state = initial();
  private last = 0n;
  get check(): Readonly<StartCheck> {
    return this.state;
  }

  // Latch hard failures even if the feedback recovers before React renders.
  watch(origin?: number[]) {
    this.origin = origin;
    this.state = { ...this.state, invalidated: "" };
  }

  reset(issue = "") {
    this.history = [];
    this.legs = Array.from({ length: 6 }, () => new Reversals());
    this.first = this.since = this.last = 0n;
    this.state = {
      ...initial(),
      revision: this.state.revision + 1,
      invalidated: this.origin ? issue || "反馈已变化，请重新预览。" : "",
    };
  }

  private interrupt(reason: StartCheck["reason"], axis = 0, value = 0) {
    const revision = this.state.revision + Number(this.since > 0n);
    this.state = { ...this.state, reason, axis, value, revision, ready: false, quiet_ms: 0 };
    this.since = 0n;
  }

  observe(now: bigint, sample: Point) {
    const { position: q, velocity: v } = sample;
    if (
      now <= 0n ||
      now < this.last ||
      q.length !== 6 ||
      v.length !== 6 ||
      !q.every(Number.isFinite) ||
      !v.every(Number.isFinite)
    ) {
      this.reset("六轴反馈无效或时间倒退，请重新预览。");
      return;
    }
    if (this.last === now) return;
    if (this.origin && !this.state.invalidated) {
      const issue = startIssue(q, this.origin);
      if (issue) this.state = { ...this.state, invalidated: issue };
    }
    if (this.last && now - this.last > gap) {
      this.interrupt("gap", 0, Number(now - this.last) / 1e6);
      this.last = 0n;
    }
    this.history.push({ stamp: now, position: q, velocity: v });
    while (this.history.length > 1024 || now - this.history[0].stamp > 1_000_000_000n) this.history.shift();
    if (!this.last) this.first = now;
    if (!this.since) {
      this.low = [...q];
      this.high = [...q];
    }
    let moving = 0,
      drifting = 0,
      reversing = 0,
      observing = 0,
      speed = stillSpeed,
      span = spanLimit;
    for (let j = 0; j < 6; j++) {
      const leg = this.legs[j];
      if (leg.observe(now, q[j], !this.last)) {
        if (now < leg.repeatedUntil) reversing = j + 1;
        else observing = j + 1;
      }
      this.low[j] = Math.min(this.low[j], q[j]);
      this.high[j] = Math.max(this.high[j], q[j]);
      if (Math.abs(v[j]) > speed) {
        moving = j + 1;
        speed = Math.abs(v[j]);
      }
      const delta = this.high[j] - this.low[j];
      if (delta > span) {
        drifting = j + 1;
        span = delta;
      }
    }
    this.last = now;
    if (reversing) return this.interrupt("oscillation", reversing);
    if (moving) return this.interrupt("speed", moving, speed);
    if (drifting) return this.interrupt("span", drifting, span);
    if (observing)
      return this.interrupt("observing", observing, Number(this.legs[observing - 1].inhibitUntil - now) / 1e6);
    if (!this.since) this.since = now;
    const elapsed = now - this.since;
    if (elapsed >= duration) {
      const left = observation - (now - this.first);
      this.state =
        left > 0n
          ? { ...this.state, ready: false, quiet_ms: 300, reason: "history", axis: 0, value: Number(left) / 1e6 }
          : { ...this.state, ready: true, quiet_ms: 300, reason: "ready", axis: 0, value: 0 };
    } else {
      const reason = this.state.axis || this.state.value ? this.state.reason : "warming";
      this.state = { ...this.state, ready: false, quiet_ms: Number(elapsed / 1_000_000n), reason };
    }
  }

  diagnostics() {
    const end = this.history.at(-1);
    if (!end) return;
    let recent: { stamp: bigint; axis: number; velocity: number } | undefined;
    const axes = end.velocity.map((v, j) => {
      let peak = 0,
        low = Infinity,
        high = -Infinity,
        count = 0;
      for (const row of this.history) {
        peak = Math.max(peak, Math.abs(row.velocity[j]));
        low = Math.min(low, row.position[j]);
        high = Math.max(high, row.position[j]);
        const velocity = row.velocity[j];
        if (Math.abs(velocity) > stillSpeed) {
          ++count;
          if (
            !recent ||
            row.stamp > recent.stamp ||
            (row.stamp === recent.stamp && Math.abs(velocity) > Math.abs(recent.velocity))
          ) {
            recent = { stamp: row.stamp, axis: j + 1, velocity };
          }
        }
      }
      return { current: v, peak, span: high - low, count };
    });
    return {
      check: this.check,
      recent,
      axes,
      position: end.position,
      stamp: end.stamp,
      frames: this.history.length,
      elapsed: Number(end.stamp - this.history[0].stamp) / 1e9,
    };
  }
}

export type StartDiagnosis = NonNullable<ReturnType<StartMonitor["diagnostics"]>>;

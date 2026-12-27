import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import type { IdentificationSample, JointFit } from "./identificationFitLogic";
import { isTripleProfile, type TripleCapture } from "./frictionSweepLogic";
import { nativeDesktop } from "./nativeWorkspaceLogic";
import { ARM_JOINT_NAMES } from "./positionLogic";
import { trajectoryTerminalEvidence, type BridgeEnvelope } from "./types";

export type IdentificationKind = "gravity" | "friction";
export type Dataset = {
  source: "live" | "import" | "example";
  label: string;
  samples: IdentificationSample[];
  frictionSweep?: TripleCapture;
};
export const MAX_SAMPLES = 8000;
// The longest supported stock sweep (J6) takes up to ~358 s including
// the approach and return. Keep passive and small-sweep capture bounded separately.
export const MAX_WIDE_SAMPLES = 20000;
export const MAX_BYTES = 16 * 1024 * 1024;
const SAMPLE_SCHEMA = "rebotarm.samples.v1";

function six(values: unknown): values is number[] {
  return Array.isArray(values) && values.length === 6 && values.every(Number.isFinite);
}

export function readArmSample(data: unknown): IdentificationSample {
  const joint = data as { name?: string[]; position?: number[]; velocity?: number[]; effort?: number[];
    header?: { stamp?: { sec: number; nanosec: number } } } | null;
  const names = joint?.name;
  if (!names || !Array.isArray(names) || names.length !== new Set(names).size ||
      names.some(name => typeof name !== "string" || !name)) throw new Error("JointState 关节名称缺失或重复");
  const indices = ARM_JOINT_NAMES.map(name => names.indexOf(name));
  function arm(values: number[] | undefined, field: string) {
    if (!Array.isArray(values) || values.length !== names!.length || !indices.every(i => i >= 0 && Number.isFinite(values[i]))) {
      throw new Error(`JointState 六轴 ${field} 缺失或无效`);
    }
    return indices.map(i => values[i]);
  }
  const stamp = joint?.header?.stamp;
  if (!stamp || !Number.isSafeInteger(stamp.sec) || stamp.sec <= 0 ||
      !Number.isInteger(stamp.nanosec) || stamp.nanosec < 0 || stamp.nanosec >= 1e9) {
    throw new Error("缺少有效的 JointState 源时间戳，请检查时钟或更新 Bridge");
  }
  return { timeS: stamp.sec + stamp.nanosec / 1e9, position: arm(joint.position, "位置"),
    velocity: arm(joint.velocity, "速度"), effort: arm(joint.effort, "实测力矩") };
}

function sweepMetadata(sweep?: TripleCapture) {
  return sweep && { joint: ARM_JOINT_NAMES[sweep.axis], profile: sweep.profile, start_urad: sweep.startUrad };
}

export function encodeSamples(samples: IdentificationSample[], sweep?: TripleCapture) {
  return JSON.stringify({ schema: SAMPLE_SCHEMA, joints: ARM_JOINT_NAMES, samples, friction_sweep: sweepMetadata(sweep) });
}

export function parseSampleFile(text: string): Pick<Dataset, "samples" | "frictionSweep"> {
  if (text.length > MAX_BYTES) throw new Error("样本文件超过 16 MiB");
  const data = JSON.parse(text);
  if (data?.schema !== SAMPLE_SCHEMA || JSON.stringify(data.joints) !== JSON.stringify(ARM_JOINT_NAMES)) {
    throw new Error("请导入 rebotarm.samples.v1 样本，按 joint1 至 joint6 排列");
  }
  if (!Array.isArray(data.samples) || !data.samples.length || data.samples.length > MAX_WIDE_SAMPLES) {
    throw new Error(`文件须含 1 至 ${MAX_WIDE_SAMPLES} 帧`);
  }
  let last = -Infinity;
  const modeled = data.samples[0]?.gravity !== undefined;
  let frictionSweep: TripleCapture | undefined;
  if (data.friction_sweep !== undefined) {
    const meta = data.friction_sweep;
    const axis = ARM_JOINT_NAMES.indexOf(meta?.joint);
    if (modeled || axis < 0 || !isTripleProfile(meta.profile) || !Number.isSafeInteger(meta.start_urad)) {
      throw new Error("三档往返样本需要有效的轴号、固定路线和起点，不能混用重力模型");
    }
    frictionSweep = { axis, profile: meta.profile, startUrad: meta.start_urad };
  }
  const samples = data.samples.map((row: IdentificationSample, i: number) => {
    if (!Number.isFinite(row?.timeS) || row.timeS <= last) throw new Error(`第 ${i + 1} 帧时间须为严格递增的有限秒数`);
    if (![row.position, row.velocity, row.effort].every(six) || (modeled ? !six(row.gravity) : row.gravity !== undefined)) {
      throw new Error(`第 ${i + 1} 帧需六轴有限值，模型力矩须全部提供或全部省略`);
    }
    last = row.timeS;
    return { timeS: row.timeS, position: row.position, velocity: row.velocity, effort: row.effort, gravity: row.gravity };
  });
  return { samples, frictionSweep };
}

export function parseSamples(text: string): IdentificationSample[] {
  return parseSampleFile(text).samples;
}

export function encodeReport(kind: IdentificationKind, data: Dataset, fits: JointFit[]) {
  return JSON.stringify({
    schema: "rebotarm.identification.v1", kind, source: data.source, frames: data.samples.length,
    friction_sweep: sweepMetadata(data.frictionSweep),
    joints: fits.map((fit, i) => ({
      name: ARM_JOINT_NAMES[i], count: fit.count, rejected: fit.rejected, span: fit.span,
      ...(fit.error ? { error: fit.error } : {
        rmse_nm: fit.rmse,
        ...(kind === "gravity" ? { scale: fit.slope, bias_nm: fit.intercept }
          : { coulomb_nm: fit.intercept, viscous_nm_s_rad: fit.slope }),
      }),
    })),
  }, null, 2);
}

export async function saveIdentificationFile(filename: string, content: string): Promise<boolean> {
  const blob = new Blob([content], { type: "application/json" });
  if (blob.size > MAX_BYTES) throw new Error("导出文件超过 16 MiB");
  if (nativeDesktop()) {
    const localPath = await save({ defaultPath: filename, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!localPath) return false;
    const command = filename.endsWith("-samples.json") ? "save_identification_samples" : "save_diagnostics_snapshot";
    await invoke(command, { localPath, content });
  } else {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  }
  return true;
}

export function sweepOutcome(message: BridgeEnvelope, id: string) {
  if (!id || message.command_id !== id) return;
  if (message.op === "trajectory_command_ack" && message.accepted === false && message.evidence === "not_published") return "failed";
  if (message.op !== "trajectory_task_state" || message.terminal !== true) return;
  const phase = message.task_phase;
  if (phase !== "succeeded" && phase !== "canceled" && phase !== "failed") return;
  const accepted: readonly string[] = trajectoryTerminalEvidence[phase];
  if (accepted.includes(message.evidence ?? "")) return phase;
}

// Deterministic, visibly synthetic data for inspecting the estimator offline.
export function exampleSamples(kind: IdentificationKind): IdentificationSample[] {
  const rows: IdentificationSample[] = [];
  const vector = (f: (axis: number) => number) => ARM_JOINT_NAMES.map((_, j) => f(j));
  if (kind === "gravity") {
    for (let pose = 0; pose < 10; pose++) {
      const q = (pose - 4) / 8;
      const gravity = vector(j => [0, 4, 2, 1, .25, .01][j] * Math.sin(q));
      for (let k = 0; k < 20; k++) rows.push({
        timeS: pose + k / 50, position: vector(() => q), velocity: vector(() => 0), gravity,
        effort: gravity.map((g, j) => 1.04 * g + .025 * j + .008 * Math.cos(pose * 2 + k / 12)),
      });
    }
  } else {
    for (let axis = 0; axis < 6; axis++) {
      for (const v of [.08, -.08, .16, -.16]) {
        for (let k = 0; k < 51; k++) {
          const q = (k - 25) * v / 50;
          rows.push({
            timeS: rows.length / 50, position: vector(j => j === axis ? q : 0),
            velocity: vector(j => j === axis ? v : 0),
            effort: vector(j => j === axis ? Math.sin(q) + Math.sign(v) * (.06 + .012 * j) + v * .18 + .004 * Math.cos(k + v * 20) : 0),
          });
        }
      }
    }
  }
  return rows;
}

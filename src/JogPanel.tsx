import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  axisNames,
  displayScale,
  JOG_ARM_START_RAD_S,
  JOG_SAMPLE_GAP_MS,
  JOG_STABLE_MS,
  jogFinger,
  jogFresh,
  jogStepValue,
  jogTarget,
  jogUnit,
  rotationAxes,
  rotates,
  validJog,
} from "./jogLogic";
import type { JogAxis, JogStep } from "./types";
import { poseRpyDegrees, type TcpTargetPose } from "./tcpPoseInteractionLogic";
import { planTrajectory, TRAJECTORY_FEEDBACK_MAX_AGE_MS, type TrajectoryController } from "./trajectoryLogic";
import type { PositionMotionControls } from "./positionMotionLogic";
import { useWorkspacePreference } from "./workspacePreferences";
import "./jog.css";

type Props = {
  /** Only AI mode requires a usable camera in addition to normal motion gates. */
  aiCameraIssue?: string;
  aiCameraExpiresAt?: number;
  active: boolean;
  motion?: PositionMotionControls;
  pose: TcpTargetPose | null;
  model: Parameters<typeof planTrajectory>[0]["model"] | null;
  tcpLink: string;
  controller: TrajectoryController | null;
  jointState: Parameters<typeof planTrajectory>[0]["jointState"];
  jointAt?: number;
  armSpeed?: number;
  controllerAt?: number;
};

/** Only advancing JointState samples can establish readiness. A render or timeout cannot. */
function useJogStopWindow(enabled: boolean, at: number | undefined, commandId?: string) {
  const samples = useRef({ start: 0, last: -Infinity, count: 0, commandId });
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const windowState = samples.current;
    if (!enabled || at === undefined || !jogFresh(at) || commandId !== windowState.commandId ||
        at < windowState.last || performance.now() - at >= JOG_SAMPLE_GAP_MS) {
      windowState.count = 0;
      windowState.commandId = commandId;
      if (at !== undefined && Number.isFinite(at)) windowState.last = at;
      setReady(false);
      return;
    }
    if (at > windowState.last) {
      if (!windowState.count || at - windowState.last >= JOG_SAMPLE_GAP_MS) {
        windowState.start = at;
        windowState.count = 0;
      }
      windowState.last = at;
      windowState.count++;
    }
    const stable = windowState.count >= 3 && at - windowState.start >= JOG_STABLE_MS;
    setReady(stable);
    if (!stable) return;
    const timer = window.setTimeout(() => {
      windowState.count = 0;
      setReady(false);
    }, Math.ceil(at + JOG_SAMPLE_GAP_MS - performance.now()));
    return () => window.clearTimeout(timer);
  }, [enabled, at, commandId]);
  return enabled && ready;
}
const presets = ["1", "5", "10"];
function useStep(key: string) {
  const [value, setValue] = useWorkspacePreference<string>("jog-" + key, "1");
  const [editing, setEditing] = useState(!presets.includes(value));
  return { value, setValue, editing, setEditing };
}
function StepRow({
  label,
  step,
  disabled,
  rotation = false,
}: {
  label: string;
  step: ReturnType<typeof useStep>;
  disabled: boolean;
  rotation?: boolean;
}) {
  const unit = rotation ? "°" : "mm";
  return (
    <div className="jog-steps" role="group" aria-label={label}>
      <span>
        {label} {unit}
      </span>
      {presets.map((p) => (
        <button
          key={p}
          disabled={disabled}
          aria-pressed={!step.editing && step.value === p}
          onClick={() => {
            step.setValue(p);
            step.setEditing(false);
          }}
        >
          {p}
        </button>
      ))}
      {step.editing ? (
        <input
          aria-label={"自定义" + label}
          inputMode="decimal"
          placeholder={unit}
          autoFocus
          onFocus={(e) => e.target.select()}
          disabled={disabled}
          value={step.value}
          aria-invalid={jogStepValue(step.value, rotation) === null}
          onChange={(e) => step.setValue(e.target.value)}
        />
      ) : (
        <button
          disabled={disabled}
          onClick={() => {
            step.setEditing(true);
            step.setValue("");
          }}
        >
          自定义
        </button>
      )}
    </div>
  );
}
const directions = [
  ["x", 1, "↑ 前", "north"],
  ["x", -1, "↓ 后", "south"],
  ["y", 1, "← 左", "west"],
  ["y", -1, "右 →", "east"],
] as const;
const phaseNames = {
  validating: "校验中",
  planning: "规划中",
  executing: "执行中",
  verifying: "核验中",
  canceling: "取消中",
  stopping: "等待停稳",
  stop_failed: "停止未确认",
  waiting: "等待中",
  paused: "已暂停",
  idle: "就绪",
  succeeded: "完成",
  failed: "失败",
  canceled: "已取消",
};
function timeValue(text: string, max = 2147483647) {
  const n = Number(text);
  return /^(?:[0-9]+[.]?[0-9]*|[.][0-9]+)$/.test(text) && n >= 1e-9 && n <= max ? n : null;
}
export function JogPanel({
  aiCameraIssue,
  aiCameraExpiresAt,
  active,
  motion,
  pose,
  model,
  tcpLink,
  controller,
  jointState,
  jointAt,
  armSpeed,
  controllerAt,
}: Props) {
  const [rotation, setRotation] = useState(false),
    [tool, setTool] = useState(false);
  const [confirmed, setConfirmed] = useState(false),
    [error, setError] = useState("");
  const [planning, setPlanning] = useWorkspacePreference<string>("jog-planning", "5");
  const [armTime, setArmTime] = useWorkspacePreference<string>("jog-arm-time", "5");
  const [jawTime, setJawTime] = useWorkspacePreference<string>("jog-jaw-time", "5");
  const [bounds, setBounds] = useState<string[]>(Array(6).fill(""));
  const [expired, setExpired] = useState(false);
  const tcp = useStep("tcp"),
    spin = useStep("spin"),
    jaw = useStep("finger");
  const ai = aiCameraIssue !== undefined;
  const seconds = [timeValue(planning, 120), timeValue(armTime), timeValue(jawTime)];
  const g = motion?.gripper,
    busy = !!motion?.busy;
  const armed = confirmed && !!motion?.armed;
  const current = motion?.state;
  const running = !!current?.jog && busy && !["succeeded", "failed", "canceled"].includes(current.phase);
  useEffect(() => {
    const remaining =
      Math.min(jointAt ?? 0, controllerAt ?? 0) + TRAJECTORY_FEEDBACK_MAX_AGE_MS - performance.now();
    setExpired(remaining <= 0);
    if (remaining > 0) {
      const timer = window.setTimeout(() => setExpired(true), Math.ceil(remaining));
      return () => window.clearTimeout(timer);
    }
  }, [jointAt, controllerAt]);
  // A temporary start-speed veto cannot mask another reason to revoke confirmation.
  const settling = ai && motion?.armSettling === true;
  function safetyBlock() {
    if (aiCameraIssue) return aiCameraIssue;
    if (ai && aiCameraExpiresAt !== undefined && performance.now() >= aiCameraExpiresAt) return "腕部相机画面已过期";
    return !active
      ? "请先加载机械臂模型"
      : !motion
        ? "等待运动控制"
        : (!settling && motion.reason) ||
          motion.jogReason ||
          (ai && !Number.isFinite(armSpeed) ? "等待有效的六轴位置和速度反馈" : "") ||
          (!motion.executeJog
            ? "请更新 Bridge"
            : !controller?.jointNames?.length
              ? "等待轨迹控制器反馈"
              : !jogFresh(jointAt) || !jogFresh(controllerAt) || expired
                ? "关节或控制器反馈已过期"
                : controller.readinessError || "");
  }
  const fault = safetyBlock();
  const stable = useJogStopWindow(
    ai && !busy && !fault && !settling && armSpeed !== undefined && armSpeed <= JOG_ARM_START_RAD_S,
    jointAt, current?.commandId,
  );
  const waiting = ai && !busy && !fault && !stable;
  function unavailable() {
    const gap = ai && jointAt !== undefined && performance.now() - jointAt >= JOG_SAMPLE_GAP_MS;
    return safetyBlock() || (waiting || gap ? "等待机械臂停稳 · 暂停点动" : motion?.reason || "");
  }
  const block = unavailable();
  const resetArming = !active || !motion?.armed || (!busy && !!fault) || !!aiCameraIssue;
  const setArmed = motion?.setArmed;
  useEffect(() => {
    if (resetArming) {
      setConfirmed(false);
      if (ai && confirmed) setArmed?.(false);
    }
  }, [resetArming, ai, confirmed, setArmed]);
  // Bound the acknowledgement across short idle transients, never across prolonged motion.
  useEffect(() => {
    if (!armed || !waiting) return;
    const timer = window.setTimeout(() => {
      setConfirmed(false);
      setArmed?.(false);
    }, TRAJECTORY_FEEDBACK_MAX_AGE_MS);
    return () => window.clearTimeout(timer);
  }, [armed, waiting, setArmed]);
  useEffect(() => {
    if (!running || (!active && !ai)) return;
    const stop = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.repeat) void motion?.cancel("user");
    };
    window.addEventListener("keydown", stop);
    return () => window.removeEventListener("keydown", stop);
  }, [active, ai, running, motion?.cancel]);
  const armBlock = motion?.tcpPoseReason || (!pose || !model ? "缺少 TCP 位姿" : "");
  const gripBlock =
    motion?.jointTargetsReason ||
    (!g?.available || !g.fresh || !Number.isFinite(g.position) ? g?.message || "等待夹爪实测反馈" : "");
  const translation = jogStepValue(tcp.value), angle = jogStepValue(spin.value, true),
    finger = jogStepValue(jaw.value);
  const amountFor = (axis: JogAxis) => axis === "gripper" ? finger : rotates(axis) ? angle : translation;
  function send(axis: JogAxis, sign: number) {
    const grip = axis === "gripper",
      value = amountFor(axis),
      duration = seconds[grip ? 2 : 1];
    if (
      !armed ||
      busy ||
      unavailable() ||
      !value ||
      !seconds[0] ||
      !duration ||
      !motion?.executeJog ||
      (grip ? gripBlock : armBlock)
    )
      return;
    const jog: JogStep = {
      axis,
      frame: tool && !grip ? "tool" : "base",
      delta: (sign * value) / displayScale(axis),
      planning_time_s: seconds[0],
    };
    try {
      if (!validJog(jog)) throw new Error("点动参数无效");
      setError("");
      if (grip) {
        if (!g || g.position === undefined) return;
        const goal = jogFinger(g.position, jog.delta, g.lower, g.upper);
        void motion.executeJog(jog, duration, goal);
        return;
      }
      if (!pose || !model || !controller) return;
      const target = jogTarget(pose, jog, bounds);
      const result = planTrajectory({
        model,
        tcpLink,
        jointState,
        controllerJointNames: controller.jointNames,
        target: target.position,
        targetQuaternion: target.orientation,
      });
      if (
        result.error ||
        !result.plan ||
        !Number.isFinite(result.plan.orientationError) ||
        result.plan.orientationError! > 0.02 ||
        !Number.isFinite(result.plan.positionError) ||
        result.plan.positionError > 0.005
      )
        throw new Error(result.error || "IK 未收敛");
      if (unavailable()) throw new Error("反馈过期，请重试");
      void motion.executeJog(jog, duration, { ...target, frame_id: model.rootLink, tcp_link: tcpLink });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setError(why);
      motion.recordLog("jog", why, "warn");
    }
  }
  function key(axis: JogAxis, sign: number, label: string, style = "") {
    const grip = axis === "gripper",
      v = amountFor(axis);
    const suffix = (sign > 0 ? "+" : "−") + (v ?? "—") + " " + jogUnit(axis);
    const disabled =
      !armed ||
      busy ||
      !!block ||
      !seconds[0] ||
      !v ||
      (grip ? !seconds[2] || !!gripBlock : !seconds[1] || !!armBlock);
    const selected = running && current.jog?.axis === axis && Math.sign(current.jog.delta) === sign;
    return (
      <button
        type="button"
        key={axis + sign}
        disabled={disabled}
        className={style + (selected ? " moving" : "")}
        aria-label={label + " " + axisNames[axis] + " " + suffix}
        onClick={(e) => {
          if (e.detail < 2) send(axis, sign);
        }}
      >
        <span>
          {label}
          <b>{grip ? suffix : axisNames[axis] + (sign > 0 ? "+" : "−")}</b>
        </span>
      </button>
    );
  }
  function readout(turn: boolean) {
    const values = pose && !(ai && expired) ? (turn ? poseRpyDegrees(pose) : pose.position.map(v => v * 1000)) : null;
    return <div className="jog-values" aria-label={ai ? (turn ? "基座实测姿态" : "基座实测位置") : "基座实测位姿"}
      title="实测值始终相对基座，选择工具坐标时仅改变点动方向">
      {(turn ? ["R", "P", "Y"] : ["X", "Y", "Z"]).map((a, i) =>
        <span key={a}>{a} <b>{values?.[i].toFixed(2) ?? "—"}{turn ? "°" : ""}</b></span>)}
    </div>;
  }
  const problem =
    block ||
    error ||
    (!seconds[0]
      ? "规划上限应大于 0 且不超过 120 秒"
      : !seconds[1] || !seconds[2]
        ? "运动时长须为有效正数"
        : !finger || (ai ? !translation || !angle : !(rotation ? angle : translation))
          ? "步长须为正数，最多两位小数，旋转小于 180°"
          : armBlock || gripBlock);
  const timing = [
    ["规划上限", planning, setPlanning],
    ["TCP 时长", armTime, setArmTime],
    ["夹爪时长", jawTime, setJawTime],
  ] as const;
  return (
    <section
      className={ai ? "jog ai-jog" : "jog"}
      aria-label="快速点动操作"
      onKeyDown={(e) => {
        if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
      }}
      onClickCapture={() => setError("")}
      onChangeCapture={() => setError("")}
    >
      <div className="jog-scroll">
        <div className="jog-tabs">
          {ai ? <strong>快速点动 <small>读数相对基座</small></strong> : <>
          <button
            aria-pressed={!rotation}
            disabled={busy}
            onClick={() => {
              setRotation(false);
              setError("");
            }}
          >
            平移
          </button>
          <button
            aria-pressed={rotation}
            disabled={busy}
            onClick={() => {
              setRotation(true);
              setError("");
            }}
          >
            旋转
          </button>
          </>}
          <select
            aria-label="点动坐标系"
            disabled={busy}
            value={tool ? "tool" : "base"}
            onChange={(e) => {
              if (ai && armed) { setConfirmed(false); motion?.setArmed(false); }
              setTool(e.target.value === "tool");
            }}
          >
            <option value="base">基座 XYZ</option>
            <option value="tool">工具 XYZ</option>
          </select>
        </div>
        {!ai && <>
          {readout(rotation)}
          <StepRow label={rotation ? "旋转步长" : "TCP 步长"} step={rotation ? spin : tcp} rotation={rotation} disabled={busy} />
        </>}
        <label className="jog-enable">
          <input
            type="checkbox"
            checked={armed}
            disabled={!armed && (!!block || busy)}
            onChange={(e) => {
              const checked = e.target.checked;
              setConfirmed(checked);
              motion?.setArmed(checked);
              if (!checked && running) void motion?.cancel();
            }}
          />
          已确认工具区安全，开启运动
        </label>
        {ai && <>
          <StepRow label="TCP 平移" step={tcp} disabled={busy} />
          {readout(false)}
        </>}
        {(ai || !rotation) && (
          <div className="jog-pad">
            <div className="jog-dial">
              {directions.map(([a, s, label, style]) => key(a, s, label, style))}
              <div className="jog-center">
                {translation ?? "—"}
                <small>mm</small>
              </div>
            </div>
            <div className="jog-z">
              {key("z", 1, "↑ 上")}
              {key("z", -1, "↓ 下")}
            </div>
          </div>
        )}
        {ai && <>
          <StepRow label="TCP 旋转" step={spin} rotation disabled={busy} />
          {readout(true)}
        </>}
        {(ai || rotation) && <div className="jog-turn">
          {rotationAxes.map((axis, i) => (
            <div key={axis}>
              {key(axis, -1, "↷")}
              {!ai && <span>{axisNames[axis]} · {"XYZ"[i]}</span>}
              {key(axis, 1, "↶")}
            </div>
          ))}
        </div>}
        <div className="jog-caption">
          <span>夹爪 · 单指行程</span>
          <b>{g?.fresh && g.position !== undefined ? (g.position * 1000).toFixed(2) : "—"} mm</b>
        </div>
        <StepRow label="夹爪步长" step={jaw} disabled={busy} />
        <div className="jog-grip">
          {key("gripper", 1, "张开")}
          {key("gripper", -1, "闭合")}
        </div>
        <details className="jog-settings">
          <summary>
            时间与目标范围 · 规划 {planning} / TCP {armTime} / 夹爪 {jawTime} s
          </summary>
          <div className="jog-time">
            {timing.map(([label, v, set], i) => (
              <label key={label}>
                {label} (s)
                <input
                  disabled={busy}
                  inputMode="decimal"
                  aria-invalid={!seconds[i]}
                  value={v}
                  onChange={(e) => set(e.target.value)}
                />
              </label>
            ))}
          </div>
          <div>基座目标范围 mm · 留空不限，仅检查终点</div>
          {["X", "Y", "Z"].map((name, i) => (
            <div key={name} className="jog-bound">
              {name}
              {["最小", "最大"].map((s, j) => (
                <input
                  key={s}
                  aria-label={name + s}
                  placeholder={s}
                  inputMode="decimal"
                  value={bounds[i * 2 + j]}
                  disabled={busy}
                  onChange={(e) => setBounds(bounds.map((v, k) => (k === i * 2 + j ? e.target.value : v)))}
                />
              ))}
            </div>
          ))}
        </details>
      </div>
      <div className="jog-foot">
        <span role="status">
          {running
            ? phaseNames[current.phase] + " · " + current.label
            : busy
              ? "已有运动任务"
              : problem ||
                (!armed
                  ? "运动已锁定"
                  : current?.jog
                    ? phaseNames[current.phase] + " · " + current.label
                    : "单击一步 · 不连发")}
        </span>
        <button className="jog-stop" disabled={!running} onClick={() => void motion?.cancel("user")}>
          ■ 停止点动
        </button>
      </div>
    </section>
  );
}

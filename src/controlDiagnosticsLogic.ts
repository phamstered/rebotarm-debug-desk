import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { openTerminal, terminalPublish, terminalSession } from "./terminalLogLogic";
import type { ArmModeStatus, ConnectionProfile, RosControlStatus } from "./types";
import type { StatusCardModel } from "./statusLogic";

/** User-requested diagnostics; snapshots never authorize a motor command. */
export function useControlDiagnostics(profile: ConnectionProfile, connected: boolean,
  cards: StatusCardModel[], checkProcesses?: () => Promise<ArmModeStatus>, checkControllers?: () => Promise<RosControlStatus>) {
  const scope = JSON.stringify([profile, connected]);
  const latest = useRef(scope); latest.current = scope;
  const generation = useRef(0), pending = useRef(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    generation.current++; pending.current = false; setChecking(false);
    return () => { generation.current++; };
  }, [scope]);
  async function check() {
    if (!connected || pending.current) return;
    pending.current = true; setChecking(true);
    const ticket = generation.current, session = terminalSession();
    const current = () => ticket === generation.current && scope === latest.current;
    const checkedAt = new Date().toLocaleTimeString();
    openTerminal("Controller");
    try {
      try {
        const arm = await (checkProcesses ? checkProcesses() : invoke<ArmModeStatus>("probe_arm_mode", {profile}));
        if (!current()) return;
        terminalPublish({source:"Controller", level:"info", message:`手动进程检查 ${checkedAt} · Teleop=${arm.teleopRunning} · Trajectory=${arm.trajectoryRunning} · 示教=${arm.teachingRunning}`}, session);
      } catch (reason) {
        if (!current()) return;
        terminalPublish({source:"Controller", level:"error", message:`手动进程检查失败：${String(reason)}`}, session);
      }
      for (const card of cards.filter(c => ["ros2-control", "ros-ready", "trajectory", "teleop", "teaching", "vla"].includes(c.id))) {
        terminalPublish({source:"Controller", level:card.failureReason ? "warn" : "info",
          message:`手动查看最近共享观测 ${checkedAt} · ${card.title} · ${card.summary}\n${card.rows.map(row=>`${row.label}: ${row.value}`).join("\n")}\n${[card.failureReason,card.warning,card.detail].filter(Boolean).join("\n")}`}, session);
      }
      if (checkControllers) {
        try {
          const status = await checkControllers();
          if (!current()) return;
          terminalPublish({source:"Controller", level:status.fresh && status.available ? "info" : "warn",
            message:`手动 Controller 检查 ${checkedAt} · ${status.manager} · ${status.available && status.fresh ? "在线" : "状态待核验"}\n${status.controllers.map(c=>`${c.name} · ${c.state}`).join("\n")}\n${status.message}`}, session);
        } catch (reason) {
          if (!current()) return;
          terminalPublish({source:"Controller", level:"error", message:`手动 Controller 检查失败：${String(reason)}`}, session);
        }
      }
    } finally {
      if (current()) { pending.current = false; setChecking(false); }
    }
  }
  return { checking, check };
}

import { describe, expect, it } from "vitest";
import { defaultProfile } from "./types";
import {
  activeControllers,
  buildClockSyncCard,
  buildHardwareStickyAlert,
  buildStatusCards,
  buildStatusQuickActions,
  buildUsbCard,
  faultFailureReason,
  formatFaultCode,
  formatHardwareMode,
  formatHz,
  formatLastCommandSequence,
  FAULT_11_HARD_FAIL_COPY,
  HOLD_GRAVITY_HINT,
  fault11StartBlockReason,
  groupStatusZones,
  isFault11Latched,
  isHardwareHold,
  resolveActiveControlMode,
  VLA_ONE_CLICK_RISK_WARNING,
} from "./statusLogic";

const baseCardInput = {
  stage: "connected",
  sshOk: true,
  bridgeUp: true,
  localPort: 18765,
  remotePort: 8765,
  profile: { ...defaultProfile, host: "jetson", name: "jetson", rosDomainId: 0 },
  hello: { bridgeVersion: "0.1.0", bridgeBuildId: "abc", rosDistro: "humble" },
  agentStatus: {
    loadState: "loaded",
    activeState: "active",
    subState: "running",
    result: "success",
    mainPid: 42,
    unitFileState: "enabled",
    description: "micro-ROS agent",
  },
  agentError: "",
  agentChecked: true,
  hardwareStatus: { mode: 1, mode_name: "TRACK", fault_code: 0, last_command_sequence: 17 },
  jointState: { name: ["j1"], position: [0] },
  jointStateSample: { data: {}, count: 10, firstAt: 0, lastAt: 1000, hz: 9.5 },
  jointStateTopic: "/stm32/joint_states",
  rosControl: {
    manager: "/controller_manager",
    fresh: true, available: true,
    controllers: [{ name: "joint_trajectory_controller", typeName: "t", state: "active" }],
    message: "",
  },
  lastKnownDomainId: 0,
  usbProbe: {
    mcuPresent: true,
    mcuVidPid: "0483:5740",
    serialPath: "/dev/serial/by-id/usb-STM",
    realsensePresent: true,
    realsenseLines: ["8086:0b3a"],
    rawLsusb: "0483:5740",
  },
  usbChecked: true,
  armMode: {
    mode: "teleop" as const,
    teleopRunning: true,
    trajectoryRunning: false,
    realsenseRunning: false,
    teleopPid: 99,
    trajectoryPid: 0,
    realsensePid: 0,
    teleopOwnsRos2Control: true,
    trajectoryOwnsRos2Control: false,
    message: "ok",
  },
};

describe("statusLogic", () => {
  it("formats hz, fault, and mode helpers", () => {
    expect(formatHz(undefined)).toBe("—");
    expect(formatHz(0)).toBe("—");
    expect(formatHz(12.34)).toBe("12.3 Hz");
    expect(formatFaultCode(0)).toBe("0 · NONE");
    expect(formatFaultCode(6)).toContain("FEEDBACK_TIMEOUT");
    expect(faultFailureReason(6)).toContain("超时");
    expect(faultFailureReason(0)).toBeUndefined();
    expect(formatHardwareMode(null)).toBe("—");
    expect(formatHardwareMode({ mode: 0 })).toBe("HOLD");
    expect(formatHardwareMode({ mode: 1, mode_name: "TRACK" })).toBe("TRACK");
    expect(faultFailureReason(11)).toContain("需先安全回零/托住，再重启 STM32");
    expect(isHardwareHold({ mode: 0, fault_code: 0 })).toBe(true);
    expect(isHardwareHold({ mode: 1, mode_name: "HOLD", fault_code: 0 })).toBe(true);
    expect(isHardwareHold({ mode: 1, mode_name: "TRACK", fault_code: 0 })).toBe(false);
    expect(formatLastCommandSequence({ last_command_sequence: 17 })).toBe("17");
    expect(formatLastCommandSequence(null)).toBe("—");
  });

  it("lists active controllers", () => {
    expect(activeControllers(null)).toEqual([]);
    expect(activeControllers({
      manager: "/controller_manager",
      fresh: true, available: true,
      controllers: [
        { name: "a", typeName: "t", state: "active" },
        { name: "b", typeName: "t", state: "inactive" },
      ],
      message: "",
    })).toEqual(["a"]);
  });

  it("builds MCU-only USB card in hardware zone (no RealSense USB row)", () => {
    const missing = buildUsbCard({ sshOk: true, usbProbe: {
      mcuPresent: false,
      mcuVidPid: "",
      realsensePresent: false,
      realsenseLines: [],
      rawLsusb: "",
    }, usbChecked: true });
    expect(missing.tone).toBe("fail");
    expect(missing.title).toContain("USB CDC");
    expect(missing.failureReason).toContain("0483:5740");
    expect(missing.rows.some((row) => row.label.includes("RealSense"))).toBe(false);
    expect(missing.actions?.[0]).toMatchObject({ id: "usb-refresh", kind: "refresh" });

    const ok = buildUsbCard({
      sshOk: true,
      usbChecked: true,
      usbProbe: {
        mcuPresent: true,
        mcuVidPid: "0483:5740",
        serialPath: "/dev/ttyACM0",
        realsensePresent: true,
        realsenseLines: ["Bus 001 Device 004: ID 8086:0b3a"],
        rawLsusb: "0483:5740",
      },
    });
    expect(ok.tone).toBe("ok");
    expect(ok.detail).toContain("0483:5740");
    expect(ok.detail).toContain("/dev/ttyACM0");
    expect(ok.rows.some((row) => row.label.includes("RealSense"))).toBe(false);
  });

  it("groups cards into three zones with sensors under hardware health", () => {
    const cards = buildStatusCards(baseCardInput);
    expect(cards.map((card) => card.id)).toEqual([
      "ssh",
      "bridge",
      "agent",
      "hardware",
      "ros-ready",
      "ros2-control",
      "usb",
      "teleop",
      "trajectory",
      "teaching",
      "vla",
      "realsense",
    ]);
    expect(cards.find((card) => card.id === "dds")).toBeUndefined();
    expect(cards.find((card) => card.id === "systemd")).toBeUndefined();

    const zones = groupStatusZones(cards);
    expect(zones.map((zone) => zone.id)).toEqual(["connection", "hardware", "control"]);
    expect(zones.find((zone) => zone.id === "hardware")?.primary).toBe(true);
    expect(zones.find((zone) => zone.id === "hardware")?.cards.map((card) => card.id)).toEqual([
      "usb",
      "hardware",
      "realsense",
    ]);
    expect(zones.find((zone) => zone.id === "connection")?.cards.map((card) => card.id)).toEqual([
      "ssh",
      "bridge",
      "agent",
    ]);
    expect(zones.find((zone) => zone.id === "control")?.cards.map((card) => card.id)).toEqual(["ros2-control", "ros-ready", "teleop", "trajectory", "vla", "teaching"]);

    const hardware = cards.find((card) => card.id === "hardware")!;
    expect(hardware.detail).toContain("无故障");
    expect(hardware.tone).toBe("ok");
    expect(hardware.rows.find((row) => row.label === "last_command_sequence")?.value).toBe("17");

    const bridge = cards.find((card) => card.id === "bridge")!;
    expect(bridge.rows.some((row) => row.label === "DDS Domain")).toBe(true);
    expect(bridge.rows.some((row) => row.label === "最近部署")).toBe(false);

    const agent = cards.find((card) => card.id === "agent")!;
    expect(agent.rows.some((row) => row.label.includes("systemd"))).toBe(true);
    expect(agent.rows.some((row) => row.label.includes("XRCE"))).toBe(false);
    expect(agent.actions?.[0]?.id).toBe("agent-restart");

    expect(cards.find((card) => card.id === "teleop")?.actions).toBeUndefined();
    expect(cards.find((card) => card.id === "trajectory")?.actions).toBeUndefined();
    expect(cards.find((card) => card.id === "vla")?.actions).toBeUndefined();
    expect(cards.find((card) => card.id === "usb")?.summary).toContain("0483:5740");
    expect(cards.find((card) => card.id === "ros-ready")?.summary).toContain("冒烟");
  });

  it("keeps idle control modes on idle tone and resolves active mode", () => {
    const cards = buildStatusCards({
      ...baseCardInput,
      armMode: {
        ...baseCardInput.armMode,
        mode: "idle",
        teleopRunning: false,
        teleopPid: 0,
        teleopOwnsRos2Control: false,
      },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [{ name: "vla_position_controller", typeName: "t", state: "inactive" }],
        message: "",
      },
    });
    expect(cards.find((card) => card.id === "teleop")?.tone).toBe("idle");
    expect(cards.find((card) => card.id === "trajectory")?.tone).toBe("idle");
    expect(cards.find((card) => card.id === "vla")?.tone).toBe("idle");
    // list_controllers available but no position controller active → ignore script PID flags (#106)
    expect(resolveActiveControlMode({
      armMode: baseCardInput.armMode,
      rosControl: baseCardInput.rosControl,
    })).toBeNull();
    expect(resolveActiveControlMode({
      armMode: { ...baseCardInput.armMode, teleopRunning: false },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [{ name: "vla_position_controller", typeName: "t", state: "active" }],
        message: "",
      },
    })).toBe("vla");
  });

  it("prefers list_controllers position controller over script PID flags for strip selection", () => {
    const teleopCtrl = {
      manager: "/controller_manager",
      fresh: true, available: true,
      controllers: [
        { name: "arm_teleop_controller", typeName: "t", state: "active" },
        { name: "gravity_compensation_controller", typeName: "t", state: "active" },
      ],
      message: "",
    };
    expect(resolveActiveControlMode({
      armMode: { ...baseCardInput.armMode, teleopRunning: false, trajectoryRunning: true },
      rosControl: teleopCtrl,
    })).toBe("teleop");

    expect(resolveActiveControlMode({
      armMode: { ...baseCardInput.armMode, teleopRunning: true, trajectoryRunning: false },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "arm_trajectory_controller", typeName: "t", state: "active" },
          { name: "arm_teleop_controller", typeName: "t", state: "inactive" },
        ],
        message: "",
      },
    })).toBe("trajectory");

    // Script PID flags cannot confirm active mode when the registry snapshot is unavailable.
    expect(resolveActiveControlMode({
      armMode: { ...baseCardInput.armMode, teleopRunning: true },
      rosControl: { manager: "/controller_manager", available: false, controllers: [], message: "offline" },
    })).toBeNull();
    expect(resolveActiveControlMode({
      armMode: { ...baseCardInput.armMode, teleopRunning: false, trajectoryRunning: true },
      rosControl: null,
    })).toBeNull();
  });

  it("shows real controller names and Gravity row on all three mode details", () => {
    const teleopCards = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "teleop", teleopRunning: true, teleopPid: 99 },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "arm_teleop_controller", typeName: "t", state: "active" },
          { name: "gravity_compensation_controller", typeName: "t", state: "inactive" },
        ],
        message: "",
      },
    });
    const teleop = teleopCards.find((card) => card.id === "teleop")!;
    expect(teleop.rows.find((row) => row.label === "控制器")?.value).toBe("arm_teleop_controller");
    expect(teleop.rows.find((row) => row.label === "Gravity")?.tone).toBe("warn");
    expect(teleop.warning).toContain("gravity_compensation_controller");

    const trajCards = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "trajectory", teleopRunning: false, teleopPid: 0, trajectoryRunning: true, trajectoryPid: 55 },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "arm_trajectory_controller", typeName: "t", state: "active" },
          { name: "gravity_compensation_controller", typeName: "t", state: "active" },
        ],
        message: "",
      },
    });
    const traj = trajCards.find((card) => card.id === "trajectory")!;
    expect(traj.rows.find((row) => row.label === "控制器")?.value).toBe("arm_trajectory_controller");
    expect(traj.rows.find((row) => row.label === "Gravity")?.value).toContain("active");
    expect(traj.rows.find((row) => row.label === "Gravity")?.tone).toBe("ok");
    expect(traj.warning).toBeUndefined();

    const vlaCards = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "idle", teleopRunning: false, teleopPid: 0 },
      hardwareStatus: { mode: 1, mode_name: "TRACK", fault_code: 0 },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "vla_position_controller", typeName: "t", state: "active" },
          { name: "gravity_compensation_controller", typeName: "t", state: "inactive" },
        ],
        message: "",
      },
    });
    const vla = vlaCards.find((card) => card.id === "vla")!;
    expect(vla.rows.find((row) => row.label === "Gravity")?.tone).toBe("warn");
    expect(vla.warning).toContain("gravity_compensation_controller");
    expect(vla.tone).toBe("warn");
  });

  it("builds sticky alerts for HOLD / fault / fault 11", () => {
    expect(buildHardwareStickyAlert(null)).toBeNull();
    expect(buildHardwareStickyAlert({ mode: 1, mode_name: "TRACK", fault_code: 0 })).toBeNull();
    expect(buildHardwareStickyAlert({ mode: 0, mode_name: "HOLD", fault_code: 0 })).toMatchObject({
      kind: "hold",
      tone: "warn",
      message: HOLD_GRAVITY_HINT,
    });
    expect(buildHardwareStickyAlert({ mode: 0, mode_name: "HOLD", fault_code: 6 })).toMatchObject({
      kind: "fault",
      tone: "fail",
    });
    expect(buildHardwareStickyAlert({ mode: 0, mode_name: "HOLD", fault_code: 11 })).toMatchObject({
      kind: "fault11",
      tone: "fail",
      message: FAULT_11_HARD_FAIL_COPY,
    });
  });

  it("gates quick actions until ROS-ready and folds DDS warn into Bridge", () => {
    const cards = buildStatusCards({
      stage: "connected",
      sshOk: true,
      bridgeUp: true,
      localPort: null,
      remotePort: 8765,
      profile: { ...defaultProfile, rosDomainId: 7 },
      hello: null,
      agentStatus: null,
      agentError: "",
      agentChecked: false,
      hardwareStatus: { fault_code: 6, mode: 0, mode_name: "HOLD" },
      jointState: null,
      jointStateSample: undefined,
      jointStateTopic: "/stm32/joint_states",
      rosControl: null,
      lastKnownDomainId: 0,
      usbChecked: true,
      usbProbe: { mcuPresent: false, mcuVidPid: "", realsensePresent: false, realsenseLines: [], rawLsusb: "" },
    });
    expect(cards.find((card) => card.id === "bridge")?.tone).toBe("warn");
    expect(cards.find((card) => card.id === "ros-ready")?.tone).toBe("warn");
    expect(cards.find((card) => card.id === "teleop")?.actions).toBeUndefined();
    expect(cards.find((card) => card.id === "hardware")?.failureReason).toContain("超时");
    expect(cards.find((card) => card.id === "agent")?.actions?.[0]?.disabled).toBe(false);

    const quick = buildStatusQuickActions({ sshOk: true, rosReady: false });
    expect(quick.find((item) => item.id === "teleop")?.disabled).toBe(true);
    expect(buildStatusQuickActions({ sshOk: true, rosReady: true }).find((item) => item.id === "teleop")?.disabled).toBe(false);
  });

  it("marks VLA TRACK latch and keeps risk warning only when idle", () => {
    const inactive = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "idle", teleopRunning: false, teleopPid: 0, teleopOwnsRos2Control: false },
      hardwareStatus: null,
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "vla_position_controller", typeName: "microros_stm32h723_bridge/VlaPositionController", state: "inactive" },
          { name: "gravity_compensation_controller", typeName: "t", state: "active" },
          { name: "arm_teleop_controller", typeName: "t", state: "active" },
        ],
        message: "",
      },
    });
    const vla = inactive.find((card) => card.id === "vla")!;
    expect(vla.tone).toBe("idle");
    expect(vla.actions).toBeUndefined();
    expect(vla.warning).toBe(VLA_ONE_CLICK_RISK_WARNING);

    const activeTrack = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "idle", teleopRunning: false, teleopPid: 0, teleopOwnsRos2Control: false },
      hardwareStatus: { mode: 1, mode_name: "TRACK", fault_code: 0 },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "vla_position_controller", typeName: "t", state: "active" },
          { name: "gravity_compensation_controller", typeName: "t", state: "active" },
        ],
        message: "",
      },
      vlaChunkSample: { data: {}, count: 20, firstAt: 0, lastAt: 1000, hz: 10 },
    });
    const running = activeTrack.find((card) => card.id === "vla")!;
    expect(running.tone).toBe("ok");
    expect(running.summary).toContain("TRACK");
    expect(running.rows.find((row) => row.label === "固件闩锁")?.value).toBe("TRACK");
    expect(running.warning).toBeUndefined();

    const activeHold = buildStatusCards({
      ...baseCardInput,
      armMode: { ...baseCardInput.armMode, mode: "idle", teleopRunning: false, teleopPid: 0, teleopOwnsRos2Control: false },
      hardwareStatus: { mode: 0, mode_name: "HOLD", fault_code: 0 },
      rosControl: {
        manager: "/controller_manager",
        fresh: true, available: true,
        controllers: [
          { name: "vla_position_controller", typeName: "t", state: "active" },
          { name: "gravity_compensation_controller", typeName: "t", state: "active" },
        ],
        message: "",
      },
    });
    const holdLatch = activeHold.find((card) => card.id === "vla")!;
    expect(holdLatch.tone).toBe("warn");
    expect(holdLatch.rows.find((row) => row.label === "固件闩锁")?.value).toContain("HOLD");

    const quick = buildStatusQuickActions({ sshOk: true, rosReady: true, vlaActive: true });
    expect(quick.find((item) => item.id === "vla")?.disabled).toBe(false);
    expect(quick.find((item) => item.id === "teleop")?.disabled).toBe(false);
    expect(quick.find((item) => item.id === "stop")?.label).toBe("停止");
  });

  it("uses caution tone for HOLD with fault_code 0 and keeps TRACK ok", () => {
    const hold = buildStatusCards({
      ...baseCardInput,
      hardwareStatus: { mode: 0, mode_name: "HOLD", fault_code: 0 },
      rosControl: null,
    }).find((card) => card.id === "hardware")!;
    expect(hold.tone).toBe("warn");
    expect(hold.detail).toContain(HOLD_GRAVITY_HINT);
    expect(hold.warning).toBe(HOLD_GRAVITY_HINT);
    expect(hold.warning).toMatch(/重力补偿.*未确认.*下垂/);
    expect(hold.failureReason).toBeUndefined();

    const track = buildStatusCards({
      ...baseCardInput,
      hardwareStatus: { mode: 1, mode_name: "TRACK", fault_code: 0 },
      jointState: null,
      jointStateSample: undefined,
      rosControl: null,
    }).find((card) => card.id === "hardware")!;
    expect(track.tone).toBe("ok");
    expect(track.warning).toBeUndefined();
    expect(track.detail).toContain("无故障");
  });

  it("disables Teleop/Trajectory/VLA starts on fault_code 11 via quick actions", () => {
    expect(isFault11Latched({ fault_code: 11 })).toBe(true);
    expect(fault11StartBlockReason({ fault_code: 11 })).toBe(FAULT_11_HARD_FAIL_COPY);
    expect(fault11StartBlockReason({ fault_code: 0 })).toBeUndefined();

    const quick = buildStatusQuickActions({
      sshOk: true,
      rosReady: true,
      hardwareStatus: { fault_code: 11 },
    });
    expect(quick.find((item) => item.id === "teleop")?.disabled).toBe(true);
    expect(quick.find((item) => item.id === "vla")?.disabledReason).toBe(FAULT_11_HARD_FAIL_COPY);
    expect(quick.find((item) => item.id === "stop")?.disabled).toBe(false);
    expect(quick.find((item) => item.id === "teleop")?.label).toBe("Teleop");
  });
});


describe("status tab summaries", () => {
  it("keeps faults above warnings and updates unselected zones", async () => {
    const { summarizeStatusZone, statusZoneForCard } = await import("./statusLogic");
    const card = (tone: import("./statusLogic").StatusTone) => ({ id: tone, title: tone, tone, summary: "", rows: [] });
    expect(summarizeStatusZone([card("ok"), card("warn"), card("fail")])).toMatchObject({ tone: "fail", label: "异常" });
    expect(summarizeStatusZone([card("warn"), card("unknown")]).tone).toBe("warn");
    expect(summarizeStatusZone([card("ok"), card("unknown")]).tone).toBe("unknown");
    expect(summarizeStatusZone([card("ok"), card("idle")]).tone).toBe("ok");
    expect(summarizeStatusZone([card("idle")]).tone).toBe("idle");
    expect(summarizeStatusZone([]).tone).toBe("unknown");
    expect(statusZoneForCard("hardware")).toBe("hardware");
    expect(statusZoneForCard("realsense")).toBe("hardware");
    expect(statusZoneForCard(null)).toBeUndefined();
  });
});

describe("clock synchronization health card", () => {
  it.each([
    ["synchronized", "ok"], ["unsynchronized", "fail"], ["stale", "warn"],
    ["waiting", "unknown"], ["unsupported", "unknown"], ["disconnected", "idle"],
  ] as const)("maps %s to %s and includes it in hardware aggregation", (state, tone) => {
    const value = { supported: true, state, message: "诊断原因", source_topic: "", generation: 0 };
    const card = buildClockSyncCard(value);
    expect(card.tone).toBe(tone);
    expect(card.rows.find(row => row.label === "相对 Jetson")?.value).toBe("—");
    expect(groupStatusZones(buildStatusCards({ ...baseCardInput, clockSync: value }))
      .find(zone => zone.id === "hardware")?.cards).toContainEqual(card);
  });
  it("preserves offset direction and firmware diagnostics", () => {
    const card = buildClockSyncCard({ supported: true, state: "synchronized", message: "正常", source_topic: "/stm32/joint_states", generation: 2, source_offset_ms: 4.2, feedback_age_ms: 5,
      firmware: { supported: true, synchronized: true, sync_age_ms: 120 } });
    expect(card.rows).toEqual(expect.arrayContaining([
      { label: "相对 Jetson", value: "超前 4.2 ms" },
      { label: "固件同步", value: "已同步" },
      { label: "距成功同步", value: "120 ms" },
    ]));
  });
  it("does not confirm stale active rows or running process flags as an active mode",()=>{
    const rosControl={...baseCardInput.rosControl,available:false,fresh:false,controllers:[{name:"arm_trajectory_controller",typeName:"test",state:"active"}],queryState:"stale" as const};
    expect(resolveActiveControlMode({armMode:{...baseCardInput.armMode,trajectoryRunning:true},rosControl})).toBeNull();
    expect(activeControllers(rosControl)).toEqual([]);
    const cards=buildStatusCards({...baseCardInput,rosControl,armMode:{...baseCardInput.armMode,trajectoryRunning:true}});
    for(const id of ["teleop","trajectory"]){expect(cards.find(c=>c.id===id)?.summary).toBe("待确认");expect(cards.find(c=>c.id===id)?.rows.find(r=>r.label==="状态")?.value).toBe("待确认");}
    expect(cards.find(c=>c.id==="vla")?.summary).not.toBe("未运行");
    expect(cards.find(c=>c.id==="ros2-control")?.summary).toBe("已过期");
  });

});


it("never infers MIT from absent or expired managed POS_VEL feedback", () => {
  const actual = { discovered: true, managed: true, ready: false, active: true, fresh: false,
    drive_mode: "POS_VEL" as const, motion_inhibited: false, hold_for_switch: false, message: "" };
  const card = (trajectoryDrive: typeof actual | undefined) => buildStatusCards({ ...baseCardInput, trajectoryDrive }).find(c => c.id === "trajectory")!;
  expect(card(actual).rows.find(r => r.label === "启动")?.value).toBe("JTC + POS_VEL + MoveIt");
  expect(card(actual).warning).toBe("驱动反馈待核验");
  expect(card(undefined).rows.find(r => r.label === "启动")?.value).toBe("JTC + MoveIt（驱动模式待核验）");
});

  it("does not report missing RealSense as failure when Gemini is installed", () => {
    const cards = buildStatusCards({...baseCardInput,usbChecked:true,usbProbe:{mcuPresent:false,mcuVidPid:"",realsensePresent:false,realsenseLines:[],rawLsusb:"Bus 002 Device 002: ID 2bc5:0840 Orbbec Gemini 305"}});
    const card=cards.find(c=>c.id==="realsense")!;
    expect(card.tone).toBe("idle");expect(card.failureReason).toBeUndefined();
  });

describe("external D435i status", () => {
  function externalCard(extra: Partial<Parameters<typeof buildStatusCards>[0]> = {}) {
    return buildStatusCards({ ...baseCardInput, ...extra }).find(card => card.id === "realsense")!;
  }
  it("only counts recent RGB samples from the D435i optical frame", () => {
    const sample = { count: 10, firstAt: 0, lastAt: performance.now(), hz: 15,
      data: { header: { frame_id: "d435i_color_optical_frame" } } };
    const live = externalCard({ realsenseTopicSample: sample });
    expect(live.summary).toBe("已收到外置 RGB");
    expect(live.rows).toContainEqual(expect.objectContaining({ label: "Topics 采样", value: "15.0 Hz" }));
    const stale = externalCard({ realsenseTopicSample: { ...sample, lastAt: sample.lastAt - 2000 } });
    expect(stale.tone).toBe("warn");
    expect(stale.rows).toContainEqual(expect.objectContaining({ value: "无近期采样" }));
    const wrist = externalCard({ realsenseTopicSample: { ...sample, data: { header: { frame_id: "gemini305_left_wrist_color_optical_frame" } } } });
    expect(wrist.tone).toBe("warn");
    expect(wrist.summary).toContain("光学帧不匹配");
  });
  it("distinguishes external nodes from managed processes without reporting unobserved images", () => {
    const running = { ...baseCardInput.armMode, realsenseRunning: true };
    const unmanaged = externalCard({ armMode: running });
    expect(unmanaged.summary).toBe("节点运行中");
    expect(unmanaged.rows).toContainEqual(expect.objectContaining({ value: "无近期采样" }));
    expect(unmanaged.actions?.[0]).toMatchObject({ disabled: true, disabledReason: "外部启动，请在原终端管理" });
    expect(externalCard({ armMode: { ...running, realsensePid: 789 } }).actions?.[0])
      .toMatchObject({ disabled: false, label: "重启 D435i" });
    expect(externalCard({ hello: { runtimeGateway: true } }).actions?.[0])
      .toMatchObject({ disabled: true, disabledReason: expect.stringContaining("Jetson Runtime") });
    expect(externalCard({ usbProbe: { ...baseCardInput.usbProbe, error: "timeout" } }).tone).toBe("unknown");
  });
});

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotorParameters } from "./MotorParameters";
import type { BridgeClient } from "./bridge";
import { decodeMotorParameters, motorParameterFields, parameterIds, parameterReadGate, parameterText } from "./motorParameterLogic";
import type { BridgeEnvelope, MotorControlCapabilities, MotorParameterWire } from "./types";

const files = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: files.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: files.save }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const caps: MotorControlCapabilities = {
  parameters_supported: true, parameters_available: true, supported: true, fresh: true,
  boot_id: "18446744073709551611", control_epoch: 7, last_command_sequence: 0,
  enabled_joint_mask: 0, lease_id: 0, switching: false, operation_state: 0, mode: 3,
  fault_code: 0, disabled_verified: false, source_id: "29", owner_source_id: "0", protocol_version: 4,
  verified_joint_mask: 127, selected_joint_mask: 0, pos_vel_supported_mask: 127, age_ms: 0,
  control_modes: Array(7).fill("MIT"), velocity_limit_max: [], position_min: [], position_max: [],
  operation_id: 0, error_code: 0, reject_code: 0, rejected_sequence: 0, reason: "", stamp_ns: "10",
};

function wire(): MotorParameterWire {
  return {
    snapshot_id: "18446744073709551615", boot_id: caps.boot_id, control_epoch: 7, command_sequence: 0,
    register_ids: [...parameterIds], duration_ms: 701,
    motors: Array.from({ length: 7 }, (_, i) => ({
      joint: i + 1,
      raw_values: [0, 0, 0x7fc00000, i + 17, i + 1, 0xffffffff, 0, ...Array(17).fill(0x3fc00000)],
      results: [1, 2, 4, 1, 1, 1, 3, ...Array(17).fill(1)],
    })),
  };
}

describe("parameter snapshot contract", () => {
  it("decodes float and uint words and distinguishes failure, NaN and real zero", () => {
    expect(motorParameterFields.map(f => f.rid).sort((a,b) => a-b)).toEqual(parameterIds);
    const snapshot = decodeMotorParameters(wire(), caps);
    expect(snapshot.snapshot_id).toBe("18446744073709551615");
    const get = (name: string) => snapshot.motors[6].parameters.find(p => p.name === name);
    expect(get("ACC")).toMatchObject({ value: 0, raw: "0x00000000", result: "OK" });
    expect(get("DEC")).toMatchObject({ value: null, raw: null, result: "TIMEOUT" });
    expect(get("MAX_SPD")).toMatchObject({ value: null, raw: "0x7fc00000", result: "NONFINITE" });
    expect(get("TIMEOUT")).toMatchObject({ value: 4294967295, type: "uint32" });
    expect(get("Damp")).toMatchObject({ value: null, raw: null, result: "TX_ERROR" });
    expect(get("KP_APR")).toMatchObject({ value: 1.5, type: "float32" });
  });
  it("keeps visibly distinct readings for adjacent float32 words and signed zero", () => {
    const data = wire();
    const words = [0x3f800000, 0x3f800001, 0x3f800002, 0x80000000, 0, 1, 0x7f7fffff];
    data.motors.forEach((motor, i) => { motor.raw_values[0] = words[i]; });
    const texts = decodeMotorParameters(data, caps).motors.map(m => parameterText(m.parameters.find(p => p.rid === 4)!));
    expect(new Set(texts).size).toBe(words.length);
    expect(texts.slice(3, 5)).toEqual(["-0", "0"]);
    expect(texts.map(text => new Uint32Array(new Float32Array([Number(text)]).buffer)[0])).toEqual(words);
  });
  it("rejects mixed, malformed and out of range responses", () => {
    const bad: ((x: MotorParameterWire) => void)[] = [
      x => x.snapshot_id = "0", x => x.boot_id = "8", x => x.snapshot_id = "18446744073709551616",
      x => x.control_epoch++, x => x.command_sequence++, x => x.duration_ms = 6001,
      x => x.register_ids[0] = 10, x => x.motors.pop(), x => x.motors[1].joint = 1,
      x => x.motors[2].results.pop(), x => x.motors[3].raw_values[0] = -3,
      x => x.motors[4].results[0] = 0, x => x.motors[5].raw_values[1] = 2,
      x => x.motors[6].results[2] = 1, x => x.motors[0].results[5] = 4,
    ];
    for (const change of bad) {
      const data = wire();
      change(data);
      expect(() => decodeMotorParameters(data, caps)).toThrow();
    }
  });
  it("requires the optional service and idle outputs, without creating a V1 DISABLE proof", () => {
    expect(parameterReadGate(caps, false)).toBe("");
    expect(parameterReadGate(caps, true)).toBeTruthy();
    for (const patch of [{ parameters_supported: undefined }, { parameters_available: false },
      { supported: false }, { fresh: false }, { mode: 0 }, { enabled_joint_mask: 2 },
      { switching: true }, { lease_id: 99 }, { fault_code: 1 }, { operation_state: 1 }]) {
      expect(parameterReadGate({ ...caps, ...patch }, false)).toBeTruthy();
    }
  });
});

describe("seven-axis motor diagnostics", () => {
  function page() {
    const request = vi.fn<(v: BridgeEnvelope, timeout: number, signal: AbortSignal) => Promise<BridgeEnvelope>>();
    const bridge = { request } as unknown as BridgeClient;
    const view = render(<MotorParameters bridge={bridge} caps={caps} busy={false} />);
    return { request, bridge, ...view };
  }
  it("performs one explicit read, compares snapshots and exports a self-contained native file", async () => {
    const { request } = page();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ op: "motor_parameters", motor_parameters: wire() });
    const read = screen.getByRole("button", { name: "读取七轴参数" });
    fireEvent.click(read);
    fireEvent.click(read);
    const table = await screen.findByRole("table", { name: "电机寄存器快照" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toEqual({ op: "motor_parameters" });
    expect(within(table).getAllByRole("columnheader")).toHaveLength(8);
    expect(within(table).getAllByRole("rowheader")).toHaveLength(24);
    expect(screen.getByText("147 / 168 项有效 · 21 项异常")).toBeInTheDocument();
    expect(screen.getAllByText("超时")).toHaveLength(7);
    expect(screen.getAllByText("非有限值")).toHaveLength(7);
    const second = wire();
    second.snapshot_id = "10";
    second.motors[5].raw_values[parameterIds.indexOf(27)] = 0x40000000;
    request.mockResolvedValueOnce({ op: "motor_parameters", motor_parameters: second });
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByText("较上次 1 项数值变化")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "闭环增益" }));
    expect(within(table).getAllByRole("rowheader")).toHaveLength(4);
    fireEvent.change(screen.getByLabelText("查看关节"), { target: { value: "6" } });
    expect(within(table).getAllByRole("columnheader")).toHaveLength(2);
    const changed = within(table).getByRole("row", { name: /位置环 Kp/ });
    expect(within(changed).getByText("上次 1.5")).toBeInTheDocument();
    expect(within(changed).getByText("0x40000000")).toBeInTheDocument();
    expect(within(changed).getByRole("cell")).toHaveClass("parameter-changed");
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    files.save.mockResolvedValue("/tmp/parameters.json");
    fireEvent.click(screen.getByRole("button", { name: "导出 JSON" }));
    expect(await screen.findByText("已导出 JSON 快照")).toBeInTheDocument();
    expect(files.invoke).toHaveBeenCalledWith("save_diagnostics_snapshot", { localPath: "/tmp/parameters.json", content: expect.any(String) });
    const file = JSON.parse(files.invoke.mock.calls[0][1].content);
    expect(file.motors).toHaveLength(7);
    expect(file.motors[0].parameters).toHaveLength(24);
    expect(file.motors[5].parameters[0]).toMatchObject({ name: "KP_APR", value: 2 });
    expect(file.motors[6].parameters[5]).toMatchObject({ name: "DEC", value: null, result: "TIMEOUT" });
  });
  it("previews the complete directory and searches by label, register or exact RID without I/O", () => {
    const { request } = page();
    const directory = screen.getByRole("table", { name: "电机参数目录" });
    const search = screen.getByRole("searchbox", { name: "搜索参数" });
    const rows = () => within(directory).getAllByRole("rowheader");
    expect(rows()).toHaveLength(24);
    expect(within(directory).getAllByText("—")).toHaveLength(168);
    expect(screen.getByRole("button", { name: "轴间差异" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "紧凑行高" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "紧凑行高" }));
    expect(screen.getByRole("button", { name: "紧凑行高" })).toHaveAttribute("aria-pressed", "false");
    for (const [q, name] of [["kp apr", "KP_APR"], ["位置环Ki", "KI_APR"], ["RID 4", "ACC"], ["4", "ACC"], ["#36", "sub_ver"]]) {
      fireEvent.change(search, { target: { value: q } });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toHaveTextContent(name);
    }
    fireEvent.click(screen.getByRole("button", { name: "闭环增益" }));
    expect(screen.getByText("没有匹配的参数")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(search).toHaveValue("");
    expect(rows()).toHaveLength(24);
    for (const [name, count] of [["闭环增益", 4], ["运动限制", 6], ["滤波与阻尼", 6], ["设备信息", 8]] as const) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(rows()).toHaveLength(count);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("separates cross-axis differences from invalid cells and changes in the same axis", async () => {
    const { request } = page();
    const first = wire();
    first.motors[6].results[0] = 2; // Only six valid ACC cells, all actual zero.
    request.mockResolvedValueOnce({ op: "motor_parameters", motor_parameters: first });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("读取七轴参数");
    const table = await screen.findByRole("table", { name: "电机寄存器快照" });
    const rows = () => within(table).getAllByRole("rowheader");
    expect(screen.getByRole("button", { name: "较上次变化" })).toBeDisabled();
    click("轴间差异");
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toHaveTextContent("MST_ID");
    expect(rows()[1]).toHaveTextContent("ESC_ID");
    click("读取异常");
    expect(rows()).toHaveLength(4);
    expect(within(table).getAllByText("0")).toHaveLength(6);
    click("查看 J1 详情");
    expect(rows()).toHaveLength(3);
    expect(within(table).getByText("0x7fc00000")).toBeVisible();
    expect(screen.getByRole("button", { name: "轴间差异" })).toBeDisabled();
    click("J7");
    expect(rows()).toHaveLength(4);
    click("返回七轴对比");
    const second = wire();
    second.motors[3].raw_values[parameterIds.indexOf(25)] = 0x40000000;
    request.mockResolvedValueOnce({ op: "motor_parameters", motor_parameters: second });
    click("重新读取");
    await screen.findByText("较上次 1 项数值变化");
    click("较上次变化");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("KP_ASR");
    click("J3");
    expect(screen.getByText("没有匹配的参数")).toBeVisible();
    click("下一视图");
    expect(rows()[0]).toHaveTextContent("KP_ASR");
    expect(within(table).getByText("上次 1.5")).toBeVisible();
    click("上一视图");
    click("清除筛选");
    expect(screen.getByLabelText("查看关节")).toHaveValue("3");
    expect(rows()).toHaveLength(24);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("discards late replies on control changes and clears the pending lock", async () => {
    const { request, bridge, rerender } = page();
    let resolve!: (v: BridgeEnvelope) => void;
    request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole("button", { name: "读取七轴参数" }));
    rerender(<MotorParameters bridge={bridge} caps={{ ...caps, control_epoch: 8 }} busy={false} />);
    expect(request.mock.calls[0][2].aborted).toBe(true);
    await act(async () => resolve({ op: "motor_parameters", motor_parameters: wire() }));
    expect(screen.queryByRole("table", { name: "电机寄存器快照" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出 JSON" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("驱动状态已变化");
    expect(within(screen.getByRole("table", { name: "电机参数目录" })).getAllByText("—")).toHaveLength(168);
    expect(screen.getByRole("button", { name: "读取七轴参数" })).toBeEnabled();
  });
  it("labels the previous snapshot after a failed refresh and explains old firmware", async () => {
    const { request, bridge, rerender } = page();
    request.mockResolvedValueOnce({ op: "motor_parameters", motor_parameters: wire() });
    fireEvent.click(screen.getByRole("button", { name: "读取七轴参数" }));
    request.mockRejectedValueOnce(new Error("参数服务超时"));
    fireEvent.click(await screen.findByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("参数服务超时");
    expect(screen.getByText(/历史快照/)).toBeInTheDocument();
    rerender(<MotorParameters bridge={bridge} caps={{ ...caps, parameters_available: false }} busy={false} />);
    expect(screen.getByText(/未发现参数服务/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新读取" })).toBeDisabled();
  });
});

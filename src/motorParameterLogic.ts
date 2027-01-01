import type { MotorControlCapabilities, MotorParameterWire } from "./types";

// ReadMotorParameters.srv uses this exact order, independent of the display order.
export const parameterIds = [
  4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 28, 31, 32, 33, 34, 36,
] as const;
type Rid = typeof parameterIds[number];
export const parameterGroups = ["闭环增益", "运动限制", "滤波与阻尼", "设备信息"] as const;
type ParameterGroup = typeof parameterGroups[number];
type Kind = "float32" | "uint32";
const fields: [Rid, string, string, ParameterGroup, Kind?][] = [
  [27, "KP_APR", "位置环 Kp", "闭环增益"],
  [28, "KI_APR", "位置环 Ki", "闭环增益"],
  [25, "KP_ASR", "速度环 Kp", "闭环增益"],
  [26, "KI_ASR", "速度环 Ki", "闭环增益"],
  [4, "ACC", "加速度", "运动限制"],
  [5, "DEC", "减速度", "运动限制"],
  [6, "MAX_SPD", "最大速度", "运动限制"],
  [21, "PMAX", "位置量程", "运动限制"],
  [22, "VMAX", "速度量程", "运动限制"],
  [23, "TMAX", "力矩量程", "运动限制"],
  [32, "V_BW", "速度环带宽", "滤波与阻尼"],
  [34, "VL_c1", "速度滤波系数", "滤波与阻尼"],
  [24, "I_BW", "电流环带宽", "滤波与阻尼"],
  [33, "IQ_c1", "电流滤波系数", "滤波与阻尼"],
  [31, "Deta", "速度环阻尼系数", "滤波与阻尼"],
  [11, "Damp", "黏性阻尼", "滤波与阻尼"],
  [20, "Gr", "减速比", "设备信息"],
  [12, "Inertia", "转动惯量", "设备信息"],
  [13, "hw_ver", "硬件版本", "设备信息", "uint32"],
  [14, "sw_ver", "软件版本", "设备信息", "uint32"],
  [36, "sub_ver", "子版本", "设备信息", "uint32"],
  [7, "MST_ID", "反馈 CAN ID", "设备信息", "uint32"],
  [8, "ESC_ID", "电机 CAN ID", "设备信息", "uint32"],
  [9, "TIMEOUT", "通信超时", "设备信息", "uint32"],
];
export const motorParameterFields = fields.map(([rid, name, label, group, type = "float32"]) =>
  ({ rid, name, label, group, type, index: parameterIds.indexOf(rid) }));

const codes = ["OK", "TIMEOUT", "TX_ERROR", "NONFINITE"] as const;
const failures = { TIMEOUT: "超时", TX_ERROR: "发送失败", NONFINITE: "非有限值" } as const;
export type ParameterValue = {
  result: typeof codes[number];
  raw: string | null;
  value: number | null;
};
export type MotorParameterSnapshot = ReturnType<typeof decodeMotorParameters>;

export function parameterReadGate(caps: MotorControlCapabilities | null, busy: boolean) {
  if (!caps) return "正在获取驱动状态";
  if (!caps.parameters_supported) return "当前 Bridge 缺少七轴参数接口";
  if (!caps.supported || !caps.fresh) return "等待最新的 STM32 驱动状态";
  if (!caps.parameters_available) return "未发现参数服务，请检查 STM32 固件和 micro-ROS 连接";
  if (caps.fault_code) return "驱动存在故障，暂时无法读取";
  if (busy || caps.mode !== 3 || caps.enabled_joint_mask || caps.lease_id || caps.switching || caps.operation_state === 1)
    return "仅在七轴失能且无控制租约时可读，采集不会改变输出";
  return "";
}

function unsigned32(n: number) {
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
}
function identity(id: string) {
  return typeof id === "string" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
}

function decodeCell(type: Kind, code: number, word: number): ParameterValue {
  if (!unsigned32(word) || !Number.isInteger(code) || code < 1 || code > codes.length)
    throw new Error("电机参数结果或原始值无效");
  const result = codes[code - 1];
  if (result === "TIMEOUT" || result === "TX_ERROR") {
    if (word !== 0) throw new Error("失败项包含意外的参数读数");
    return { result, raw: null, value: null };
  }
  const bits = new DataView(new ArrayBuffer(4));
  bits.setUint32(0, word, true);
  const value = type === "uint32" ? word : bits.getFloat32(0, true);
  if ((result === "OK") !== Number.isFinite(value)) throw new Error("电机参数读数与状态不一致");
  return { result, raw: "0x" + word.toString(16).padStart(8, "0"), value: result === "OK" ? value : null };
}

export function decodeMotorParameters(data: MotorParameterWire | undefined, caps: MotorControlCapabilities) {
  if (!data || !identity(data.snapshot_id) || !identity(data.boot_id) || data.boot_id !== caps.boot_id ||
      !unsigned32(data.control_epoch) || data.control_epoch !== caps.control_epoch ||
      !unsigned32(data.command_sequence) || data.command_sequence !== caps.last_command_sequence)
    throw new Error("驱动身份或控制指令已变化，请重新读取");
  if (!unsigned32(data.duration_ms) || data.duration_ms > 6000 ||
      !Array.isArray(data.register_ids) || data.register_ids.length !== parameterIds.length ||
      !parameterIds.every((rid, index) => data.register_ids[index] === rid) ||
      !Array.isArray(data.motors) || data.motors.length !== 7)
    throw new Error("七轴快照格式不完整或参数清单不匹配");

  const motors = Array.from(data.motors, (motor, axis) => {
    if (motor?.joint !== axis + 1 || !Array.isArray(motor.results) || !Array.isArray(motor.raw_values) ||
        motor.results.length !== parameterIds.length || motor.raw_values.length !== parameterIds.length)
      throw new Error("关节顺序或参数数量错误");
    const parameters = motorParameterFields.map(({ index, rid, name, type }) => ({
      rid, name, type, ...decodeCell(type, motor.results[index], motor.raw_values[index]),
    }));
    return { joint: motor.joint, parameters };
  });
  return {
    schema: "rebotarm.motor-parameters.v1", received_at: new Date().toISOString(),
    snapshot_id: data.snapshot_id, boot_id: data.boot_id, control_epoch: data.control_epoch,
    command_sequence: data.command_sequence, duration_ms: data.duration_ms, motors,
  };
}

export function parameterText(cell: ParameterValue & { rid: number }) {
  if (cell.result !== "OK") return failures[cell.result];
  const value = cell.value!;
  if (cell.rid === 7 || cell.rid === 8) return "0x" + value.toString(16).padStart(2, "0");
  if (Object.is(value, -0)) return "-0";
  if (Number.isInteger(value)) return String(value);
  // Two different raw float32 values must not look identical in a comparison.
  for (let digits = 7; digits <= 9; digits++) {
    const rounded = Number(value.toPrecision(digits));
    if (Math.fround(rounded) === value) return String(rounded);
  }
  return String(value);
}

export function changedParameter(value: ParameterValue, previous?: ParameterValue) {
  return previous?.result === "OK" && value.result === "OK" && value.raw !== previous.raw;
}

export const parameterJoints = [1, 2, 3, 4, 5, 6, 7] as const;
export type ParameterCategory = ParameterGroup | "全部";
export type ParameterFilter = "different" | "changed" | "failed";

export function matchesParameter(field: typeof motorParameterFields[number], query: string) {
  const text = query.toLowerCase().replace(/[\s_-]+/g, "");
  const rid = /^(?:rid[:：]?|#)?(\d+)$/.exec(text);
  if (rid) return field.rid === Number(rid[1]);
  return [field.name, field.label].some(name => name.toLowerCase().replace(/[\s_-]+/g, "").includes(text));
}

// Field order in the decoded snapshot differs from the wire RID order.
// A failed read can never establish a difference or a change to/from zero.
export function parameterRows(snapshot?: MotorParameterSnapshot, previous?: MotorParameterSnapshot, joint = 0) {
  const columns = parameterJoints.filter(axis => !joint || joint === axis).map(axis => {
    const motor = snapshot?.motors[axis - 1];
    const failed = motor?.parameters.filter(cell => cell.result !== "OK").length;
    return { axis, failed };
  });
  const rows = motorParameterFields.map((field, index) => {
    const cells = columns.map(({ axis }) => {
      const cell = snapshot?.motors[axis - 1].parameters[index];
      const last = previous?.motors[axis - 1].parameters[index];
      return { axis, cell, last, changed: !!cell && changedParameter(cell, last) };
    });
    const values = cells.flatMap(({ cell }) => cell?.result === "OK" ? [cell.raw] : []);
    return {
      field, cells,
      different: new Set(values).size > 1,
      changed: cells.some(cell => cell.changed),
      failed: cells.some(({ cell }) => cell && cell.result !== "OK"),
    };
  });
  return { columns, rows };
}

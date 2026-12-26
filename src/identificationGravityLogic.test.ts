import { describe, expect, it } from "vitest";
import { buildGravityModel } from "./identificationGravityLogic";

const origin = [0, 0, 0, 0, 0, 0];
const links = Array.from({ length: 7 }, (_, i) => {
  const inertial = i === 2 || i === 3
    ? `<inertial><origin xyz="${i === 2 ? 0.5 : 0.3} 0 0"/><mass value="${i === 2 ? 2 : 1}"/></inertial>`
    : "";
  return `<link name="l${i}">${inertial}</link>`;
}).join("");
const joints = Array.from({ length: 6 }, (_, i) => {
  const j = i + 1;
  return `<joint name="joint${j}" type="revolute">
    <parent link="l${i}"/><child link="l${j}"/>
    ${j === 3 ? '<origin xyz="1 0 0"/>' : ""}
    <axis xyz="${j === 2 ? "0 3 0" : j === 3 ? "0 -1 0" : "0 0 1"}"/>
  </joint>`;
}).reverse().join("");
const robot = `<robot name="test">${links}${joints}<ros2_control><joint name="joint2"/></ros2_control></robot>`;

describe("buildGravityModel", () => {
  it("computes signed actuator torques for a two-link arm under a free base yaw", () => {
    const model = buildGravityModel(robot);
    for (const [yaw, a, b] of [[0, 0, 0], [1.3, 0.9, -0.7], [-1, Math.PI, 0.2]]) {
      const [t1, t2, t3, ...rest] = model([yaw, a, b, 0, 0, 0]);
      expect(t1).toBe(0);
      expect(t2).toBeCloseTo(-9.81 * (2 * Math.cos(a) + 0.3 * Math.cos(a - b)), 10);
      expect(t3).toBeCloseTo(9.81 * 0.3 * Math.cos(a - b), 10);
      expect(rest).toEqual([0, 0, 0]);
    }
  });

  it("includes rotated fixed descendants and neutral gripper branches, excluding sibling masses", () => {
    const model = buildGravityModel(robot
      .replace('<child link="l6"/>', `<child link="l6"/><origin rpy="${Math.PI / 2} 0 ${Math.PI / 2}"/>`)
      .replace("</robot>", `
        <link name="tool"><inertial><origin xyz="0 -0.2 0"/><mass value="2"/></inertial></link>
        <joint name="tool_mount" type="fixed">
          <parent link="l6"/><child link="tool"/><origin xyz=".5 0 0" rpy="0 0 ${Math.PI / 2}"/>
        </joint>
        <link name="finger"><inertial><mass value="1"/></inertial></link>
        <joint name="slider" type="prismatic">
          <parent link="l6"/><child link="finger"/><origin xyz="0.1 0 0"/>
        </joint>
      </robot>`));
    expect(model(origin)[5]).toBeCloseTo(9.81 * (2 * 0.7 + 0.1), 10);
    expect(model([0, 0, 0, 0, 0, Math.PI / 2])[5]).toBeCloseTo(0, 10);
  });

  it.each([
    ["<robot>", /XML/],
    [robot.replace("joint1", "other"), /joint1/],
    [robot.replace("joint1", "joint2"), /重复/],
    [robot.replace("0 3 0", "0 0 0"), /旋转轴/],
    [robot.replace("0 3 0", "NaN 3 0"), /旋转轴/],
    [robot.replace("0.5 0 0", "0 0"), /质心/],
    [robot.replace('value="2"', 'value="-1"'), /质量/],
    [robot.replace('value="2"', 'value=""'), /质量/],
    [robot.replace(/<inertial>.*?<\/inertial>/g, ""), /惯性质量/],
    [robot.replace('parent link="l0"', 'parent link="l6"'), /未连接的关节环/],
    [robot.replace('parent link="l0"', 'parent link="missing"'), /父子连杆/],
    [robot.replace('type="revolute"', 'type="fixed"'), /旋转关节/],
  ])("rejects invalid URDF %#", (xml, reason) => {
    expect(() => buildGravityModel(xml)).toThrow(reason);
  });

  it("rejects malformed samples and arithmetic overflow", () => {
    const model = buildGravityModel(robot);
    expect(() => model([0, 0, 0])).toThrow(/有限位置/);
    expect(() => model([0, 0, NaN, 0, 0, 0])).toThrow(/有限位置/);
    expect(() => model(new Array(6))).toThrow(/有限位置/);
    expect(() => buildGravityModel(robot.replace('value="2"', 'value="1e308"'))(origin)).toThrow(/溢出/);
  });
});

#pragma once
#include "easy_debug_bridge/tcp_pose_core.hpp"
#include <string>

namespace easy_debug_bridge {
// SI throughout. The tool axes are frozen at the measured start.
struct JogMeasurement {
  double actual, error, tolerance;
  bool valid() const {
    return std::isfinite(actual) && std::isfinite(error) && error >= 0 &&
           std::isfinite(tolerance) && tolerance >= 0;
  }
  bool passed() const { return valid() && error <= tolerance; }
};

// Only the measured end of an executed move may be diagnostic. Planned
// endpoints always use reached()/passed(), even for manual MIT commands.
inline bool measured_tcp_acceptable(const TcpArrival &pose, const JogMeasurement *step, bool diagnostic_only) {
  if (!pose.valid() || (step && !step->valid())) return false;
  return diagnostic_only || (pose.reached() && (!step || step->passed()));
}

struct JogStep {
  std::string axis, frame;
  double delta, planning_s;
  TcpPose start;
  double finger;
  bool gripper() const { return axis == "gripper"; }
  bool rotation() const { return axis == "roll" || axis == "pitch" || axis == "yaw"; }
  int index() const { return axis == "x" || axis == "roll" ? 0 : axis == "y" || axis == "pitch" ? 1 : 2; }
  void validate() const {
    if ((!rotation() && !gripper() && axis != "x" && axis != "y" && axis != "z") ||
        (frame != "base" && frame != "tool") || (gripper() && frame != "base") ||
        !std::isfinite(delta) || delta == 0 || (rotation() && std::abs(delta) >= std::acos(-1.)) ||
        !std::isfinite(planning_s) || planning_s <= 0 || planning_s > 120)
      throw std::runtime_error("点动轴、坐标系、增量或规划上限无效（旋转小于 180°，规划 0 < 秒 ≤ 120）");
  }
  double tolerance() const {
    return std::min(std::abs(delta) * .25, gripper() ? .0005 : rotation() ? .02 : .005);
  }
  std::array<double,3> direction() const {
    std::array<double,3> unit{}; unit[index()] = 1;
    return frame == "tool" ? tcp_rotate_vector(start.orientation, unit) : unit;
  }
  TcpPose expected() const {
    auto goal = start;
    const auto u = direction();
    if (rotation()) {
      const auto s = std::sin(delta/2);
      goal.orientation = tcp_quaternion_product({u[0]*s,u[1]*s,u[2]*s,std::cos(delta/2)},start.orientation);
    } else for (int i=0;i<3;++i) goal.position[i] += delta*u[i];
    return validate_tcp_pose(goal);
  }
  JogMeasurement measure(const TcpPose &pose, double travel) const {
    if (gripper()) return {travel-finger, std::abs(travel-finger-delta), tolerance()};
    const auto goal = expected();
    const auto u = direction();
    if (rotation()) {
      auto q = tcp_quaternion_product(pose.orientation,tcp_pose_inverse(start).orientation);
      if (q[3] < 0) for (auto &v : q) v = -v;
      const auto angle = 2*std::atan2(u[0]*q[0]+u[1]*q[1]+u[2]*q[2],q[3]);
      return {angle,tcp_pose_orientation_error(pose, goal),tolerance()};
    }
    double projected = 0;
    for (int i=0;i<3;++i) projected += (pose.position[i]-start.position[i])*u[i];
    return {projected,tcp_pose_position_error(pose,goal),tolerance()};
  }
  // Reject stale desktop targets and changes of start during planning.
  void check_start(const TcpPose &pose, double travel) const {
    const auto margin = tolerance() * .5;
    if (gripper()) {
      if (!std::isfinite(travel) || std::abs(travel-finger) > margin)
        throw std::runtime_error("夹爪点动起点已变化，请等待新鲜反馈");
    } else if (tcp_pose_position_error(start,pose) > (rotation() ? .0005 : margin) ||
               tcp_pose_orientation_error(start,pose) > (rotation() ? margin : .002))
      throw std::runtime_error("TCP 点动起点已变化，请等待新鲜反馈");
  }
};
}

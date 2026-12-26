#pragma once

#include "easy_debug_bridge/trajectory_task_protocol.hpp"
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
#include <microros_stm32h723_bridge/friction_sweep.hpp>
#endif

namespace easy_debug_bridge {
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
constexpr bool has_friction_sweep = true;
#else
constexpr bool has_friction_sweep = false;
#endif

inline size_t friction_axis(const boost::property_tree::ptree &request) {
  trajectory_fields(request, {"op", "request_id", "command_id", "friction_joint", "confirmation"});
  for (const auto &field : request)
    if (!field.second.empty()) throw std::runtime_error("摩擦辨识请求只接受标量");
  if (request.get<std::string>("confirmation", "") != "ARMED")
    throw std::runtime_error("自动摩擦辨识需要 ARMED 安全确认");
  return arm_joint_index(request.get<std::string>("friction_joint"));
}

// No caller-supplied trajectory or topic. Remaining joints stay at the
// measured pose. The standard direct JTC validator checks every segment.
inline TrajectoryCommand friction_trajectory(size_t axis, const PositionMotionModel &model,
    const std::vector<double> &positions, const std::vector<double> &velocities) {
  if (model.joint_names != arm_motion_joints() || velocities.size() != 6 || axis >= 6)
    throw std::runtime_error("摩擦辨识需要标准六轴模型");
  const auto seed = bounded_motion_start(positions, model);
  for (double speed : velocities)
    if (!std::isfinite(speed) || std::abs(speed) > .02)
      throw std::runtime_error("摩擦辨识开始前必须六轴停稳");
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
  TrajectoryCommand command{"/arm_trajectory_controller/joint_trajectory", model.joint_names, {}};
  for (const auto &knot : microros_stm32h723_bridge::identification::friction_sweep(
           seed[axis], model.lower[axis], model.upper[axis])) {
    TrajectoryPointSpec point{seed, std::vector<double>(6, 0.), knot.time_s};
    point.positions[axis] = knot.position;
    point.velocities[axis] = knot.velocity;
    command.points.push_back(std::move(point));
  }
  return command;
#else
  throw std::runtime_error("请先更新 ROS 2 控制栈并重新编译 Bridge 以支持自动摩擦辨识");
#endif
}
}  // namespace easy_debug_bridge

#pragma once

#include "easy_debug_bridge/trajectory_task_protocol.hpp"
#include "easy_debug_bridge/identification_protocol.hpp"

namespace easy_debug_bridge {
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
constexpr bool has_friction_sweep = true;
#else
constexpr bool has_friction_sweep = false;
#endif

struct FrictionRequest {
  size_t axis;
  std::string preview;
};

inline FrictionRequest parse_friction_request(const boost::property_tree::ptree &request) {
  trajectory_fields(request, {"op", "request_id", "command_id", "friction_joint", "confirmation",
                              "range_confirmation", "range_preview"});
  for (const auto &field : request)
    if (!field.second.empty()) throw std::runtime_error("摩擦辨识请求只接受标量");
  if (request.get<std::string>("confirmation", "") != "ARMED")
    throw std::runtime_error("自动摩擦辨识需要 ARMED 安全确认");
  return {arm_joint_index(request.get<std::string>("friction_joint")),
          identification_preview(request, 1, has_wide_identification)};
}

// No caller-supplied trajectory or topic. Remaining joints stay at the
// measured pose. The standard direct JTC validator checks every segment.
inline TrajectoryCommand friction_trajectory(const FrictionRequest &request, const PositionMotionModel &model,
    const std::vector<double> &positions, const std::vector<double> &velocities) {
  const auto axis = request.axis;
  if (!has_wide_identification && !request.preview.empty())
    throw std::runtime_error("当前控制栈不支持大行程摩擦辨识");
  if (model.joint_names != arm_motion_joints() || velocities.size() != 6 || axis >= 6)
    throw std::runtime_error("摩擦辨识需要标准六轴模型");
  const auto seed = bounded_motion_start(positions, model);
  for (double speed : velocities)
    if (!std::isfinite(speed) || std::abs(speed) > .02)
      throw std::runtime_error("摩擦辨识开始前必须六轴停稳");
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
  TrajectoryCommand command{"/arm_trajectory_controller/joint_trajectory", model.joint_names, {}};
  namespace id = microros_stm32h723_bridge::identification;
  const auto knots = [&] {
#if defined(REBOTARM_HAS_WIDE_IDENTIFICATION) && REBOTARM_HAS_WIDE_IDENTIFICATION
    if (!request.preview.empty())
      return id::friction_sweep_wide(seed[axis], model.lower[axis], model.upper[axis], request.preview);
#endif
    return id::friction_sweep(seed[axis], model.lower[axis], model.upper[axis]);
  }();
  for (const auto &knot : knots) {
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

#pragma once

#include "easy_debug_bridge/trajectory_task_protocol.hpp"
#include "easy_debug_bridge/identification_protocol.hpp"
#include <optional>

namespace easy_debug_bridge {
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
constexpr bool has_friction_sweep = true;
#else
constexpr bool has_friction_sweep = false;
#endif
#if defined(REBOTARM_HAS_DIRECTIONAL_FRICTION) && REBOTARM_HAS_DIRECTIONAL_FRICTION
constexpr bool has_directional_friction = has_friction_sweep;
#else
constexpr bool has_directional_friction = false;
#endif

#if defined(REBOTARM_HAS_TRIPLE_FRICTION) && REBOTARM_HAS_TRIPLE_FRICTION
constexpr bool has_triple_friction = has_friction_sweep;
#else
constexpr bool has_triple_friction = false;
#endif

struct FrictionTriple {
  std::string profile;
  int64_t start_urad;
};

struct FrictionDirection {
  int sign;
  int64_t start_urad;
};

struct FrictionRequest {
  size_t axis;
  std::string preview;
  std::optional<FrictionDirection> directional{};
  std::optional<FrictionTriple> triple{};
};

inline FrictionRequest parse_friction_request(const boost::property_tree::ptree &request) {
  require_trajectory_protocol(request);
  trajectory_fields(request, {"op", "request_id", "command_id", "result_protocol", "friction_joint", "confirmation",
                              "range_confirmation", "range_preview", "friction_direction", "friction_start_urad",
                              "friction_profile"});
  for (const auto &field : request)
    if (!field.second.empty()) throw std::runtime_error("摩擦辨识请求只接受标量");
  if (request.get<std::string>("confirmation", "") != "ARMED")
    throw std::runtime_error("自动摩擦辨识需要 ARMED 安全确认");
  FrictionRequest sweep{arm_joint_index(request.get<std::string>("friction_joint")),
                        identification_preview(request, 1, has_wide_identification)};
  const bool triple = request.count("friction_profile") != 0;
  if (!triple && !request.count("friction_direction") && !request.count("friction_start_urad")) return sweep;
  if (!sweep.preview.empty()) throw std::runtime_error("单侧或三档往返不能与大行程混用");
  const auto start = request.get<std::string>("friction_start_urad", "");
  const char *cursor = start.data(), *end = cursor + start.size();
  int64_t urad;
  if (!read_preview_urad(cursor, end, urad) || cursor != end)
    throw std::runtime_error("单侧或三档往返需要整数微弧度起点");
  if (triple) {
    if (!has_triple_friction) throw std::runtime_error("请更新控制栈并重新编译 Bridge 以支持三档往返");
    const auto profile = request.get<std::string>("friction_profile");
    if (request.count("friction_direction") ||
        (profile != "triple_both" && profile != "triple_negative" && profile != "triple_positive" &&
         profile != "triple_negative_offset" && profile != "triple_positive_offset"))
      throw std::runtime_error("三档往返只接受固定预览方案，不能另指定方向");
    sweep.triple = FrictionTriple{profile, urad};
    return sweep;
  }
  if (!has_directional_friction) throw std::runtime_error("请更新控制栈并重新编译 Bridge 以支持单侧往返");
  const auto direction = request.get<std::string>("friction_direction", "");
  if (direction != "negative" && direction != "positive")
    throw std::runtime_error("单侧往返需要明确方向和整数微弧度起点");
  sweep.directional = FrictionDirection{direction == "negative" ? -1 : 1, urad};
  return sweep;
}

// No caller-supplied trajectory or topic. Remaining joints stay at the
// measured pose. The standard direct JTC validator checks every segment.
inline TrajectoryCommand friction_trajectory(const FrictionRequest &request, const PositionMotionModel &model,
    const std::vector<double> &positions, const std::vector<double> &velocities) {
  const auto axis = request.axis;
  if (!has_wide_identification && !request.preview.empty())
    throw std::runtime_error("当前控制栈不支持大行程摩擦辨识");
  if (request.directional && (!has_directional_friction || !request.preview.empty()))
    throw std::runtime_error("当前控制栈或行程不支持单侧往返");
  if (request.triple && (!has_triple_friction || request.directional || !request.preview.empty()))
    throw std::runtime_error("当前控制栈或行程不支持三档往返");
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
#if defined(REBOTARM_HAS_TRIPLE_FRICTION) && REBOTARM_HAS_TRIPLE_FRICTION
    if (request.triple) {
      const auto &profile = request.triple->profile;
      const double preview = request.triple->start_urad / 1e6, actual = positions[axis];
      const double lower = model.lower[axis], upper = model.upper[axis];
      if (std::abs(preview - actual) > .003 + 1e-12 ||
          id::triple_friction_profile(preview, lower, upper) != profile)
        throw std::runtime_error("三档往返起点或路径与预览不符，请重新确认");
      return id::friction_sweep_triple(actual, lower, upper, profile);
    }
#endif
#if defined(REBOTARM_HAS_DIRECTIONAL_FRICTION) && REBOTARM_HAS_DIRECTIONAL_FRICTION
    if (request.directional) {
      const auto [sign, urad] = *request.directional;
      const double preview = urad / 1e6, actual = positions[axis];
      const double lower = model.lower[axis], upper = model.upper[axis];
      // A preview authorizes a direction only. Generate from raw feedback,
      // never a clamped seed or a WebView-supplied target.
      if (std::abs(preview - actual) > .003 + 1e-12 || id::friction_direction(preview, lower, upper) != sign)
        throw std::runtime_error("单侧往返起点或方向与预览不符，请重新确认");
      return id::friction_sweep_directional(actual, lower, upper, sign);
    }
#endif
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

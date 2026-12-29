#pragma once

#include "easy_debug_bridge/bridge_core.hpp"
#include <boost/property_tree/ptree.hpp>
#include <charconv>
#include <limits>
#include <set>
#include <string_view>
#if __has_include(<microros_stm32h723_bridge/friction_sweep.hpp>)
#include <microros_stm32h723_bridge/friction_sweep.hpp>
#endif

namespace easy_debug_bridge {
#if defined(REBOTARM_HAS_WIDE_IDENTIFICATION) && REBOTARM_HAS_WIDE_IDENTIFICATION
constexpr bool has_wide_identification = true;
#else
constexpr bool has_wide_identification = false;
#endif

// Signed, canonical integer microradians, exactly representable in the WebView.
inline bool read_preview_urad(const char *&cursor, const char *end, int64_t &value) {
  constexpr int64_t max_exact = 9007199254740991LL;
  const auto parsed = std::from_chars(cursor, end, value);
  if (parsed.ec != std::errc{} || value < -max_exact || value > max_exact ||
      std::string_view(cursor, parsed.ptr - cursor) != std::to_string(value)) return false;
  cursor = parsed.ptr;
  return true;
}

// Preview values are compared for equality only. They never become motion targets.
// The stack recomputes the allowed endpoints from its own model and limits.
inline bool valid_range_preview(std::string_view text, size_t axes) {
  if (!axes || text.empty() || text.size() > axes * 36) return false;
  const char *cursor = text.data(), *end = cursor + text.size();
  for (size_t i = 0; i < axes; ++i) {
    int64_t low, high;
    if ((i && (cursor == end || *cursor++ != ',')) ||
        !read_preview_urad(cursor, end, low) || cursor == end || *cursor++ != ':' ||
        !read_preview_urad(cursor, end, high) || low >= high)
      return false;
  }
  return cursor == end;
}

inline std::string identification_preview(const boost::property_tree::ptree &request,
    size_t axes, bool supported) {
  if (!request.count("range_confirmation") && !request.count("range_preview")) return {};
  if (!has_wide_identification || !supported) throw std::runtime_error("当前 Bridge 或控制栈不支持大行程辨识，请先更新");
  if (request.get<std::string>("range_confirmation", "") != "URDF_90")
    throw std::runtime_error("大行程辨识需要单独确认 URDF_90");
  const auto preview = request.get<std::string>("range_preview", "");
  if (!valid_range_preview(preview, axes))
    throw std::runtime_error("大行程辨识预览无效，请重新核验关节范围");
  return preview;
}

// Validate the WebSocket message before constructing the ROS-only selector.
// A caller can never opt into modes 2/3 by setting mode or injecting a pose set.
inline GravityIdGoalFields parse_gravity_id_goal(const boost::property_tree::ptree &request,
    bool wide_supported, bool managed_supported = false, bool profiles_supported = false,
    const std::string &drive_identity = {}) {
  static const std::set<std::string> allowed{
    "op", "request_id", "command_id", "joint_mask", "mode", "pose_set_id",
    "settle_time_s", "capture_window_s", "write_yaml", "hot_reload", "output_yaml_path",
    "max_effort_nm", "max_velocity_rad_s", "command_timeout_ms", "lock_gripper",
    "confirmation", "range_confirmation", "range_preview", "gravity_route", "managed_start_urad",
    "gravity_drive_identity", "gravity_table_version"};
  for (const auto &[key, value] : request) {
    if (!allowed.count(key) || request.count(key) != 1)
      throw std::runtime_error("重力辨识包含未知或重复字段：" + key);
    if (key == "pose_set_id" && (!value.empty() || !value.data().empty()))
      throw std::runtime_error("重力辨识不接受外部 pose_set_id");
    if (!value.empty()) throw std::runtime_error("重力辨识参数必须是标量：" + key);
  }
  if (request.get<std::string>("gravity_table_version", "") != "2")
    throw std::runtime_error("重力辨识需要桌面净空检查 V2，请更新后重新预览");
  if (request.get<std::string>("mode", "0") != "0")
    throw std::runtime_error("重力辨识 WebSocket 仅接受 mode=0");
  const auto read = [&](const char *key, auto fallback) {
    return request.count(key) ? request.get<decltype(fallback)>(key) : fallback;
  };
  const auto preview = identification_preview(request, 6, wide_supported);
  GravityIdGoalFields goal;
  if (!preview.empty()) {
    const auto mask = read("joint_mask", int64_t{0});
    if (!request.count("mode") || mask < 1 || mask > GRAVITY_ID_DEFAULT_JOINT_MASK)
      throw std::runtime_error("大行程重力辨识需要明确的 mode=0 和有效拟合关节掩码");
    if (!request.count("max_velocity_rad_s"))
      throw std::runtime_error("大行程重力辨识需要明确换姿速度");
    for (const auto *key : {"write_yaml", "hot_reload"}) {
      const auto value = request.get<std::string>(key, "");
      if (value != "true" && value != "false")
        throw std::runtime_error("大行程重力辨识需要明确保存和热加载选项");
    }
    goal.joint_mask = static_cast<uint32_t>(mask);
  } else {
    goal.joint_mask = read("joint_mask", GRAVITY_ID_DEFAULT_JOINT_MASK);
  }
  goal.settle_time_s = read("settle_time_s", 1.5);
  goal.capture_window_s = read("capture_window_s", 1.0);
  goal.write_yaml = read("write_yaml", preview.empty());
  goal.hot_reload = read("hot_reload", preview.empty());
  goal.output_yaml_path = request.get<std::string>("output_yaml_path", "");
  goal.max_effort_nm = read("max_effort_nm", 1.0);
  goal.max_velocity_rad_s = read("max_velocity_rad_s", 0.15);
  goal.command_timeout_ms = read("command_timeout_ms", 100.0);
  goal.lock_gripper = read("lock_gripper", true);
  goal.confirmation = request.get<std::string>("confirmation", "");
  const auto validation = validate_gravity_id_goal(goal);
  if (validation != GravityIdGoalValidation::Ok)
    throw std::runtime_error(gravity_id_goal_validation_message(validation));

  if (goal.max_effort_nm > 10 && (!wide_supported || !has_wide_identification))
    throw std::runtime_error("前馈力矩上限超过 10 N·m 需要更新 Bridge 和控制栈");
  // Zero is a legacy request for the node default. Never turn an explicit
  // small positive cap into that default during JSON or ROS float conversion.
  if (static_cast<float>(goal.max_effort_nm) == 0) {
    const auto text = request.get<std::string>("max_effort_nm");
    if (goal.max_effort_nm != 0 || text.find_first_of("123456789") < text.find_first_of("eE"))
      throw std::runtime_error("重力辨识前馈力矩上限过小，无法用 ROS float32 表示");
  }

  if (!preview.empty()) {
    for (double value : {goal.settle_time_s, goal.capture_window_s, goal.max_effort_nm,
                         goal.max_velocity_rad_s, goal.command_timeout_ms})
      if (value > std::numeric_limits<float>::max() || static_cast<float>(value) <= 0)
        throw std::runtime_error("大行程辨识参数必须是可用 ROS float32 表示的正数");
    if (goal.settle_time_s > 60 || goal.capture_window_s > 60 ||
        goal.max_velocity_rad_s < 0.001 || goal.max_velocity_rad_s > 0.15)
      throw std::runtime_error("大行程重力辨识时间或速度超出范围");
    goal.mode = 2;
    goal.pose_set_id = {"URDF_90", preview};
  } else if (goal.max_effort_nm > 10) {
    // A legacy action server can silently clip mode 0 at 10 N·m. The new
    // small-range selector forces it to reject unsupported requests instead.
    if (static_cast<float>(goal.max_effort_nm) <= 10.0F)
      throw std::runtime_error("重力辨识上限转换为 ROS float32 后与 10 N·m 无法区分");
    goal.mode = 3;
  }
  if (request.count("gravity_route") || request.count("managed_start_urad") ||
      request.count("gravity_drive_identity")) {
    const auto route = request.get<std::string>("gravity_route", "");
    const bool measured = route == "managed_mit_measured_v1";
    const bool pos_vel = route == "managed_pos_vel_v1";
    if (!managed_supported || (route != "managed_mit_v1" && !(profiles_supported && (measured || pos_vel))))
      throw std::runtime_error("当前 Bridge 不支持所选重力辨识模式");
    if (measured && !preview.empty())
      throw std::runtime_error("J1、J3 实测姿态容差仅适用于标准 MIT 任务");
    if (measured || pos_vel) {
      if (drive_identity.empty() ||
          request.get<std::string>("gravity_drive_identity", "") != drive_identity)
        throw std::runtime_error("驱动身份已变化或不支持新任务，请重建辨识模式并重新确认");
    } else if (request.count("gravity_drive_identity")) {
      throw std::runtime_error("旧重力任务不能携带新驱动确认");
    }
    const auto start = request.get<std::string>("managed_start_urad", "");
    const char *cursor = start.data(), *end = cursor + start.size();
    for (size_t j = 0; j < 6; ++j) {
      int64_t q;
      if ((j && (cursor == end || *cursor++ != ',')) ||
          !read_preview_urad(cursor, end, q) || q < INT32_MIN || q > INT32_MAX)
        throw std::runtime_error("受管重力辨识需要已确认的六轴起点");
    }
    const auto mask = read("joint_mask", int64_t{0});
    if (cursor != end || mask < 1 || mask > 63 || !request.count("mode") ||
        request.get<std::string>("lock_gripper", "") != "true" ||
        request.get<std::string>("write_yaml", "") != "false" ||
        request.get<std::string>("hot_reload", "") != "false" || !goal.output_yaml_path.empty() ||
        !request.count("max_effort_nm") || !request.count("max_velocity_rad_s") ||
        !(goal.max_velocity_rad_s >= .001 && goal.max_velocity_rad_s <= .15) ||
        !(static_cast<float>(goal.settle_time_s) > 0 && goal.settle_time_s <= 60) ||
        !(goal.capture_window_s >= .1 && goal.capture_window_s <= 60) ||
        !(goal.max_effort_nm > 0 && goal.max_effort_nm <= 28) ||
        !(static_cast<float>(goal.command_timeout_ms) > 0 &&
          goal.command_timeout_ms <= std::numeric_limits<float>::max()))
      throw std::runtime_error("受管重力辨识要求有效轴、时长、速度和力矩，保持夹爪且不写入或热加载");
    // Neither the legacy selector nor a client-supplied pose list can address this action.
    goal.mode = measured ? 6 : pos_vel ? (preview.empty() ? 7 : 8) : (preview.empty() ? 4 : 5);
    const auto tag = measured ? "STANDARD_12_J13_V2" : "STANDARD_12_V2";
    goal.pose_set_id = {preview.empty() ? tag : preview, start, "TABLE_Z0_V2"};
  }
  return goal;
}
}  // namespace easy_debug_bridge

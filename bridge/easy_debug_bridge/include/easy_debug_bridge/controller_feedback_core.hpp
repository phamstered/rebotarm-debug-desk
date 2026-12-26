#pragma once
#include "gripper_motion_core.hpp"
#include <cstdint>
#include <stdexcept>
#include <string>
#include <vector>

namespace easy_debug_bridge {
// Broadcaster timestamps use the controller host clock, independently of MCU clock health.
inline bool broadcaster_stamp_fresh(int32_t sec, uint32_t nanosec, int64_t now_ns) {
  if (sec < 0 || nanosec >= 1000000000u || (sec == 0 && nanosec == 0) || now_ns < 0) return false;
  const int64_t stamp = int64_t(sec) * 1000000000LL + nanosec;
  return stamp - now_ns <= 50000000LL && now_ns - stamp < 1000000000LL;
}

// Each publisher samples independently. Validate one message at a time.
inline std::vector<double> feedback_positions(const char *source,
    const std::vector<std::string> &wanted, const std::vector<std::string> &names,
    const std::vector<double> &positions) {
  try {
    return ordered_motion_values(wanted, names, positions);
  } catch (const std::runtime_error &e) {
    throw std::runtime_error(std::string(source) + " 反馈无效：" + e.what());
  }
}
}

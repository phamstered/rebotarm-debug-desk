#pragma once
#include "easy_debug_bridge/motor_control_core.hpp"
#include <algorithm>
#include <vector>

namespace easy_debug_bridge {
struct TrajectoryDriveRuntime {
  bool managed{}, active{}, ready{}, inhibited{}, switch_hold{};
  uint8_t mode{motor_v2::mit};
  uint32_t mask{}, epoch{}, lease{};
  uint64_t boot{}, source{};
  double speed{};
  std::string identification{"none"};
  bool gravity_profiles{}, gravity_table{}, gravity_table_hold{};
  std::string gravity_identity() const {
    if (!gravity_profiles || !managed || mask != 127 ||
        (identification != "gravity" && identification != "gravity_pos_vel")) return {};
    return std::to_string(boot) + ":" + std::to_string(epoch) + ":" +
           std::to_string(source) + ":" + std::to_string(lease);
  }
  bool valid() const {
    const bool preset_ok = identification == "none" ||
      (identification == "gravity_pos_vel" && gravity_profiles && managed && mask == 127 &&
       mode == motor_v2::pos_vel && lease) ||
      (managed && mode == motor_v2::mit &&
        ((identification == "gravity" && mask == 127) || identification == "friction"));
    return preset_ok && (mode == motor_v2::mit || mode == motor_v2::pos_vel) &&
        motor_v2::mask_valid(mask) && std::isfinite(speed) && speed > 0 &&
        (!managed || (boot && epoch && source));
  }
};

struct TrajectoryDriveCore {
  bool discovered{}, have{};
  TrajectoryDriveRuntime runtime;
  motor_v2::Time received{};
  void observe(const TrajectoryDriveRuntime &next, motor_v2::Time now) {
    discovered = true;
    have = next.valid();
    if (have) { runtime = next; received = now; }
  }
  void invalidate() { discovered = true; have = false; }
  bool fresh(motor_v2::Time now) const {
    return have && now >= received && now - received < std::chrono::milliseconds(500);
  }
  bool holding(const motor_v2::Cache &firmware, motor_v2::Time now,
               motor_v2::Time requested = {}) const {
    if (!fresh(now) || !runtime.managed || !runtime.active || !firmware.fresh(now)) return false;
    if (requested != motor_v2::Time{} && (received < requested || firmware.received <= requested)) return false;
    const auto &s = firmware.status;
    // A healthy plugin freezes its target while continuing the command stream.
    // POS_VEL remains TRACK with a live lease; MIT publishes HOLD. Require the
    // same independent firmware admission as motion, plus the frozen latch.
    if (runtime.switch_hold && runtime.ready && !runtime.inhibited)
      return firmware_error(firmware, now).empty() &&
          s.mode == (runtime.mode == motor_v2::pos_vel ? 1 : 0);
    if (!runtime.inhibited || runtime.ready) return false;
    // A terminal plugin inhibit cannot resume old JTC targets. Prove energized
    // HOLD independently; neither a Trigger ACK nor output-off proves HOLD.
    return s.protocol_version == 4 && s.boot_id == runtime.boot && s.control_epoch == runtime.epoch &&
        s.mode == 0 && !s.disabled_verified && !s.switching && !s.lease_id &&
        s.owner_source_id == (runtime.mode == motor_v2::pos_vel ? runtime.source : 0) &&
        (s.fault_code == 0 || s.fault_code == 11) && s.enabled_joint_mask == runtime.mask &&
        s.selected_joint_mask == runtime.mask && s.actual(runtime.mask, runtime.mode);
  }
  std::string error(const motor_v2::Cache &firmware, motor_v2::Time now,
                    uint32_t required_mask, bool controllers_fresh, bool effort_active) const {
    if (!motor_v2::mask_valid(required_mask)) return "轨迹关节掩码无效";
    if (!discovered) {
      return firmware.mit_allowed(now) ? "" : "旧轨迹栈仅允许新鲜、无 V2 占用的整组 MIT";
    }
    if (!fresh(now)) return "轨迹驱动会话状态缺失或过期";
    if (runtime.gravity_table_hold) return "桌面净空不足，驱动已请求锁存保持。请核验停稳，可靠支撑后失能并重建会话";
    if (runtime.switch_hold) return "轨迹驱动已锁存保持（hold_for_switch），请在可靠支撑后退出并重建控制会话";
    if (!runtime.active || !runtime.ready || runtime.inhibited) return "轨迹驱动未就绪或已中断";
    if ((runtime.mask & required_mask) != required_mask) return "轨迹请求包含控制会话之外的关节";
    if (!runtime.managed)
      return runtime.mode == motor_v2::mit && firmware.mit_allowed(now) ? "" : "旧硬件实例不能执行 POS_VEL 轨迹";
    if (auto reason = firmware_error(firmware, now); !reason.empty()) return reason;
    if (runtime.mode == motor_v2::pos_vel && (!controllers_fresh || effort_active))
      return "POS_VEL 轨迹要求新鲜 Controller 状态且无 effort 控制器占用";
    return "";
  }
  bool verified_gravity(const motor_v2::Cache &firmware, motor_v2::Time now, bool controllers_fresh,
                        bool effort_active, uint8_t profile) const {
    const bool pos_vel = profile == 7 || profile == 8;
    if (profile < 4 || profile > 8 || !discovered || !have || !runtime.managed || !controllers_fresh ||
        !error(firmware, now, 127, controllers_fresh, effort_active).empty() ||
        !runtime.gravity_table || (profile >= 6 && !runtime.gravity_profiles)) return false;
    if (!pos_vel) return runtime.mode == motor_v2::mit && runtime.identification == "gravity";
    const auto &s = firmware.status;
    return runtime.mode == motor_v2::pos_vel && runtime.identification == "gravity_pos_vel" &&
           s.pos_vel_supported_mask == 127 && s.verified_joint_mask == 127 && s.mode == 1 &&
           s.operation_state == 2 && !s.reject_code && s.last_command_sequence;
  }
  // A latched POS_VEL hold still reports TRACK. This is terminal evidence
  // only, never authority to start motion or renew the action lease.
  bool verified_gravity_table_hold(const motor_v2::Cache &firmware, motor_v2::Time now,
      bool controllers_fresh, bool effort_active, uint8_t profile) const {
    const auto &s = firmware.status;
    return (profile == 7 || profile == 8) && controllers_fresh && !effort_active &&
        runtime.mode == motor_v2::pos_vel && runtime.identification == "gravity_pos_vel" &&
        runtime.gravity_profiles && runtime.gravity_table && runtime.gravity_table_hold &&
        runtime.switch_hold && runtime.ready && !runtime.inhibited && runtime.mask == 127 &&
        holding(firmware, now) && s.verified_joint_mask == 127 &&
        s.operation_state == 2 && !s.reject_code && s.last_command_sequence;
  }
  std::string firmware_error(const motor_v2::Cache &firmware, motor_v2::Time now) const {
    if (!firmware.fresh(now)) return "轨迹需要新鲜固件模式反馈";
    const auto &s = firmware.status;
    if (s.protocol_version != 4 || s.boot_id != runtime.boot || s.control_epoch != runtime.epoch ||
        s.switching || s.operation_state == 1 || s.fault_code || s.error_code || s.disabled_verified ||
        (s.mode != 0 && s.mode != 1) || s.enabled_joint_mask != runtime.mask || s.selected_joint_mask != runtime.mask)
      return "轨迹驱动身份、实际使能范围或固件状态不匹配";
    if (runtime.mode == motor_v2::mit) {
      if (runtime.lease || s.lease_id || s.owner_source_id || !s.actual(127, motor_v2::mit))
        return "MIT 轨迹需要整组模式读回和已释放的 V2 控制权";
    } else {
      if (!runtime.lease || runtime.lease != s.lease_id || runtime.source != s.owner_source_id ||
          !s.actual(runtime.mask, motor_v2::pos_vel) || (s.pos_vel_supported_mask & runtime.mask) != runtime.mask)
        return "POS_VEL 轨迹租约、实际模式或能力不匹配";
      for (size_t i = 0; i < 7; ++i)
        if ((runtime.mask & (1u << i)) && runtime.speed > s.velocity_limit_max[i] + 1e-7)
          return "POS_VEL 轨迹速度上限超过固件验证值";
    }
    return "";
  }
  std::vector<double> velocity_limits(const std::vector<std::string> &names,
                                     std::vector<double> limits, double gripper_scale) const {
    if (!have || !runtime.managed || runtime.mode != motor_v2::pos_vel) return limits;
    if (names.size() != limits.size()) throw std::runtime_error("轨迹速度约束长度不匹配");
    for (size_t i = 0; i < names.size(); ++i) {
      const bool gripper = names[i] == "gripper_finger_left_joint";
      if (!gripper && (names[i].size() != 6 || names[i].substr(0, 5) != "joint" || names[i][5] < '1' || names[i][5] > '6'))
        throw std::runtime_error("未知轨迹关节，不能转换驱动速度上限");
      const double scale = gripper ? std::abs(gripper_scale) : 1.;
      if (!std::isfinite(scale) || scale <= 0 || !std::isfinite(limits[i]) || limits[i] <= 0)
        throw std::runtime_error("轨迹速度上限或夹爪标定无效");
      limits[i] = std::min(limits[i], runtime.speed * scale);
    }
    return limits;
  }
};
}  // namespace easy_debug_bridge

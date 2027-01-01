#pragma once
#include "easy_debug_bridge/motor_control_core.hpp"
#include <sstream>

namespace easy_debug_bridge::motor_parameters {
// Fixed ReadMotorParameters.srv contract. A caller cannot choose the CAN ID,
// register list or payload. Raw words keep uint32 and float32 bit-exact.
inline constexpr std::array<uint8_t, 24> ids{
    4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 28, 31, 32, 33, 34, 36};
using Codes = std::array<uint8_t, ids.size()>;
using Words = std::array<uint32_t, ids.size()>;

inline bool integer_register(uint8_t rid) {
  return rid == 7 || rid == 8 || rid == 9 || rid == 13 || rid == 14 || rid == 36;
}

struct Scan {
  uint64_t snapshot_id, boot_id;
  uint32_t epoch, sequence;
  motor_v2::Time started;
  uint8_t page{};
  uint32_t duration_ms{};
  std::array<Codes, 7> results{};
  std::array<Words, 7> words{};

  void check(const motor_v2::Cache &cache, motor_v2::Time now) const {
    cache.require_identity(boot_id, epoch, now);
    const auto &s = cache.status;
    if (s.last_command_sequence != sequence)
      throw std::runtime_error("采集期间控制指令已变化，请重新读取");
    // A boot-time STOP need not have a V1 DISABLE sequence. The firmware
    // independently requires fresh physical DISABLED replies from every axis.
    if (s.mode != motor_v2::disable || s.enabled_joint_mask || s.lease_id || s.switching ||
        s.operation_state == 1 || s.fault_code)
      throw std::runtime_error("读取参数需要七轴失能、无控制租约、无故障且未在切换模式");
    if (now - started >= std::chrono::seconds(9))
      throw std::runtime_error("七轴参数采集超时，请检查固件与 CAN 总线");
  }

  template<class Reply> bool accept(const Reply &r) {
    if (r.snapshot_id != snapshot_id || r.boot_id != boot_id || r.control_epoch != epoch ||
        r.command_sequence != sequence || r.page != page || page > 7)
      throw std::runtime_error("电机参数快照身份或页码不一致");
    switch (r.state) {
      case 1:  // PENDING. Only the first request starts a scan.
        if (page > 1) throw std::runtime_error("电机参数快照状态倒退");
        page = 1;
        return false;
      case 2: break;
      case 3: throw std::runtime_error("固件正在为另一请求读取参数");
      case 4: throw std::runtime_error("固件尚未收到七轴新鲜的失能反馈，或正在执行维护");
      case 5: throw std::runtime_error("电机参数快照已失效，请重新读取");
      case 6: throw std::runtime_error("固件拒绝了参数读取请求，请核对接口版本");
      case 7: throw std::runtime_error("固件已中止采集，请检查七轴失能状态和通信");
      default: throw std::runtime_error("未知的参数采集状态");
    }
    if (!page || r.register_ids != ids || r.duration_ms > 6000 ||
        (page > 1 && duration_ms != r.duration_ms))
      throw std::runtime_error("电机参数寄存器清单或采集时间不一致");
    for (size_t i = 0; i < ids.size(); ++i) {
      const auto result = r.results[i];
      const auto word = r.raw_values[i];
      const bool nonfinite = !integer_register(ids[i]) && (word & 0x7f800000U) == 0x7f800000U;
      if (!result || result > 4 || (result == 4) != nonfinite ||
          ((result == 2 || result == 3) && word != 0))
        throw std::runtime_error("电机参数结果与原始读数不一致");
    }
    duration_ms = r.duration_ms;
    results[page - 1] = r.results;
    words[page - 1] = r.raw_values;
    return ++page == 8;
  }

  std::string json() const {
    if (page != 8) throw std::runtime_error("电机参数快照尚未完成");
    std::ostringstream out;
    const auto array = [&out](const auto &values) {
      out << '[';
      for (size_t i = 0; i < values.size(); ++i) out << (i ? "," : "") << +values[i];
      out << ']';
    };
    out << "{\"snapshot_id\":\"" << snapshot_id << "\",\"boot_id\":\"" << boot_id
        << "\",\"control_epoch\":" << epoch << ",\"command_sequence\":" << sequence
        << ",\"duration_ms\":" << duration_ms << ",\"register_ids\":";
    array(ids);
    out << ",\"motors\":[";
    for (size_t i = 0; i < 7; ++i) {
      out << (i ? "," : "") << "{\"joint\":" << i + 1 << ",\"results\":";
      array(results[i]);
      out << ",\"raw_values\":";
      array(words[i]);
      out << '}';
    }
    out << "]}";
    return out.str();
  }
};
}  // namespace easy_debug_bridge::motor_parameters

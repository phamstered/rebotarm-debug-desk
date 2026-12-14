#pragma once

#include <chrono>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace easy_debug_bridge {

// Only ordinary, non-selectable, tokenized RGBD is eligible. Control, Image,
// tracked targets and pick seeds retain their original reliable delivery.
class QuicPreview {
 public:
  enum class Result { use_websocket, queued, dropped };
  using Clock = std::chrono::steady_clock;
  virtual ~QuicPreview() = default;
  virtual std::string offer_json() const = 0;
  virtual Result send(uint64_t sequence, const std::vector<uint8_t>& frame,
                      Clock::time_point deadline) noexcept = 0;
#ifdef REBOTARM_QUIC
  static std::unique_ptr<QuicPreview> listen() noexcept;
#else
  static std::unique_ptr<QuicPreview> listen() noexcept { return nullptr; }
#endif
};

}  // namespace easy_debug_bridge

#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <utility>
#include <vector>
#include <zlib.h>

namespace easy_debug_bridge::preview_packets {

constexpr size_t chunk = 1100;
constexpr size_t group = 12;
constexpr size_t header = 36;
constexpr size_t limit = 8 * 1024 * 1024;

inline void put(uint8_t* out, uint64_t value, size_t size) {
  while (size) {
    out[--size] = uint8_t(value);
    value >>= 8;
  }
}

// One reusable frame per sender. Each QUIC_BUFFER pair describes a single
// datagram, with its payload pointing into frame storage or an XOR stripe.
// prepare/submit share a single writer. Only complete() runs on the I/O worker.
template<class Buffer>
class Batch {
 public:
  bool busy() const noexcept { return pending_.load() != 0; }
  void complete() noexcept { --pending_; }

  // Encode directly into the retained buffer. A result equal to the original
  // size requests raw delivery. The caller's input may expire after prepare.
  template<class Encode>
  bool prepare(uint64_t sequence, uint64_t time_us, const std::vector<uint8_t>& original,
               Encode encode) {
    if (busy()) return false;
    ready_ = 0;
    if (!sequence || !time_us || original.empty() || original.size() > limit) return false;
    if (encoded_.size() < original.size()) encoded_.resize(original.size());
    const size_t bytes = encode(encoded_.data(), original.size());
    if (!bytes || bytes > original.size()) return false;
    const bool compressed = bytes < original.size();
    if (!compressed) std::memcpy(encoded_.data(), original.data(), bytes);

    const size_t count = (bytes + chunk - 1) / chunk;
    const size_t groups = (count + group - 1) / group;
    if (packets_.size() < count + groups) packets_.resize(count + groups);
    if (parity_.size() < groups) parity_.resize(groups);
    std::array<uint8_t, header> prefix{};
    std::memcpy(prefix.data(), "RQD1", 4);
    put(prefix.data() + 4, sequence, 8);
    put(prefix.data() + 12, time_us, 8);
    put(prefix.data() + 20, bytes, 4);
    put(prefix.data() + 24, original.size(), 4);
    put(prefix.data() + 28, ::crc32(0, original.data(), original.size()), 4);
    prefix[34] = compressed;
    auto append = [&](size_t index, bool parity, uint8_t* body, size_t size) {
      auto& packet = packets_[ready_++];
      packet.prefix = prefix;
      put(packet.prefix.data() + 32, index, 2);
      packet.prefix[35] = parity;
      packet.buffers[0] = {uint32_t(header), packet.prefix.data()};
      packet.buffers[1] = {uint32_t(size), body};
    };
    for (size_t first = 0; first < count; first += group) {
      auto& stripe = parity_[first / group];
      stripe.fill(0);
      for (size_t i = first; i < std::min(count, first + group); ++i) {
        const auto n = std::min(chunk, bytes - i * chunk);
        auto* body = encoded_.data() + i * chunk;
        for (size_t j = 0; j < n; ++j) stripe[j] ^= body[j];
        append(i, false, body, n);
      }
      append(first, true, stripe.data(), chunk);
    }
    return true;
  }

  template<class Emit>
  bool submit(Emit emit) noexcept {
    if (!ready_ || busy()) return false;
    const auto count = std::exchange(ready_, 0);
    pending_ = count;  // A callback may run before DatagramSend returns.
    for (size_t i = 0; i < count; ++i) {
      if (!emit(packets_[i].buffers.data())) {
        pending_ -= count - i;  // Accepted items still own their memory.
        return false;
      }
    }
    return true;
  }

 private:
  struct Datagram {
    std::array<uint8_t, header> prefix;
    std::array<Buffer, 2> buffers;
  };
  std::vector<Datagram> packets_;
  std::vector<std::array<uint8_t, chunk>> parity_;
  std::vector<uint8_t> encoded_;
  std::atomic<size_t> pending_{0};
  size_t ready_ = 0;
};

}  // namespace easy_debug_bridge::preview_packets

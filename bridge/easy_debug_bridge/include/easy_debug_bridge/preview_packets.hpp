#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <vector>
#include <zlib.h>

namespace easy_debug_bridge::preview_packets {

constexpr size_t chunk = 1100;
constexpr size_t group = 12;
constexpr size_t header = 36;
constexpr size_t limit = 8 * 1024 * 1024;
using Packet = std::array<uint8_t, header + chunk>;

inline void put(uint8_t* out, uint64_t value, size_t size) {
  while (size) {
    out[--size] = uint8_t(value);
    value >>= 8;
  }
}

// All fields big endian. A parity packet carries the first chunk index of
// its group. Final data chunks are implicitly zero-padded for XOR only.
template<class Emit>
bool packetize(uint64_t sequence, uint64_t time_us, const std::vector<uint8_t>& encoded,
               const std::vector<uint8_t>& original, bool compressed, Emit emit) {
  if (!sequence || !time_us || encoded.empty() || encoded.size() > original.size() ||
      original.size() > limit || (!compressed && encoded.size() != original.size())) return false;
  Packet p{};
  auto* b = p.data();
  std::memcpy(b, "RQD1", 4);
  put(b + 4, sequence, 8);
  put(b + 12, time_us, 8);
  put(b + 20, encoded.size(), 4);
  put(b + 24, original.size(), 4);
  put(b + 28, ::crc32(0, original.data(), original.size()), 4);
  b[34] = compressed;
  const size_t count = (encoded.size() + chunk - 1) / chunk;
  for (size_t first = 0; first < count; first += group) {
    std::array<uint8_t, chunk> parity{};
    for (size_t i = first; i < std::min(count, first + group); ++i) {
      const auto n = std::min(chunk, encoded.size() - i * chunk);
      put(b + 32, i, 2);
      b[35] = 0;
      std::memcpy(b + header, encoded.data() + i * chunk, n);
      for (size_t j = 0; j < n; ++j) parity[j] ^= b[header + j];
      if (!emit(b, header + n)) return false;
    }
    put(b + 32, first, 2);
    b[35] = 1;
    std::memcpy(b + header, parity.data(), chunk);
    if (!emit(b, p.size())) return false;
  }
  return true;
}

}  // namespace easy_debug_bridge::preview_packets

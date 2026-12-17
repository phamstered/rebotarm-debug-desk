#pragma once

#include "easy_debug_bridge/rgbd_core.hpp"

#include <algorithm>
#include <chrono>

namespace easy_debug_bridge::delivery {

// RGBD and ordinary Image use separate producers on the split preview socket.
// Give a coincident frame a short chance to drain before dropping its peer.
// The lock and the TCP queue share one budget. Never sleep holding the writer.
template<class Lock, class QueuedBytes, class Now, class SleepUntil>
bool acquire_preview_writer(Lock &writer, std::chrono::steady_clock::time_point deadline,
                            QueuedBytes queued_bytes, Now now, SleepUntil sleep_until) {
  using namespace std::chrono_literals;
  auto at = now();
  const auto stop = at + 4ms;
  while (at <= stop && preview_write_fits(at, deadline)) {
    if (writer.try_lock()) {
      if (queued_bytes() <= 128 * 1024) return true;
      writer.unlock();
    }
    at = now();
    const auto retry = std::min(stop, at + 500us);
    if (retry <= at || !preview_write_fits(retry, deadline)) break;
    sleep_until(retry);
    at = now();
  }
  return false;
}

}  // namespace easy_debug_bridge::delivery

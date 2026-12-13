#pragma once

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <deque>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace easy_debug_bridge::delivery {
using Clock = std::chrono::steady_clock;
using Time = Clock::time_point;
using Pixels = std::shared_ptr<const std::vector<uint8_t>>;

struct Message {
  Time queued;
  std::string text;
  std::string topic;  // Empty for ordered messages, including hardware fault edges.
  Pixels pixels;
  std::optional<Time> motor_generated;

  size_t size() const { return pixels ? pixels->size() : text.size(); }
};

struct Stats {
  size_t peak_bytes{}, peak_messages{};
  uint64_t sent{}, coalesced{}, dropped{}, max_queue_us{}, max_write_us{};
};

// All operations run under a single session's mutex. Never perform transport
// I/O under that mutex. The two budgets prevent telemetry from consuming the
// space reserved for ordered replies, task events and safety feedback.
class Outbox {
 public:
  static constexpr size_t ordered_limit = 128, streams_limit = 64;
  static constexpr size_t ordered_bytes = 16 * 1024 * 1024, streams_bytes = 32 * 1024 * 1024;
  enum class Result { queued, skipped, overflow };

  Result push(Message next) {
    const size_t size = next.size();
    if (next.topic.empty()) {
      if (ordered_.size() >= ordered_limit || size > ordered_bytes - ordered_size_)
        return Result::overflow;
      ordered_size_ += size;
      ordered_.push_back(std::move(next));
    } else {
      const auto old = find(next.topic);
      if (old != streams_.end()) {
        streams_size_ -= old->size();
        if (size <= streams_bytes - streams_size_) {
          // Keep the original service position to avoid starving hot topics.
          *old = std::move(next);
          streams_size_ += size;
          ++stats.coalesced;
          record_peak();
          return Result::queued;
        }
        streams_.erase(old);  // Don't deliver a superseded frame on overflow.
        ++stats.dropped;
      }
      if (streams_.size() >= streams_limit || size > streams_bytes - streams_size_) {
        ++stats.dropped;
        return Result::skipped;
      }
      streams_size_ += size;
      streams_.push_back(std::move(next));
    }
    record_peak();
    return Result::queued;
  }

  void discard(const std::string &topic) {
    auto old = find(topic);
    if (old != streams_.end()) {
      streams_size_ -= old->size();
      streams_.erase(old);
    }
  }

  // Ordered events have priority, with a bounded burst for fairness.
  Message pop(Time now) {
    const bool urgent = streams_.empty() || (!ordered_.empty() && burst_ < 8);
    auto &queue = urgent ? ordered_ : streams_;
    auto &used = urgent ? ordered_size_ : streams_size_;
    burst_ = urgent ? std::min(8U, burst_ + 1) : 0;
    Message next = std::move(queue.front());
    queue.pop_front();
    used -= next.size();
    stats.max_queue_us = std::max(stats.max_queue_us, elapsed(next.queued, now));
    return next;
  }

  void sent(Time start, Time end) {
    ++stats.sent;
    stats.max_write_us = std::max(stats.max_write_us, elapsed(start, end));
  }

  size_t bytes() const { return ordered_size_ + streams_size_; }
  size_t count() const { return ordered_.size() + streams_.size(); }
  Stats stats;

 private:
  void record_peak() {
    stats.peak_bytes = std::max(stats.peak_bytes, bytes());
    stats.peak_messages = std::max(stats.peak_messages, count());
  }
  static uint64_t elapsed(Time start, Time end) {
    return std::chrono::duration_cast<std::chrono::microseconds>(end - start).count();
  }
  std::deque<Message>::iterator find(const std::string &topic) {
    return std::find_if(streams_.begin(), streams_.end(), [&](const auto &m) { return m.topic == topic; });
  }
  std::deque<Message> ordered_, streams_;
  size_t ordered_size_{}, streams_size_{};
  unsigned burst_{};
};
}  // namespace easy_debug_bridge::delivery

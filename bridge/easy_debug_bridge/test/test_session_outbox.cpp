#include "easy_debug_bridge/session_outbox.hpp"
#include <cassert>
#include <chrono>
#include <iostream>

using namespace easy_debug_bridge::delivery;
using namespace std::chrono_literals;
using Result = Outbox::Result;

int main() {
  const auto t = Clock::now();
  Outbox box;
  auto push = [&](std::string text, std::string topic = "") {
    return box.push({t, std::move(text), std::move(topic), {}, {}});
  };
  assert(push("old", "joint") == Result::queued);
  assert(push("latest", "joint") == Result::queued);
  assert(box.stats.coalesced == 1 && box.bytes() == 6 && box.count() == 1);
  assert(push("fault") == Result::queued);
  assert(box.push({t, "ack", {}, {}, t}) == Result::queued);
  assert(box.pop(t+1ms).text == "fault");
  assert(box.pop(t+2ms).motor_generated == t);
  assert(box.pop(t+3ms).text == "latest");
  assert(!box.count() && !box.bytes() && box.stats.max_queue_us == 3000);
  box.sent(t, t+7ms);
  assert(box.stats.sent == 1 && box.stats.max_write_us == 7000);

  const auto frame = std::make_shared<const std::vector<uint8_t>>(1024);
  assert(box.push({t, {}, "camera", frame, {}}) == Result::queued);
  assert(push("x", "tiny") == Result::queued);
  box.discard("camera");
  assert(box.count() == 1 && box.bytes() == 1);
  assert(box.pop(t).topic == "tiny");
  for (size_t i = 0; i < Outbox::streams_limit; ++i)
    assert(push("data", std::to_string(i)) == Result::queued);
  assert(push("lost", "extra") == Result::skipped);
  assert(push("newest", "0") == Result::queued);
  for (size_t i = 0; i < Outbox::ordered_limit; ++i)
    assert(push(std::to_string(i)) == Result::queued);
  assert(push("overflow") == Result::overflow);
  assert(box.stats.peak_messages == Outbox::streams_limit + Outbox::ordered_limit);
  for (int i = 0; i < 8; ++i) assert(box.pop(t).text == std::to_string(i));
  assert(box.pop(t).text == "newest");
  assert(box.pop(t).text == "8");

  Outbox limits;
  assert(limits.push({t, std::string(Outbox::ordered_bytes, 'a'), {}, {}, {}}) == Result::queued);
  assert(limits.push({t, "x", {}, {}, {}}) == Result::overflow);
  assert(limits.pop(t).size() == Outbox::ordered_bytes);
  assert(limits.push({t, "old", "test", {}, {}}) == Result::queued);
  assert(limits.push({t, std::string(Outbox::streams_bytes+1, 'a'), "test", {}, {}}) == Result::skipped);
  assert(!limits.count() && !limits.bytes() && limits.stats.dropped == 2);
  std::cout << "Session outbox limits, ordering, coalescing, cancellation and accounting passed\n";
}

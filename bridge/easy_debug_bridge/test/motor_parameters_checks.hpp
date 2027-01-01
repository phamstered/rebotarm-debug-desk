#pragma once
#include "easy_debug_bridge/motor_parameters_core.hpp"
#include <cassert>

inline void check_parameter_scan() {
  using namespace easy_debug_bridge::motor_parameters;
  struct Reply {
    uint64_t snapshot_id, boot_id;
    uint32_t control_epoch, command_sequence;
    uint8_t page{}, state{1};
    uint32_t duration_ms{701};
    Codes register_ids{ids}, results{};
    Words raw_values{};
  };
  const auto now = Clock::now();
  auto status = fixture();
  status.disabled_verified = false; // no artificial V1 DISABLE at startup
  Cache cache;
  assert(cache.observe(status, now));
  Scan scan{UINT64_MAX, status.boot_id, status.control_epoch, 0, now};
  scan.check(cache, now);
  assert(rejects([&] { scan.check(cache, now + std::chrono::seconds(1)); }));
  for (int i = 0; i < 8; ++i) {
    auto copy = cache;
    auto &s = copy.status;
    switch (i) {
      case 0: s.boot_id++; break;
      case 1: s.control_epoch++; break;
      case 2: s.last_command_sequence++; break;
      case 3: s.lease_id = 7; break;
      case 4: s.mode = 0; break;
      case 5: s.fault_code = 1; break;
      case 6: s.switching = true; break;
      default: s.enabled_joint_mask = 64; break;
    }
    assert(rejects([&] { scan.check(copy, now); }));
  }
  Reply reply{UINT64_MAX, status.boot_id, status.control_epoch, 0};
  assert(!scan.accept(reply) && scan.page == 1);
  reply.page = 1;
  assert(!scan.accept(reply) && scan.page == 1);
  reply.state = 2;
  reply.results.fill(1);
  reply.raw_values[3] = UINT32_MAX;
  reply.raw_values[2] = 0x7fc00000u;
  reply.results[2] = 4;
  reply.results[1] = 2;
  for (int i = 0; i < 10; ++i) {
    auto wrong = reply;
    switch (i) {
      case 0: wrong.page++; break;
      case 1: wrong.snapshot_id--; break;
      case 2: wrong.boot_id++; break;
      case 3: wrong.register_ids[3] = 10; break;
      case 4: wrong.results[3] = 4; break;
      case 5: wrong.raw_values[1] = 1; break;
      case 6: wrong.results[0] = 5; break;
      case 7: wrong.results[2] = 1; break;
      case 8: wrong.state = 7; break;
      default: wrong.command_sequence++; break;
    }
    assert(rejects([&] { scan.accept(wrong); }));
  }
  for (uint8_t i = 1; i <= 7; ++i) {
    assert(rejects([&] { scan.json(); }));
    reply.page = i;
    if (i > 1) {
      ++reply.duration_ms;
      assert(rejects([&] { scan.accept(reply); }));
      --reply.duration_ms;
    }
    assert(scan.accept(reply) == (i == 7));
  }
  assert(scan.json().find("\"snapshot_id\":\"18446744073709551615\"") != std::string::npos);
  assert(scan.json().find("\"joint\":7,\"results\":[1,2,4,1") != std::string::npos);
  assert(scan.json().find("\"raw_values\":[0,0,2143289344,4294967295") != std::string::npos);
}

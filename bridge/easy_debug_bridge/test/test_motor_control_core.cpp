#ifdef NDEBUG
#undef NDEBUG  // Run host assertions in Release colcon tests too.
#endif
#include "easy_debug_bridge/motor_control_core.hpp"
#include "motor_delivery_checks.hpp"
#include <cassert>
#include <functional>
#include <limits>
using namespace easy_debug_bridge::motor_v2;
static bool rejects(const std::function<void()> &fn) { try { fn(); return false; } catch (const std::exception &) { return true; } }
static Status fixture() {
  Status s; s.protocol_version=2; s.boot_id=123; s.control_epoch=7; s.stamp_ns=100;
  s.mode=3; s.disabled_verified=true; s.verified_joint_mask=all_joints; s.pos_vel_supported_mask=0x3f;
  s.control_modes.fill(mit); s.velocity_limit_max.fill(2); s.position_min.fill(-3); s.position_max.fill(3);
  return s;
}
#include "motor_parameters_checks.hpp"
static void check_command_stream() {
  const auto start = Clock::now(); Cache cache; auto status = fixture();
  status.control_modes[0] = pos_vel; status.owner_source_id = 55;
  status.lease_id = 9; status.selected_joint_mask = 1; status.mode = 1;
  Command command; command.boot = status.boot_id; command.epoch = status.control_epoch;
  command.source = 55; command.lease = 9; command.mask = 1; command.mode = 1;
  command.position[0] = 0.25f; command.velocity_limit[0] = 0.1f;
  CommandStream stream;
  assert(!stream.due(cache, start));
  assert(cache.observe(status, start));
  stream.renew(cache, command, start); stream.published(start);
  assert(!stream.due(cache, start + std::chrono::milliseconds(19)));
  unsigned publications = 0;
  // One minute at a fixed (already reached) target. Client jitter exceeds the
  // firmware's 100 ms frame deadline, but stays within its own 250 ms deadline.
  for (int ms = 20; ms <= 60000; ms += 20) {
    const auto now = start + std::chrono::milliseconds(ms);
    ++status.stamp_ns; assert(cache.observe(status, now));
    if (ms % 180 == 0) stream.renew(cache, command, now);
    auto next = stream.due(cache, now); assert(next);
    assert(next->mode == 1 && next->position == command.position && next->lease == 9);
    stream.published(now); ++publications;
  }
  assert(publications == 3000);
  const auto renewed = start + std::chrono::seconds(61);
  ++status.stamp_ns; assert(cache.observe(status, renewed));
  // Use a new stream so expired state is never silently revived.
  stream.clear(); stream.renew(cache, command, renewed); stream.published(renewed);
  assert(stream.due(cache, renewed + std::chrono::milliseconds(249)));
  assert(rejects([&]{stream.due(cache, renewed + std::chrono::milliseconds(250));}));
  assert(rejects([&]{stream.renew(cache, command, renewed + std::chrono::milliseconds(250));}));
  for (int failure = 0; failure < 8; ++failure) {
    auto bad = cache; stream.clear(); stream.renew(cache, command, renewed);
    if (failure == 0) bad.status.lease_id = 0;
    if (failure == 1) ++bad.status.boot_id;
    if (failure == 2) ++bad.status.control_epoch;
    if (failure == 3) bad.status.fault_code = 11;
    if (failure == 4) bad.status.switching = true;
    if (failure == 5) bad.status.control_modes[0] = mit;
    if (failure == 6) bad.have = false;
    if (failure == 7) bad.status.owner_source_id++;
    assert(rejects([&]{stream.due(bad, renewed + std::chrono::milliseconds(20));}));
  }
  stream.clear();
  assert(!stream.due(cache, renewed + std::chrono::milliseconds(20))); // STOP/disconnect fence
}
static void check_fault_recovery() {
  const auto now=Clock::now(); Cache c; auto s=fixture();
  s.protocol_version=3;s.fault_code=7;s.disabled_verified=false;s.control_modes[2]=pos_vel;
  assert(c.observe(s,now));
  Transaction t;t.action=5;t.boot=123;t.epoch=7;t.source=55;t.mask=4;t.operation=9;t.disable_sequence=12;t.initial_stamp=s.stamp_ns;
  t.validate_start(c,now);assert(!t.stopped(c,now));
  s.stamp_ns++;s.last_command_sequence=12;assert(c.observe(s,now));assert(t.stopped(c,now));
  t.deadline=now+std::chrono::seconds(4);t.stage=Stage::Service;
  for(int i=0;i<9;++i) {
    auto bad=t;
    if(i==0)bad.action=1;if(i==1)bad.stage=Stage::Readback;
    if(i==8)bad.deadline=now+std::chrono::milliseconds(100);
    assert(!bad.retry_stop_proof(i==2,i==3?8:3,i==4?10:9,i==5?8:7,i==6?1:0,
        i==7?now+std::chrono::seconds(4):now));
  }
  assert(t.retry_stop_proof(false,3,9,7,0,now));
  assert(t.stage==Stage::Stop && !t.stopped(c,now+std::chrono::milliseconds(99)));
  assert(t.stopped(c,now+std::chrono::milliseconds(100)));
  assert(t.operation==9 && t.disable_sequence==12 && t.deadline==now+std::chrono::seconds(4));
  for(int i=0;i<7;++i) {
    auto bad=c;
    if(i==0)bad.status.protocol_version=2;if(i==1)bad.status.mode=1;if(i==2)bad.status.fault_code=11;
    if(i==3)bad.status.enabled_joint_mask=4;if(i==4)bad.status.lease_id=1;if(i==5)bad.status.switching=true;if(i==6)bad.have=false;
    assert(rejects([&]{t.validate_start(bad,now);}));assert(!t.stopped(bad,now+std::chrono::milliseconds(100)));
  }
  assert(rejects([&]{t.validate_start(c,now+std::chrono::seconds(1));}));
  s.stamp_ns++;s.control_epoch++;s.fault_code=0;s.disabled_verified=true;s.operation_id=9;s.operation_state=2;
  assert(c.observe(s,now));assert(!t.confirmed(c,now));t.stage=Stage::Readback;assert(t.confirmed(c,now));
  for(int i=0;i<10;++i) {
    auto bad=c;
    if(i==0)bad.status.fault_code=7;if(i==1)bad.status.operation_id=8;if(i==2)bad.status.error_code=1;
    if(i==3)bad.status.disabled_verified=false;if(i==4)bad.status.enabled_joint_mask=4;if(i==5)bad.status.lease_id=1;
    if(i==6)bad.status.owner_source_id=55;if(i==7)bad.status.selected_joint_mask=4;if(i==8)bad.status.boot_id++;
    if(i==9)bad.status.control_epoch=7;
    assert(!t.confirmed(bad,now));
  }
}
static void check_expired_lease_hold() {
  const auto now = Clock::now(); Cache cache; auto s = fixture();
  s.control_modes[0]=pos_vel;s.owner_source_id=55;s.selected_joint_mask=1;
  s.enabled_joint_mask=1;s.mode=0;s.disabled_verified=false;cache.observe(s,now);
  Command command;command.boot=s.boot_id;command.epoch=s.control_epoch;command.source=55;
  command.lease=9;command.mask=1;command.mode=1;
  assert(lease_expiry_hold(cache,command,now));
  cache.status.fault_code=11;assert(lease_expiry_hold(cache,command,now));cache.status.fault_code=0;
  assert(rejects([&]{validate_command(cache,command,now);})); // HOLD never renews a lease.
  for(int i=0;i<12;++i) {
    auto bad=cache;
    if(i==0)bad.have=false;if(i==1)bad.status.mode=1;if(i==2)bad.status.lease_id=9;
    if(i==3)bad.status.owner_source_id=56;if(i==4)bad.status.boot_id++;
    if(i==5)bad.status.control_epoch++;if(i==6)bad.status.enabled_joint_mask=0;
    if(i==7)bad.status.selected_joint_mask=2;if(i==8)bad.status.fault_code=7;
    if(i==9)bad.status.switching=true;if(i==10)bad.status.disabled_verified=true;
    if(i==11)bad.status.control_modes[0]=mit;
    assert(!lease_expiry_hold(bad,command,now));
  }
  assert(!lease_expiry_hold(cache,command,now+std::chrono::seconds(2)));
}
int main() {
  check_parameter_scan();
  {
    const auto now = Clock::now();
    Cache c;
    assert(!c.mit_masked_route(127, false, now));
    assert(rejects([&]{ c.mit_masked_route(1, true, now); }));
    for (uint8_t version : {2, 3, 4}) {
      auto s = fixture(); s.protocol_version = version; s.stamp_ns = version;
      assert(c.observe(s, now));
      if (version < 4) assert(rejects([&]{ c.mit_masked_route(1, true, now); }));
      else {
        for (uint32_t mask = 1; mask <= 127; ++mask) assert(c.mit_masked_route(mask, true, now));
        assert(rejects([&]{ c.mit_masked_route(1, false, now); }));
        assert(rejects([&]{ c.mit_masked_route(1, true, now + std::chrono::seconds(1)); }));
      }
    }
    auto running = c.status; running.mode = 1; running.disabled_verified = false;
    running.selected_joint_mask = running.enabled_joint_mask = 1; ++running.stamp_ns;
    assert(c.observe(running, now));
    assert(c.mit_masked_route(1, true, now));
    assert(rejects([&]{ c.mit_masked_route(3, true, now); }));
    running.mode = 3; running.enabled_joint_mask = 0; ++running.stamp_ns;
    assert(c.observe(running, now)); // STOP requested, no fresh proof yet.
    assert(rejects([&]{ c.mit_masked_route(3, true, now); }));
    running.disabled_verified = true; ++running.stamp_ns; assert(c.observe(running, now));
    assert(c.mit_masked_route(3, true, now));
    for (uint32_t mask : {0u, 128u, 255u}) assert(rejects([&]{ c.mit_masked_route(mask, true, now); }));
  }

  check_expired_lease_hold();
  check_fault_recovery();
  check_motor_delivery();
  check_command_stream();
  const auto now=Clock::now(); Cache c;
  assert(c.mit_allowed(now)); c.discovered(); assert(!c.mit_allowed(now));
  auto s=fixture(); assert(c.observe(s,now)); assert(c.mit_allowed(now));
  assert(!c.observe(s,now+std::chrono::milliseconds(900)));
  assert(!c.mit_allowed(now+std::chrono::seconds(1))); // duplicate stamps do not renew freshness
  s.stamp_ns++; s.control_modes[0]=pos_vel; s.owner_source_id=55; assert(c.observe(s,now));
  assert(!c.mit_allowed(now));
  Transaction t; t.action=1;t.requested_mode=pos_vel;t.boot=123;t.epoch=7;t.source=55;t.mask=1;t.operation=1;
  t.stop_sent_at=now;t.deadline=now+std::chrono::seconds(10);
  assert(!t.stop_retry_due(c,now+std::chrono::milliseconds(499)));
  assert(t.stop_retry_due(c,now+std::chrono::milliseconds(500)));
  for (const auto stage : {Stage::Service, Stage::Readback, Stage::Finished, Stage::Uncertain}) {
    auto copy=t;copy.stage=stage;assert(!copy.stop_retry_due(c,now+std::chrono::milliseconds(500)));
  }
  for (const auto action : {0,5}) { auto copy=t;copy.action=action;assert(!copy.stop_retry_due(c,now+std::chrono::milliseconds(500))); }
  for (int bad=0;bad<4;++bad) {
    auto copy=t;
    if(bad==0)copy.boot++;if(bad==1)copy.epoch++;
    if(bad==2)copy.deadline=now+std::chrono::seconds(1);
    if(bad==3)copy.stop_sent_at=now+std::chrono::milliseconds(1);
    assert(!copy.stop_retry_due(c,now+std::chrono::milliseconds(500)));
  }
  assert(!t.stop_retry_due(c,now+std::chrono::seconds(2))); // stale feedback
  t.initial_stamp=s.stamp_ns;t.disable_sequence=12;t.validate_start(c,now);
  assert(!t.stopped(c,now)); s.stamp_ns++;s.last_command_sequence=12;c.observe(s,now);assert(t.stopped(c,now));
  s.disabled_verified=false;s.stamp_ns++;c.observe(s,now);assert(!t.stopped(c,now));s.disabled_verified=true;
  s.enabled_joint_mask=1;s.stamp_ns++;c.observe(s,now);assert(!t.stopped(c,now));
  s.enabled_joint_mask=0;s.operation_id=1;s.operation_state=2;s.control_epoch=8;s.stamp_ns++;c.observe(s,now);
  assert(!t.confirmed(c,now));t.stage=Stage::Service;assert(!t.confirmed(c,now));
  t.stage=Stage::Readback;assert(t.confirmed(c,now)); // only post-service readback is terminal
  s.control_modes[0]=mit;s.stamp_ns++;c.observe(s,now);assert(!t.confirmed(c,now));
  s.control_modes[0]=pos_vel;s.stamp_ns++;c.observe(s,now);
  t.action=2;t.epoch=8;t.operation=2;t.initial_stamp=s.stamp_ns;t.admitted_lease=31;
  t.validate_start(c,now);s.lease_id=31;s.selected_joint_mask=1;s.operation_id=2;s.stamp_ns++;c.observe(s,now);
  assert(t.confirmed(c,now));s.lease_id=32;s.stamp_ns++;c.observe(s,now);assert(!t.confirmed(c,now));
  Command command;command.boot=123;command.epoch=8;command.source=55;command.lease=32;command.mask=1;command.mode=1;
  command.position[0]=1.2f;command.velocity_limit[0]=0.2f;validate_command(c,command,now);
  for(int failure=0;failure<10;++failure) {
    auto bad=command;
    if(failure==0)bad.boot++;if(failure==1)bad.epoch++;if(failure==2)bad.source++;
    if(failure==3)bad.lease++;if(failure==4)bad.mask=2;if(failure==5)bad.mode=2;
    if(failure==6)bad.velocity_limit[0]=0;if(failure==7)bad.position[0]=4;
    if(failure==8)bad.position[1]=1;if(failure==9)bad.velocity_limit[0]=std::numeric_limits<float>::quiet_NaN();
    assert(rejects([&]{validate_command(c,bad,now);}));
  }
  assert(rejects([&]{validate_command(c,command,now+std::chrono::seconds(1));}));
  s.position_min[0]=0.5f;s.position_max[0]=1.5f;s.stamp_ns++;c.observe(s,now);
  auto hold=command;hold.mode=0;hold.position.fill(0);validate_command(c,hold,now);
  hold.position[0]=1;assert(rejects([&]{validate_command(c,hold,now);}));
  s.lease_id=0;s.stamp_ns++;c.observe(s,now);assert(rejects([&]{validate_command(c,command,now);}));
  s.boot_id++;s.stamp_ns=1;c.observe(s,now);assert(rejects([&]{validate_command(c,command,now);}));
  assert(sequence_after(0,UINT32_MAX));assert(!sequence_after(UINT32_MAX,0));assert(!sequence_after(7,7));
  s=fixture();s.stamp_ns=200;s.velocity_limit_max[0]=std::numeric_limits<float>::infinity();assert(!c.observe(s,now));
  assert(!c.mit_allowed(now)); // malformed status never enables legacy fallback
  s=fixture();s.boot_id=125;s.stamp_ns=201;c.observe(s,now);t.action=1;t.epoch=7;t.boot=125;t.mask=0x40;
  assert(rejects([&]{t.validate_start(c,now);})); // unqualified joint7
  t.mask=1;t.action=2;assert(rejects([&]{t.validate_start(c,now);})); // MIT cannot acquire POS lease
  s.control_epoch=8;s.control_modes[0]=pos_vel;s.owner_source_id=55;s.stamp_ns++;assert(c.observe(s,now));
  auto malformed=s;malformed.velocity_limit_max[0]=std::numeric_limits<float>::infinity();assert(!c.observe(malformed,now));
  auto replay=fixture();replay.boot_id=s.boot_id;replay.stamp_ns=s.stamp_ns+1; // newer stamp, rolled-back epoch
  assert(!c.observe(replay,now));assert(!c.mit_allowed(now));
  replay=s;replay.stamp_ns--;assert(!c.observe(replay,now));
  s.stamp_ns++;assert(c.observe(s,now));assert(!c.mit_allowed(now));
  replay=s;replay.boot_id=123;replay.stamp_ns=10000;assert(!c.observe(replay,now)); // retired boot
  return 0;
}

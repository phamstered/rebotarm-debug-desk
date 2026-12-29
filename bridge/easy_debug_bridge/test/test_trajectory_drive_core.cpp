#include "easy_debug_bridge/trajectory_drive_core.hpp"
#include <cassert>
#include <iostream>
using namespace easy_debug_bridge;
using namespace std::chrono_literals;
const auto now = motor_v2::Time{} + 30s;
motor_v2::Cache firmware(uint8_t mode) {
  motor_v2::Cache c; motor_v2::Status s;
  s.protocol_version=4; s.stamp_ns=1; s.boot_id=42; s.control_epoch=7;
  s.selected_joint_mask=s.enabled_joint_mask=65; s.verified_joint_mask=s.pos_vel_supported_mask=127;
  s.control_modes.fill(mode); s.mode=1;
  s.velocity_limit_max.fill(.2); s.position_min.fill(-3.); s.position_max.fill(3.);
  if (mode==motor_v2::pos_vel) {s.lease_id=9;s.owner_source_id=123;}
  assert(c.observe(s,now)); return c;
}
TrajectoryDriveCore drive(uint8_t mode) {
  TrajectoryDriveCore c; TrajectoryDriveRuntime r;
  r.managed=r.active=r.ready=true;r.mode=mode;r.mask=65;r.epoch=7;r.boot=42;r.source=123;r.speed=.2;
  if (mode==motor_v2::pos_vel) r.lease=9;
  c.observe(r,now); return c;
}
template<class F> void rejects(F f) {bool failed=false;try{f();}catch(const std::exception&){failed=true;}assert(failed);}
int main() {
  auto preset = drive(motor_v2::mit).runtime;
  preset.identification="gravity";
  assert(!preset.valid());
  preset.mask=127;
  assert(!preset.valid());
  preset.mode=motor_v2::pos_vel;
  assert(!preset.valid());
  preset.identification="other";
  preset.mode=motor_v2::mit;
  assert(!preset.valid());
  for (bool pos_vel : {false, true}) {
    const auto mode = pos_vel ? motor_v2::pos_vel : motor_v2::mit;
    auto r = drive(mode).runtime;
    r.mask=127;
    r.identification=pos_vel ? "gravity_pos_vel" : "gravity";
    assert(!r.valid());
    r.identification="none";
    r.identification_actions=true;
    assert(r.valid());
    TrajectoryDriveCore d;
    d.observe(r, now);
    auto f = firmware(mode);
    f.status.enabled_joint_mask=f.status.selected_joint_mask=127;
    f.status.last_command_sequence=91;
    f.status.operation_state=2;
    assert(!d.verified_identification(f,now,true,!pos_vel,pos_vel));
    d.runtime.gravity_table = true;
    assert(d.verified_identification(f,now,true,!pos_vel,pos_vel));
    assert(!d.verified_identification(f,now,true,!pos_vel,!pos_vel));
    assert(!d.verified_identification(f,now,false,!pos_vel,pos_vel));
    assert(!d.verified_identification(f,now+500ms,true,!pos_vel,pos_vel));
    d.runtime.identification_busy = true;
    assert(!d.error(f,now,127,true,!pos_vel).empty());
    assert(!d.verified_identification(f,now,true,!pos_vel,pos_vel));
    assert(d.verified_identification(f,now,true,!pos_vel,pos_vel,true));
    d.runtime.identification_locked = true;
    assert(!d.verified_identification(f,now,true,!pos_vel,pos_vel,true));
    d.runtime.identification_busy = d.runtime.identification_locked = false;
    d.runtime.switch_hold = d.runtime.gravity_table_hold = true;
    assert(!d.verified_identification(f,now,true,!pos_vel,pos_vel));
    assert(d.verified_identification_hold(f,now,true,false)==pos_vel);
    assert(!d.verified_identification_hold(f,now,true,true));
    assert(!d.verified_identification_hold(f,now+500ms,true,false));
    d.runtime.switch_hold = false;
    assert(!d.verified_identification_hold(f,now,true,false));
    d.runtime.gravity_table_hold = false;
    d.runtime.identification_actions=false;
    assert(!d.verified_identification(f,now,true,!pos_vel,pos_vel));
    if (!pos_vel) continue;
    d.runtime.identification_actions=true;
    assert(!d.verified_identification(f,now,true,true,true));
    for (int k=0; k<11; ++k) {
      auto bad=f;
      switch (k) {
        case 0: ++bad.status.owner_source_id;break;
        case 1: ++bad.status.lease_id;break;
        case 2: ++bad.status.control_epoch;break;
        case 3: ++bad.status.boot_id;break;
        case 4: bad.status.control_modes[6]=1;break;
        case 5: bad.status.verified_joint_mask=63;break;
        case 6: bad.status.pos_vel_supported_mask=63;break;
        case 7: bad.status.mode=0;break;
        case 8: bad.status.reject_code=1;break;
        case 9: bad.status.operation_state=3;break;
        case 10: bad.status.last_command_sequence=0;break;
      }
      assert(!d.verified_identification(bad,now,true,false,true));
    }
  }
  TrajectoryDriveCore legacy; motor_v2::Cache old;
  assert(legacy.error(old,now,63,false,false).empty());
  auto pos=firmware(motor_v2::pos_vel);
  assert(!legacy.error(pos,now,65,true,false).empty());
  legacy.invalidate(); // Discovery must never fall back after a lost first reply.
  assert(!legacy.error(old,now,63,true,false).empty());
  for (auto mode:{motor_v2::mit,motor_v2::pos_vel}) {
    const auto d=drive(mode);const auto f=firmware(mode);
    assert(d.error(f,now,1,true,false).empty());
    assert(d.error(f,now,64,true,false).empty());
    assert(!d.error(f,now,2,true,false).empty());
    assert(!d.error(f,now,0,true,false).empty());
    assert(!d.error(f,now+500ms,65,true,false).empty());
    for (int fault=0;fault<17;++fault) {
      auto broken=d;auto bad=f;
      switch(fault) {
        case 0:broken.runtime.active=false;break;
        case 1:broken.runtime.ready=false;break;
        case 2:broken.runtime.inhibited=true;break;
        case 3:broken.runtime.switch_hold=true;break;
        case 4:bad.have=false;break;
        case 5:bad.status.boot_id++;break;
        case 6:bad.status.control_epoch++;break;
        case 7:bad.status.switching=true;break;
        case 8:bad.status.operation_state=1;break;
        case 9:bad.status.fault_code=11;break;
        case 10:bad.status.error_code=10;break;
        case 11:bad.status.disabled_verified=true;break;
        case 12:bad.status.mode=3;break;
        case 13:bad.status.enabled_joint_mask=1;break;
        case 14:bad.status.selected_joint_mask=1;break;
        case 15:bad.status.control_modes[0]=mode==motor_v2::mit?motor_v2::pos_vel:motor_v2::mit;break;
        case 16:bad.status.verified_joint_mask=1;break;
      }
      assert(!broken.error(bad,now,65,true,false).empty());
    }
    auto held=d; held.runtime.inhibited=true;held.runtime.ready=false;
    auto stopped=f;stopped.status.mode=0;stopped.status.lease_id=0;stopped.status.fault_code=11;
    assert(held.holding(stopped,now));
    stopped.status.mode=3;assert(!held.holding(stopped,now));
    stopped.status.mode=0;stopped.status.fault_code=7;assert(!held.holding(stopped,now));
    stopped.status.fault_code=0;stopped.status.enabled_joint_mask=0;assert(!held.holding(stopped,now));
    assert(!d.holding(f,now));
    auto frozen=d;frozen.runtime.switch_hold=true;
    assert(frozen.error(f,now,65,true,false).find("hold_for_switch")!=std::string::npos);
    auto live=f;live.status.mode=mode==motor_v2::pos_vel?1:0;
    assert(frozen.holding(live,now));
    assert(frozen.holding(live,now,now-1ms));
    assert(!frozen.holding(live,now,now)); // A pre-request MCU snapshot cannot prove healthy TRACK hold.
    auto before_hold=live;before_hold.received=now-2ms;
    assert(!frozen.holding(before_hold,now,now-1ms));
    auto old_plugin=frozen;old_plugin.received=now-2ms;
    assert(!old_plugin.holding(live,now,now-1ms));
    assert(!frozen.error(live,now,65,true,false).empty()); // Hold cannot authorize another trajectory.
    assert(!frozen.holding(live,now+500ms));
    for (int fault=0;fault<23;++fault) {
      auto broken=frozen;auto bad=live;
      switch(fault) {
        case 0:broken.runtime.active=false;break;
        case 1:broken.runtime.ready=false;break;
        case 2:broken.runtime.inhibited=true;bad.status.mode=1;break;
        case 3:broken.runtime.switch_hold=false;break;
        case 4:bad.have=false;break;
        case 5:bad.status.boot_id++;break;
        case 6:bad.status.control_epoch++;break;
        case 7:bad.status.switching=true;break;
        case 8:bad.status.operation_state=1;break;
        case 9:bad.status.fault_code=11;break;
        case 10:bad.status.error_code=10;break;
        case 11:bad.status.disabled_verified=true;break;
        case 12:bad.status.mode=3;break;
        case 13:bad.status.enabled_joint_mask=1;break;
        case 14:bad.status.selected_joint_mask=1;break;
        case 15:bad.status.control_modes[0]=mode==motor_v2::mit?motor_v2::pos_vel:motor_v2::mit;break;
        case 16:bad.status.verified_joint_mask=1;break;
        case 17:bad.status.lease_id++;break;
        case 18:bad.status.owner_source_id++;break;
        case 19:bad.status.mode=mode==motor_v2::pos_vel?0:1;break;
        case 20:bad.status.protocol_version=3;break;
        case 21:if(mode==motor_v2::pos_vel)bad.status.pos_vel_supported_mask=1;else broken.have=false;break;
        case 22:if(mode==motor_v2::pos_vel)bad.status.velocity_limit_max[6]=.1;else broken.runtime.managed=false;break;
      }
      assert(!broken.holding(bad,now));
    }
  }
  auto d=drive(motor_v2::pos_vel);
  assert(!d.error(pos,now,65,true,true).empty());
  assert(!d.error(pos,now,65,false,false).empty());
  auto mismatch=pos;mismatch.status.lease_id++;assert(!d.error(mismatch,now,65,true,false).empty());
  mismatch=pos;mismatch.status.owner_source_id++;assert(!d.error(mismatch,now,65,true,false).empty());
  mismatch=pos;mismatch.status.velocity_limit_max[6]=.1;assert(!d.error(mismatch,now,65,true,false).empty());
  mismatch=pos;mismatch.status.pos_vel_supported_mask=1;assert(!d.error(mismatch,now,65,true,false).empty());
  auto cap=d.velocity_limits({"joint1","gripper_finger_left_joint"},{1.,.1},-.01);
  assert(cap[0]==.2 && std::abs(cap[1]-.002)<1e-12);
  cap=d.velocity_limits({"joint1"},{.05},0);assert(cap[0]==.05);
  rejects([&]{d.velocity_limits({"joint1"},{},.01);});
  rejects([&]{d.velocity_limits({"joint7"},{1.},.01);});
  rejects([&]{d.velocity_limits({"gripper_finger_left_joint"},{1.},0);});
  rejects([&]{d.velocity_limits({"joint1"},{NAN},.01);});
  auto invalid=d.runtime;invalid.speed=NAN;d.observe(invalid,now);assert(!d.have && d.discovered);
  std::cout << "trajectory drive admission, identity, HOLD and unit conversion passed\n";
}

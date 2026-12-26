#include "easy_debug_bridge/trajectory_task_core.hpp"
#include "easy_debug_bridge/direct_trajectory_validation.hpp"
#include <cassert>
#include <iostream>
using namespace easy_debug_bridge;
using Core=TrajectoryTaskCore;
using namespace std::chrono_literals;
const Core::Time origin=Core::Time{}+60s;
constexpr int64_t source=10000000000LL;
TrajectoryCommand command() {
  return {"/arm/joint_trajectory",{"joint1","finger"},{{{0.,0.},{},.1},{{.5,.02},{0.,0.},.4}}};
}
void reserve(Core &core,const std::string &id="first") {
  core.reserve(1,id,command(),{.02,.002},7,origin);
}
void start(Core &core) {reserve(core);core.sending("first",source,origin);core.response("first",true,origin);}
Core::Feedback feedback(std::chrono::milliseconds elapsed) {
  Core::Feedback f;f.clock_epoch=7;f.clock_valid=true;
  f.ros_now=source+std::chrono::duration_cast<std::chrono::nanoseconds>(elapsed).count();
  f.reference={f.ros_now,origin+elapsed,{"finger","joint1"},{.02,.5},{0.,0.}};
  f.actual=f.reference;f.joint=f.reference;
  // Hardware JointState can include non-controller joints and another order.
  f.joint.names={"joint1","finger","extra"};f.joint.positions={.5,.02,8.};f.joint.velocities={0.,0.,1.};
  f.status_stamp=f.ros_now;f.status_received=origin+elapsed;f.mode=0;f.sequence=12;
  return f;
}
template<class F> void rejects(F operation) {
  try {operation();assert(false);} catch(const std::runtime_error &) {}
}
int main() {
  for (const auto hold_mode : {0, 1}) {
    Core held;
    held.reserve(1,"held",command(),{.02,.002},7,origin,true);
    held.sending("held",source,origin);held.lost(1);
    assert(!held.disable_due(origin+10s));
    auto f=feedback(100ms);f.hold_confirmed=false;f.mode=hold_mode;
    assert(!held.observe(f,origin+100ms));
    f=feedback(150ms);f.hold_confirmed=true;f.mode=3;
    assert(!held.observe(f,origin+150ms)); // DISABLE is never HOLD proof.
    f=feedback(200ms);f.hold_confirmed=true;f.mode=hold_mode;
    f.reference.velocities={.1,.1}; // JTC may still advance; plugin is inhibited.
    assert(!held.observe(f,origin+200ms));
    f=feedback(450ms);f.hold_confirmed=true;f.mode=hold_mode;f.reference.velocities={.1,.1};
    auto done=held.observe(f,origin+450ms);
    assert(done && done->phase=="canceled" && done->evidence=="hold_observed");
    Core off;
    off.reserve(1,"off",command(),{.02,.002},7,origin,true);
    off.sending("off",source,origin);off.response("off",true,origin);off.cancel("off",origin);
    assert(!off.disable_due(origin+100ms));
    off.explicit_disable();assert(off.disable_due(origin+100ms));
    off.disabled_sent("off",12,origin+100ms,source,source,source);
    off.completed("off",Core::Goal::Canceled,origin+150ms,"");
    f=feedback(400ms);f.mode=3;assert(!off.observe(f,origin+400ms));
    f=feedback(650ms);f.mode=3;done=off.observe(f,origin+650ms);
    assert(done && done->evidence=="output_disabled");
  }
  {
    Core rejected;start(rejected);
    assert(!rejected.reject_unpublished("first")); // Published task cannot become unsent.
    assert(rejected.reject_unpublished("other"));assert(rejected.matches("first"));
    assert(!rejected.reject_unpublished("other"));assert(!rejected.reject_unpublished("bad id"));
    assert(rejected.result("other")->evidence=="not_published");
    Core pending;reserve(pending);assert(pending.reject_unpublished("first"));assert(!pending.busy());
  }
  {
    PositionMotionModel model;model.joint_names={"joint1"};model.lower={-1.};model.upper={1.};
    TrajectoryCommand path{"/arm_trajectory_controller/joint_trajectory",{"joint1"},{{{0.},{0.},.1},{{.1},{0.},2.}}};
    validate_direct_trajectory(path,model,{0.},{0.},{1.},{1.});
    auto boundary = path;
    boundary.points[0].positions = {1.};
    boundary.points[1].positions = {.95};
    validate_direct_trajectory(boundary,model,{1.001},{0.},{1.},{1.},DirectSeed::RawMeasurement);
    rejects([&]{validate_direct_trajectory(boundary,model,{1.001},{0.},{1.},{1.});});
    rejects([&]{validate_direct_trajectory(boundary,model,{1.011},{0.},{1.},{100.},DirectSeed::RawMeasurement);});
    // Zero nominal displacement after projection must not mask the raw dynamics.
    rejects([&]{validate_direct_trajectory(boundary,model,{1.009},{0.},{1.},{1.},DirectSeed::RawMeasurement);});
    for (auto &point:boundary.points) point.velocities.clear();
    rejects([&]{validate_direct_trajectory(boundary,model,{1.009},{0.},{.05},{1.},DirectSeed::RawMeasurement);});
    boundary.points[0].positions = {1.001};
    rejects([&]{validate_direct_trajectory(boundary,model,{1.001},{0.},{1.},{1.},DirectSeed::RawMeasurement);});
    // Matching knots alone do not prove the seed-to-first segment safe.
    rejects([&]{validate_direct_trajectory(path,model,{.5},{0.},{1.},{1.});});
    auto bad=path;bad.points[1].positions={2.};
    rejects([&]{validate_direct_trajectory(bad,model,{0.},{0.},{1.},{1.});});
    bad=path;bad.points[1].time_from_start=.10000000001;
    rejects([&]{validate_direct_trajectory(bad,model,{0.},{0.},{1.},{1.});});
    // Cubic interpolation can exceed position limits even if knots are valid.
    bad=path;bad.points[1].positions={.9};bad.points[0].positions={.9};bad.points[0].velocities={3.};
    rejects([&]{validate_direct_trajectory(bad,model,{.9},{3.},{100.},{100.});});
    for (auto &point:path.points) point.velocities.clear();
    validate_direct_trajectory(path,model,{0.},{0.},{1.},{1.});
    rejects([&]{validate_direct_trajectory(path,model,{0.},{0.},{.01},{1.});});
    path.joint_names={gripper_motion_joint()};model.joint_names=path.joint_names;
    rejects([&]{validate_direct_trajectory(path,model,{0.},{0.},{1.},{1.});});
  }
  // Admission, bounded input and explicit pre-publication rejection.
  Core c;
  rejects([&]{c.reserve(0,"first",command(),{.02,.002},7,origin);});
  reserve(c);assert(c.busy());
  rejects([&]{reserve(c,"second");});
  assert(!c.renew(2,"first",origin+4s));assert(!c.renew(1,"wrong",origin+4s));
  assert(c.renew(1,"first",origin+1s));
  c.lost(2);assert(!c.active()->stopping);
  c.cancel("first",origin);rejects([&]{c.sending("first",source,origin);});
  assert(c.reject("first") && c.result("first")->evidence=="not_published");
  rejects([&]{reserve(c);});
  auto invalid=command();invalid.points.back().time_from_start=std::numeric_limits<double>::max();
  rejects([&]{c.reserve(1,"long",invalid,{.02,.002},7,origin);});
  rejects([&]{c.reserve(1,"bad",command(),{.02},7,origin);});
  auto moving=command();moving.points.back().velocities[0]=.001;
  rejects([&]{c.reserve(1,"moving-end",moving,{.02,.002},7,origin);});
  reserve(c,"overflow");rejects([&]{c.sending("overflow",std::numeric_limits<int64_t>::max(),origin);});
  assert(c.reject("overflow"));

  // A server rejection is distinct from loss of its response. Neither
  // perfect position feedback nor an unrelated terminal can complete a goal.
  Core refused;reserve(refused);refused.sending("first",source,origin);
  refused.completed("first",Core::Goal::Succeeded,origin+10ms,"");
  refused.response("other",true,origin);
  assert(!refused.observe(feedback(200ms),origin+200ms));
  refused.response("first",false,origin);
  auto done=refused.observe(feedback(400ms),origin+400ms);
  assert(done && done->phase=="failed" && done->evidence=="not_published");
  assert(refused.result("first")->message=="JTC 拒绝目标");
  Core normal;start(normal);assert(!normal.reject("first"));
  normal.completed("other",Core::Goal::Succeeded,origin+200ms,"");
  assert(!normal.observe(feedback(400ms),origin+400ms));
  assert(!normal.observe(feedback(650ms),origin+650ms));
  normal.completed("first",Core::Goal::Succeeded,origin+700ms,"");
  normal.completed("first",Core::Goal::Aborted,origin+710ms,"duplicate");
  auto completion=feedback(800ms);
  // No old Bridge position/velocity threshold can override JTC success.
  completion.joint.positions[0]+=.06;completion.actual.velocities[1]=.04;
  done=normal.observe(completion,origin+800ms);
  assert(done && done->phase=="succeeded" && done->evidence=="jtc_succeeded");
  assert(!normal.busy() && normal.result("first")->phase=="succeeded");
  assert(!normal.result("unknown"));

  Core other;start(other);
  other.completed("first",Core::Goal::Succeeded,origin+500ms,"");
  auto moving_arm=feedback(550ms);moving_arm.other_axes_stopped=false;
  assert(!other.observe(moving_arm,origin+550ms));
  assert(other.observe(feedback(600ms),origin+600ms)->phase=="succeeded");

  // Match the incident: valid firmware frames several ms ahead on every
  // tick. No combined source timestamp watchdog, no inferred time of arrival.
  assert(Core::valid_source(source+50000000,source,true));
  assert(!Core::valid_source(source+50000001,source,true));
  assert(!Core::valid_source(source+1,source,false));
  assert(!Core::valid_source(source-1000000000,source,true));
  assert(!Core::valid_source(0,source,true));
  for (const auto seconds : {15.1,287.3000000000001}) {
    Core sweep;
    auto path=command();path.points.back().time_from_start=seconds;
    auto duration=seconds>100 ? 287300ms : 15100ms;
    assert(direct_trajectory_time_ns(seconds)==std::chrono::duration_cast<std::chrono::nanoseconds>(duration).count());
    sweep.reserve(1,"sweep",path,{.02,.002},7,origin,true);
    sweep.sending("sweep",source,origin);sweep.response("sweep",true,origin);
    for(auto elapsed=100ms;elapsed<=duration+300ms;elapsed+=100ms) {
      if(elapsed.count()%500==0) assert(sweep.renew(1,"sweep",origin+elapsed));
      auto f=feedback(elapsed);f.status_stamp+=3000000;f.joint.stamp+=6000000;
      assert(!sweep.observe(f,origin+elapsed));
      assert(!sweep.active()->stopping);
    }
    sweep.completed("sweep",Core::Goal::Succeeded,origin+duration+400ms,"");
    assert(sweep.observe(feedback(duration+400ms),origin+duration+400ms)->evidence=="jtc_succeeded");
  }
  for (bool aborted:{false,true}) {
    Core task;start(task);
    if (!aborted) {
      assert(task.cancel("first",origin+100ms));
      assert(!task.disable_due(origin+150ms));
      assert(!task.observe(feedback(200ms),origin+200ms));
    }
    task.completed("first",aborted ? Core::Goal::Aborted : Core::Goal::Canceled,origin+300ms,"controller detail");
    assert(!task.observe(feedback(200ms),origin+300ms)); // Pre-result.
    assert(!task.observe(feedback(400ms),origin+400ms));
    assert(!task.observe(feedback(400ms),origin+650ms)); // Replay cannot settle.
    auto sample=feedback(700ms);sample.joint.positions[0]=.2;
    done=task.observe(sample,origin+700ms);
    assert(done && done->phase==(aborted?"failed":"canceled"));
    assert(done->evidence==(aborted?"jtc_aborted":"jtc_canceled"));
    assert(task.result("first")->message=="controller detail");
  }
  // Each malformed/stale/moving sample resets stop verification. Target
  // offsets and elapsed trajectory time no longer enter this decision.
  for (int fault=0;fault<17;++fault) {
    Core task;start(task);
    task.completed("first",Core::Goal::Canceled,origin+300ms,"");
    assert(!task.observe(feedback(400ms),origin+400ms));
    auto f=feedback(650ms);
    switch(fault) {
      case 0:f.reference.positions[0]=std::numeric_limits<double>::infinity();break;
      case 1:f.actual.velocities[1]=.03;break;
      case 2:f.joint.positions[0]=std::numeric_limits<double>::quiet_NaN();break;
      case 3:f.joint.velocities[1]=.01;break;
      case 4:f.reference.velocities[1]=.1;break;
      case 5:f.actual.names={"finger","finger"};break;
      case 6:f.joint.names[0]="missing";break;
      case 7:f.actual.positions[1]=std::numeric_limits<double>::quiet_NaN();break;
      case 8:f.joint.velocities.clear();break;
      case 9:f.status_received=origin;break;
      case 10:f.reference.stamp=f.actual.stamp=f.ros_now+1;break;
      case 11:f.joint.stamp=f.ros_now-1000000000LL;break;
      case 12:f.mode=3;break;
      case 13:f.actual.stamp-=1;break;
      case 14:f.mode=2;break;
      case 15:f.reference.velocities[0]=.001;break;
      case 16:f.status_stamp=f.ros_now+50000001;break;
    }
    assert(!task.observe(f,origin+650ms));assert(task.busy());
    assert(!task.observe(feedback(700ms),origin+700ms));
    assert(task.observe(feedback(950ms),origin+950ms));
  }

  // A pending or delayed Action cannot be released on matching stationary
  // feedback or a DISABLE acknowledgement alone.
  Core canceled;start(canceled);canceled.lost(1);assert(canceled.disable_due(origin+100ms));
  canceled.disabled_sent("wrong",90,origin+100ms,source,source,source);
  assert(!canceled.active()->disable_sequence);
  canceled.disabled_sent("first",90,origin+100ms,source,source,source);
  assert(!canceled.disable_due(origin+1000ms));assert(canceled.disable_due(origin+1100ms));
  auto off=feedback(200ms);off.mode=3;off.sequence=90;
  assert(!canceled.observe(off,origin+200ms));
  off=feedback(450ms);off.mode=3;off.sequence=90;
  assert(!canceled.observe(off,origin+450ms));
  canceled.completed("first",Core::Goal::Canceled,origin+480ms,"");
  off=feedback(500ms);off.mode=3;off.sequence=89;
  assert(!canceled.observe(off,origin+500ms));
  off=feedback(600ms);off.mode=3;off.sequence=90;off.reference.velocities[1]=.2;
  assert(!canceled.observe(off,origin+600ms));
  off=feedback(700ms);off.mode=3;off.sequence=90;off.actual.positions[1]=.2;off.joint.positions[0]=.2;
  assert(!canceled.observe(off,origin+700ms));
  off=feedback(950ms);off.mode=3;off.sequence=90;off.actual.positions[1]=.2;off.joint.positions[0]=.2;
  done=canceled.observe(off,origin+950ms);assert(done && done->phase=="canceled" && done->evidence=="output_disabled");

  // A repeated disable establishes a new source baseline and fresh sequence.
  Core retry;start(retry);retry.explicit_disable();retry.completed("first",Core::Goal::Canceled,origin+50ms,"");
  retry.disabled_sent("first",90,origin+100ms,source,source,source);
  off=feedback(500ms);off.mode=3;off.sequence=90;assert(!retry.observe(off,origin+500ms));
  retry.disabled_sent("first",91,origin+600ms,source+600000000,source+600000000,source+600000000);
  off=feedback(650ms);off.mode=3;off.sequence=90;assert(!retry.observe(off,origin+650ms));
  off=feedback(700ms);off.mode=3;off.sequence=91;assert(!retry.observe(off,origin+700ms));
  off=feedback(950ms);off.mode=3;off.sequence=91;assert(retry.observe(off,origin+950ms));

  // Lease expiry and bounded arrival deadline request stop, never success.
  Core pending;reserve(pending);pending.sending("first",source,origin);
  pending.tick(origin+2999ms);assert(!pending.active()->protective);
  pending.tick(origin+3s);assert(pending.active()->protective);
  Core late;start(late);late.cancel("first",origin+100ms);late.cancel("first",origin+600ms);
  late.tick(origin+1099ms);assert(!late.active()->protective);
  late.tick(origin+1100ms);assert(late.disable_due(origin+1100ms));
  late.completed("first",Core::Goal::Succeeded,origin+1150ms,"");
  assert(!late.observe(feedback(1200ms),origin+1200ms)); // Safety stop wins.
  Core delayed_result;start(delayed_result);delayed_result.cancel("first",origin+100ms);
  delayed_result.completed("first",Core::Goal::Succeeded,origin+1150ms,"");
  assert(delayed_result.active()->protective);
  Core delayed_accept;reserve(delayed_accept);delayed_accept.sending("first",source,origin);
  delayed_accept.response("first",true,origin+3s);
  assert(delayed_accept.active()->protective);
  Core expired;start(expired);
  assert(!expired.renew(1,"first",origin+5s) && expired.active()->protective);
  Core unconfirmed;start(unconfirmed);
  unconfirmed.completed("first",Core::Goal::Aborted,origin+1s,"path error");
  unconfirmed.tick(origin+3s);assert(unconfirmed.active()->protective);
  Core lease;start(lease);
  for(int ms=500;ms<=5000;ms+=500) {
    auto elapsed=std::chrono::milliseconds(ms);auto frame=feedback(elapsed);
    frame.reference.positions[1]=.1;
    assert(!lease.observe(frame,origin+elapsed));
    assert(lease.active()->stopping==(ms==5000)); // Fresh feedback cannot renew the owner lease.
  }
  assert(lease.disable_due(origin+5s));
  Core deadline;start(deadline);
  for(int ms=500;ms<=5500;ms+=500) {
    auto elapsed=std::chrono::milliseconds(ms);auto frame=feedback(elapsed);
    frame.reference.positions[1]=.1;
    assert(deadline.renew(1,"first",origin+elapsed));
    assert(!deadline.observe(frame,origin+elapsed));
    assert(deadline.active()->stopping==(ms==5500)); // Both feedback and lease are fresh.
  }
  assert(!deadline.renew(1,"first",origin+6s));
  for (bool changed:{false,true}) {
    Core clock;start(clock);auto f=feedback(500ms);
    if(changed)f.clock_epoch=8;else f.clock_valid=false;
    assert(!clock.observe(f,origin+500ms));assert(clock.active()->phase=="uncertain");
    clock.disabled_sent("first",90,origin+500ms,source,source,source);
    off=feedback(800ms);off.mode=3;off.sequence=90;
    assert(!clock.observe(off,origin+800ms));assert(clock.busy()); // Old epoch cannot be revived.
  }
  Core history;
  for(int i=0;i<300;++i){const auto id="id-"+std::to_string(i);reserve(history,id);assert(history.reject(id));}
  assert(!history.result("id-0") && history.result("id-299"));
  std::cout<<"Direct trajectory task core tests passed\n";
}

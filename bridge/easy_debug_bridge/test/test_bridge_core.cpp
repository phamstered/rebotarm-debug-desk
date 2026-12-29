#include "easy_debug_bridge/controller_feedback_core.hpp"
#include "easy_debug_bridge/bridge_core.hpp"
#include "easy_debug_bridge/moveit_error_core.hpp"
#include "easy_debug_bridge/position_motion_core.hpp"
#include "easy_debug_bridge/motion_timing.hpp"
#include "easy_debug_bridge/motion_plan_diagnostics.hpp"
#include "easy_debug_bridge/motion_arrival.hpp"
#include "easy_debug_bridge/group_hold_core.hpp"
#include "easy_debug_bridge/position_group_core.hpp"
#include "easy_debug_bridge/gripper_motion_core.hpp"
#include "easy_debug_bridge/rgbd_core.hpp"
#include "easy_debug_bridge/preview_packets.hpp"
#include "easy_debug_bridge/preview_writer.hpp"
#include "easy_debug_bridge/controller_health.hpp"
#include "easy_debug_bridge/controller_registry_core.hpp"

#include "easy_debug_bridge/motion_log.hpp"
#include "easy_debug_bridge/task_observation_core.hpp"
#include <cassert>
#include <cmath>
#include <cstdint>

using easy_debug_bridge::CommandFields;
using easy_debug_bridge::CommandValidation;

int main() {
  {
    using namespace std::chrono_literals;
    using Time = std::chrono::steady_clock::time_point;
    const auto start = Time(1s);
    auto at = start;
    struct Writer {
      const Time &now;
      Time busy_until;
      bool held = false;
      bool try_lock() {
        assert(!held);
        held = now >= busy_until;
        return held;
      }
      void unlock() { assert(held); held = false; }
    };
    const auto acquire = [&](auto busy, auto draining, auto ttl, auto oversleep) {
      at = start;
      Writer writer{at, start + busy};
      const bool acquired = easy_debug_bridge::delivery::acquire_preview_writer(
          writer, start + ttl, [&] {
            assert(writer.held);
            return 128 * 1024 + (at < start + draining ? 1 : 0);
          }, [&] { return at; }, [&](Time retry) {
            assert(!writer.held && retry > at && retry - at <= 500us);
            at = retry + oversleep;
          });
      assert(writer.held == acquired);
      return acquired;
    };
    // Independent RGBD and Image workers can arrive in the same instant.
    assert(acquire(0ms, 0ms, 50ms, 0ms) && at == start);
    assert(acquire(1ms, 3ms, 250ms, 0ms) && at == start + 3ms);
    // Neither a slow reader nor acquiring the lock resets the 4 ms budget.
    assert(!acquire(5ms, 0ms, 250ms, 0ms) && at == start + 4ms);
    assert(!acquire(3ms, 5ms, 250ms, 0ms) && at == start + 4ms);
    assert(!acquire(1ms, 1ms, 250ms, 5ms) && at == start + 5500us);
    // An expired frame or a late wakeup cannot spend the 50 ms write reserve.
    assert(!acquire(0ms, 0ms, 49ms, 0ms) && at == start);
    assert(!acquire(0ms, 2ms, 51ms, 0ms) && at == start + 1ms);
    assert(!acquire(1ms, 1ms, 51ms, 1ms) && at == start + 1500us);
  }
  {
    namespace q = easy_debug_bridge::preview_packets;
    struct Buffer { uint32_t length; uint8_t* bytes; };
    q::Batch<Buffer> batch;
    auto raw = [](uint8_t*, size_t size) { return size; };
    std::vector<uint8_t> frame(q::chunk * (q::group + 1) + 7);
    for (size_t i = 0; i < frame.size(); ++i) frame[i] = uint8_t(i);
    std::vector<std::vector<uint8_t>> pieces;
    auto emit = [&](const Buffer* pair) {
      assert(pair[0].length == q::header);
      pieces.emplace_back(pair[0].bytes, pair[0].bytes + pair[0].length);
      pieces.back().insert(pieces.back().end(), pair[1].bytes, pair[1].bytes + pair[1].length);
      batch.complete();  // An immediate SENT is valid, even before send returns.
      return true;
    };
    assert(!batch.prepare(0, 1, frame, raw));
    assert(!batch.prepare(1, 1, {}, raw));
    assert(!batch.prepare(1, 1, frame, [](auto, size_t) { return size_t(0); }));
    assert(!batch.prepare(1, 1, frame, [](auto, size_t n) { return n + 1; }));
    assert(!batch.prepare(1, 1, std::vector<uint8_t>(q::limit + 1), raw));
    assert(!batch.submit(emit));
    assert(batch.prepare(1, 2, frame, raw));
    assert(batch.submit(emit));
    assert(!batch.busy() && !batch.submit(emit));
    assert(pieces.size() == q::group + 4);
    for (const auto& part : pieces) {
      assert(part.size() <= 1136);
      assert(!std::memcmp(part.data(), "RQD1", 4) && part[11] == 1 && part[19] == 2);
      assert(part[34] == 0);
    }
    assert(pieces[q::group][35] == 1 && pieces.back()[35] == 1);
    assert(pieces.back()[33] == q::group && pieces[q::group + 2].size() == q::header + 7);
    for (size_t j = 0; j < q::chunk; ++j) {
      auto p = pieces[q::group][q::header + j];
      for (size_t i = 1; i < q::group; ++i) p ^= pieces[i][q::header + j];
      assert(p == frame[j]);
      auto last = pieces.back()[q::header + j] ^ pieces[q::group + 1][q::header + j];
      assert(last == (j < 7 ? frame[(q::group + 1) * q::chunk + j] : 0));
    }
    unsigned calls = 0;
    assert(batch.prepare(1, 2, frame, raw));
    const Buffer* retained = nullptr;
    assert(!batch.submit([&](const Buffer* pair) {
      if (++calls == 2) return false;
      retained = pair;
      return true;
    }));
    assert(calls == 2 && batch.busy());
    assert(!batch.prepare(2, 3, frame, raw));
    const auto* body = retained[1].bytes;
    assert(body != frame.data() && !std::memcmp(body, frame.data(), q::chunk));
    batch.complete();  // Only the accepted prefix owns storage on send failure.
    assert(!batch.busy());

    // Compressed payloads are sliced directly from the encoder output. Both
    // the packet descriptors and data buffer survive reuse across frames.
    uint8_t* output = nullptr;
    const size_t size = q::chunk + 1;
    assert(batch.prepare(2, 3, frame, [&](uint8_t* dst, size_t capacity) {
      assert(capacity == frame.size());
      output = dst;
      std::memset(dst, 42, size);
      return size;
    }));
    assert(output == body);
    std::vector<const Buffer*> queued;
    assert(batch.submit([&](const Buffer* pair) { queued.push_back(pair); return true; }));
    assert(queued.size() == 3 && queued[0] == retained);
    assert(queued[0][1].bytes == output && queued[1][1].bytes == output + q::chunk);
    assert(queued[1][1].length == 1 && queued[2][1].length == q::chunk);
    assert(queued[2][1].bytes[0] == 0 && queued[2][1].bytes[1] == 42);
    const auto crc = ::crc32(0, frame.data(), frame.size());
    for (const auto* pair : queued) {
      const auto* prefix = pair[0].bytes;
      assert(prefix[11] == 2 && prefix[19] == 3 && prefix[34] == 1);
      for (size_t i = 0; i < 4; ++i) assert(prefix[31-i] == uint8_t(crc >> (8*i)));
      assert(batch.busy());
      batch.complete();
    }
    assert(!batch.busy());
    assert(batch.prepare(3, 4, frame, raw));
    assert(!batch.submit([](const Buffer*) { return false; }));
    assert(!batch.busy());
  }
  {
    using easy_debug_bridge::moveit_error_label;
    assert(moveit_error_label(1) == "1 (SUCCESS)");
    assert(moveit_error_label(99999) == "99999 (FAILURE)");
    assert(moveit_error_label(-1) == "-1 (PLANNING_FAILED)");
    assert(moveit_error_label(-2) == "-2 (INVALID_MOTION_PLAN)");
    assert(moveit_error_label(-3) == "-3 (MOTION_PLAN_INVALIDATED_BY_ENVIRONMENT_CHANGE)");
    assert(moveit_error_label(-4) == "-4 (CONTROL_FAILED)");
    assert(moveit_error_label(-5) == "-5 (UNABLE_TO_AQUIRE_SENSOR_DATA)");
    assert(moveit_error_label(-6) == "-6 (TIMED_OUT)");
    assert(moveit_error_label(-7) == "-7 (PREEMPTED)");
    assert(moveit_error_label(-10) == "-10 (START_STATE_IN_COLLISION)");
    assert(moveit_error_label(-11) == "-11 (START_STATE_VIOLATES_PATH_CONSTRAINTS)");
    assert(moveit_error_label(-26) == "-26 (START_STATE_INVALID)");
    assert(moveit_error_label(-12) == "-12 (GOAL_IN_COLLISION)");
    assert(moveit_error_label(-13) == "-13 (GOAL_VIOLATES_PATH_CONSTRAINTS)");
    assert(moveit_error_label(-14) == "-14 (GOAL_CONSTRAINTS_VIOLATED)");
    assert(moveit_error_label(-27) == "-27 (GOAL_STATE_INVALID)");
    assert(moveit_error_label(-28) == "-28 (UNRECOGNIZED_GOAL_TYPE)");
    assert(moveit_error_label(-15) == "-15 (INVALID_GROUP_NAME)");
    assert(moveit_error_label(-16) == "-16 (INVALID_GOAL_CONSTRAINTS)");
    assert(moveit_error_label(-17) == "-17 (INVALID_ROBOT_STATE)");
    assert(moveit_error_label(-18) == "-18 (INVALID_LINK_NAME)");
    assert(moveit_error_label(-19) == "-19 (INVALID_OBJECT_NAME)");
    assert(moveit_error_label(-21) == "-21 (FRAME_TRANSFORM_FAILURE)");
    assert(moveit_error_label(-22) == "-22 (COLLISION_CHECKING_UNAVAILABLE)");
    assert(moveit_error_label(-23) == "-23 (ROBOT_STATE_STALE)");
    assert(moveit_error_label(-24) == "-24 (SENSOR_INFO_STALE)");
    assert(moveit_error_label(-25) == "-25 (COMMUNICATION_FAILURE)");
    assert(moveit_error_label(-29) == "-29 (CRASH)");
    assert(moveit_error_label(-30) == "-30 (ABORT)");
    assert(moveit_error_label(-31) == "-31 (NO_IK_SOLUTION)");
    assert(moveit_error_label(0) == "0 (UNKNOWN)");
    assert(moveit_error_label(-12345) == "-12345 (UNKNOWN)");
    assert(moveit_error_label(42) == "42 (UNKNOWN)");
  }
  {
    using namespace easy_debug_bridge;
    MotionTerminalHistory history;
    assert(!history.find("missing"));
    bool rejected = false;
    try { history.record("pending", "stop_failed"); } catch (...) { rejected = true; }
    assert(rejected && !history.find("pending"));
    history.record("first", "succeeded");
    for (int i = 0; i < 256; ++i) history.record("task-" + std::to_string(i), "canceled");
    assert(!history.find("first") && history.find("task-0") == "canceled");
    history.record("task-0", "failed");
    assert(history.find("task-0") == "failed");
    assert(history.find("task-1") == "canceled");
    MotionTerminalHistory restarted;
    assert(!restarted.find("task-0"));
    assert(!valid_motion_command_id("") && !valid_motion_command_id("bad/id") && !valid_motion_command_id(std::string(81, 'a')));
    const std::string state = "{\"op\":\"position_motion\",\"command_id\":\"proof\",\"motion_phase\":\"canceled\",\"group_index\":2}";
    history.record("proof", "canceled", state);
    assert(history.state("proof") == state && history.state("missing") == "null");
    for (int i = 0; i < 9; ++i) history.record("large-" + std::to_string(i), "failed", std::string(256 * 1024, 'x'));
    assert(!history.find("large-0") && history.find("large-1") == "failed");
    assert(!history.find("proof"));
    history.record("oversize", "failed", std::string(256 * 1024 + 1, 'x'));
    assert(!history.find("oversize"));
  }
  {
    using namespace easy_debug_bridge;
    const auto names = arm_motion_joints();
    const std::vector<std::string> reversed{"joint6", "joint5", "joint4", "joint3", "joint2", "joint1"};
    const auto broadcast = feedback_positions("Broadcaster", names, reversed, {0,0,0,0,.0206003,0});
    const auto jtc = feedback_positions("JTC actual", names, names, {0,0,0,0,0,0});
    assert(broadcast[1] == .0206003 && jtc[1] == 0.);
    const std::vector<std::string> grip{gripper_motion_joint()};
    assert(feedback_positions("Broadcaster", grip, grip, {.025}).front() == .025);
    assert(feedback_positions("JTC actual", grip, grip, {.027}).front() == .027);
    for (const auto source : {"Broadcaster", "JTC actual"}) {
      const auto rejects = [&](const std::vector<std::string> &keys, const std::vector<double> &values) {
        try { feedback_positions(source, names, keys, values); }
        catch (const std::runtime_error &e) { return std::string(e.what()).find(source) != std::string::npos; }
        return false;
      };
      assert(rejects(names, {0,0}));
      assert(rejects({"joint1","joint1"}, {0,0}));
      assert(rejects({"joint1"}, {0}));
      assert(rejects(names, {NAN,0,0,0,0,0}));
      assert(rejects(names, {0,0,0,0,0,INFINITY}));
    }
    assert(broadcaster_stamp_fresh(10, 0, 10000000000LL));
    assert(broadcaster_stamp_fresh(10, 0, 10999999999LL));
    assert(!broadcaster_stamp_fresh(10, 0, 11000000000LL));
    assert(!broadcaster_stamp_fresh(0, 0, 10000000000LL));
    assert(!broadcaster_stamp_fresh(10, 1000000000u, 10000000000LL));
    assert(!broadcaster_stamp_fresh(10, 0, 9949999999LL));
  }
  {
    using namespace easy_debug_bridge;
    using namespace std::chrono_literals;
    ControllerRegistrySnapshot gravity;
    gravity.fresh = gravity.has_snapshot = true;
    const char *jtc = "joint_trajectory_controller/JointTrajectoryController";
    gravity.controllers = {
      {"joint_state_broadcaster", "joint_state_broadcaster/JointStateBroadcaster", "active", {}},
      {"gravity_id_arm_controller", jtc, "active", {}},
      {"gravity_id_gripper_controller", jtc, "active", {"gripper_finger_left_joint/velocity", "gripper_finger_left_joint/position"}},
      {"gravity_identification_controller", "microros_stm32h723_bridge/GravityIdentificationController", "active", {}}};
    for (int j=1; j<=6; ++j) {
      const auto name = "joint"+std::to_string(j);
      gravity.controllers[1].claimed_interfaces.push_back(name+"/position");
      gravity.controllers[1].claimed_interfaces.push_back(name+"/velocity");
      gravity.controllers[3].claimed_interfaces.push_back(name+"/effort");
    }
    assert(gravity_id_group(gravity));
    assert(!gravity_id_group(gravity, true));
    auto passive=gravity;
    passive.controllers[3].type_name="microros_stm32h723_bridge/PosVelGravityIdentificationController";
    assert(!gravity_id_group(passive, true));
    passive.controllers[3].claimed_interfaces.clear();
    assert(gravity_id_group(passive, true));
    assert(!gravity_id_group(passive));
    for (size_t index=0;index<4;++index) {
      auto bad=passive;
      bad.controllers[index].claimed_interfaces.push_back("joint3/effort");
      assert(!gravity_id_group(bad, true));
      bad=passive;
      bad.controllers[index].state="inactive";
      assert(!gravity_id_group(bad, true));
    }
    for (int fault=0; fault<9; ++fault) {
      auto bad=gravity;
      switch (fault) {
        case 0: bad.fresh=false; break;
        case 1: bad.failed=true; break;
        case 2: bad.has_snapshot=false; break;
        case 3: bad.controllers[0].state="inactive"; break;
        case 4: bad.controllers[2].type_name="other"; break;
        case 5: bad.controllers[1].claimed_interfaces.pop_back(); break;
        case 6: bad.controllers[3].claimed_interfaces[5]="joint1/effort"; break;
        case 7: bad.controllers[3].name="gravity_compensation_controller"; break;
        case 8: bad.controllers.push_back({"joint4_calibration_controller","other","active",{}}); break;
      }
      assert(!gravity_id_group(bad));
    }
    ControllerRegistryCore registry;
    ControllerRequestBudget budget;
    for (uint64_t owner = 1; owner <= 8; ++owner) {
      for (int i = 0; i < 8; ++i) assert(budget.reserve(owner));
      assert(!budget.reserve(owner));
    }
    assert(budget.count() == 64 && !budget.reserve(9));
    // Dequeuing for slow native sends changes no budget; only send completion
    // or cancellation of queued work releases capacity.
    assert(!budget.reserve(1));
    budget.release(1); assert(budget.count() == 63 && budget.reserve(9));
    assert(!budget.reserve(1));
    budget.release(9); assert(budget.reserve(1));
    const auto zero = ControllerHealthPoll::Time{};
    assert(!registry.snapshot(zero).fresh && registry.snapshot(zero).query_state == "waiting");
    const auto first = registry.start(zero);
    const auto barrier = registry.snapshot(zero).started_query + 1; // Force arrives during query 1.
    assert(registry.snapshot(zero).query_pending && registry.snapshot(zero).query_state == "pending");
    registry.success(zero + 100ms, 1000000, {{"arm", "JTC", "active", {"joint1/position"}}});
    assert(controller_registry_json(registry.snapshot(zero + 100ms), "test").find(
      "\"claimed_interfaces\":[\"joint1/position\"]") != std::string::npos);
    assert(registry.snapshot(zero + 100ms).fresh && registry.snapshot(zero + 100ms).completed_query < barrier);
    assert(!registry.poll.due(zero + 500ms));
    registry.poll.expedite_success(zero + 500ms);
    assert(registry.poll.due(zero + 500ms));
    registry.start(zero + 500ms);
    registry.success(zero + 600ms, 1000500, {}); // Empty successful result is still a fresh snapshot.
    auto empty = registry.snapshot(zero + 600ms);
    assert(empty.fresh && empty.has_snapshot && empty.controllers.empty() && empty.sequence == 2 && empty.completed_query == barrier);
    assert(!registry.snapshot(zero + 3700ms).fresh && registry.snapshot(zero + 3700ms).query_state == "stale");
    registry.poll.expedite_success(zero + 1600ms);
    const auto second = registry.start(zero + 1600ms);
    auto expired = registry.snapshot(zero + 3600ms); // Timer has not run yet; old success remains within TTL.
    assert(!expired.fresh && expired.query_state == "timeout" && expired.has_snapshot && expired.sequence == 2);
    registry.fail(zero + 3600ms, "timeout", "timeout");
    assert(!registry.matches(first) && !registry.matches(second));
    assert(!registry.snapshot(zero + 3600ms).fresh && registry.snapshot(zero + 3600ms).retry_after_ms == 1000);
    registry.poll.expedite_success(zero + 3600ms); // A force request never bypasses failure backoff.
    assert(!registry.poll.due(zero + 3600ms));
    registry.start(zero + 4600ms);
    registry.success(zero + 4700ms, 1004600, {{"arm", "JTC", "inactive", {}}});
    const auto inactive = registry.snapshot(zero + 4700ms);
    assert(inactive.fresh && inactive.controllers.front().state == "inactive" && inactive.sequence == 3);
    registry.fail(zero + 4800ms, "unavailable", "service lost");
    const auto failed = registry.snapshot(zero + 4800ms);
    assert(!failed.fresh && failed.has_snapshot && failed.controllers.front().state == "inactive" && failed.sequence == 3);
    const auto json = controller_registry_json(failed, "test");
    assert(json.find("\"claimed_interfaces\":[]") != std::string::npos);
    assert(json.find("\"available\":false") != std::string::npos && json.find("\"type_name\":\"JTC\"") != std::string::npos);
    ControllerRegistryCore unsupported; unsupported.cache.supported = false;
    assert(unsupported.snapshot(zero).query_state == "unsupported");
    assert(controller_registry_json(unsupported.snapshot(zero), "test").find("snapshot_age_ms") == std::string::npos);
  }
  {
    using namespace easy_debug_bridge;
    GroupHoldRecovery recovery;
    assert(recovery.observe(0, 0, true) == GroupHoldResult::ready); // Entry already verified 200ms.
    assert(recovery.observe(1, 1, false) == GroupHoldResult::recovering);
    assert(recovery.observe(1.1, 1.1, true) == GroupHoldResult::recovering);
    assert(recovery.observe(1.4, 1.1, true) == GroupHoldResult::recovering); // Replaying a frame cannot prove stability.
    assert(recovery.observe(1.41, 1.29, true) == GroupHoldResult::recovering);
    assert(recovery.observe(1.42, 1.3, true) == GroupHoldResult::ready);
    assert(recovery.observe(2, 2, false) == GroupHoldResult::recovering);
    assert(recovery.observe(6.9, 6.9, true) == GroupHoldResult::recovering);
    assert(recovery.observe(7, 7, true) == GroupHoldResult::velocity_timeout);
    assert(recovery.stable_for_ms() > 99 && recovery.stable_for_ms() < 101);
    GroupHoldRecovery jitter;
    jitter.observe(0, 0, false);
    jitter.observe(4.8, 4.8, true);
    jitter.observe(4.9, 4.9, false);
    assert(jitter.observe(5, 5, true) == GroupHoldResult::velocity_timeout);
    GroupHoldRecovery late;
    late.observe(0, 0, false); late.observe(4.9, 4.9, true);
    assert(late.observe(5.1, 5.1, true) == GroupHoldResult::velocity_timeout);
    assert(late.stable_for_ms() > 99 && late.stable_for_ms() < 101);
    GroupHoldRecovery late_unstable;
    late_unstable.observe(0, 0, false); late_unstable.observe(4.9, 4.9, true);
    assert(late_unstable.observe(5.1, 5.1, false) == GroupHoldResult::velocity_timeout);
    assert(late_unstable.stable_for_ms() == 0);
    GroupHoldRecovery exact;
    exact.observe(0, 0, false); exact.observe(4.8, 4.8, true);
    assert(exact.observe(5, 5, true) == GroupHoldResult::ready);
    GroupHoldRecovery gap;
    gap.observe(0, 0, false); gap.observe(.1, .1, true);
    assert(gap.observe(1.2, 1.2, true) == GroupHoldResult::recovering);
    assert(gap.observe(1.4, 1.4, true) == GroupHoldResult::ready);
    PositionGroupTimeline timeline; timeline.last_s = 0; timeline.segment_complete(0, 3);
    timeline.hold_blocked = true; timeline.advance(1); assert(timeline.hold_remaining_s == 3);
    timeline.pause(2); timeline.advance(10); assert(timeline.hold_remaining_s == 3);
    timeline.resume(11); timeline.advance(12); assert(timeline.hold_remaining_s == 3);
    timeline.hold_blocked = false; timeline.advance(13); assert(timeline.hold_remaining_s == 2);
    assert(group_hold_position_valid({"joint4"}, {0}, {.02}));
    assert(!group_hold_position_valid({"joint4"}, {0}, {.020001}));
    assert(group_hold_position_valid({gripper_motion_joint()}, {0}, {.001}));
    assert(!group_hold_position_valid({gripper_motion_joint()}, {0}, {.001001}));
    assert(!group_hold_position_valid({"joint4"}, {0}, {NAN}));
    assert(!group_hold_position_valid({"joint4"}, {}, {0}));
    const auto failure = GroupHoldFailure{"velocity_timeout", "paused", 1000, 20, 100,
        motion_arrival_errors({"joint4"}, {.04}, {.041}, {.05})};
    const auto json = group_hold_failure_json(failure);
    assert(json.find("\"reason\":\"velocity_timeout\"") != std::string::npos);
    assert(json.find("\"target\":0.04") != std::string::npos);
    assert(json.find("\"required_stable_ms\":200") != std::string::npos);
  }
  {
    using namespace easy_debug_bridge;
    auto names = arm_motion_joints();
    std::vector<double> target(6, 0), actual(6, 0), velocity(6, 0);
    actual[3] = -.043679;
    const auto errors = motion_arrival_errors(names, target, actual, velocity);
    assert(errors[3].joint_name == "joint4" && errors[3].unit == "rad");
    assert(errors[3].position_error == -.043679 && errors[3].position_tolerance == .02);
    assert(errors[3].velocity_tolerance == .03 && errors[3].target == 0 && errors[3].actual == -.043679);
    assert(motion_arrival_json(errors).find("\"joint_name\":\"joint4\"") != std::string::npos);
    assert(motion_completion_stopped(names, actual, velocity)); // Endpoint error is diagnostic only.
    assert(!motion_target_reached(names, target, actual, velocity)); // Original drift tolerance remains.
    assert(motion_target_reached(names, actual, actual, velocity)); // Hold from measured endpoint.
    auto drifted = actual; drifted[3] += .021;
    assert(!motion_target_reached(names, actual, drifted, velocity));
    velocity[3] = .03; assert(motion_completion_stopped(names, actual, velocity));
    velocity[3] = .03001; assert(!motion_completion_stopped(names, actual, velocity));
    velocity[3] = NAN; assert(!motion_completion_stopped(names, actual, velocity));
    velocity[3] = 0; actual[3] = NAN; assert(!motion_completion_stopped(names, actual, velocity));
    auto rejects = [](auto f) { try { f(); } catch (const std::exception &) { return true; } return false; };
    assert(rejects([&] { motion_arrival_errors(names, target, actual, velocity); }));
    actual[3] = 0; target[0] = INFINITY;
    assert(rejects([&] { motion_arrival_errors(names, target, actual, velocity); }));
    target[0] = 0; names[0] = "unknown";
    assert(rejects([&] { motion_arrival_errors(names, target, actual, velocity); }));
    names[0] = "joint2";
    assert(rejects([&] { motion_arrival_errors(names, target, actual, velocity); }));
    assert(rejects([&] { motion_arrival_errors(arm_motion_joints(), {}, actual, velocity); }));
    const auto grip = motion_arrival_errors({gripper_motion_joint()}, {.02}, {.025}, {.001}).front();
    assert(grip.unit == "m" && grip.position_tolerance == .001 && grip.velocity_tolerance == .001);
    validate_arm_planning_limits(2, 2, true, true);
    for (double invalid : {0., -1., 2.00001, double(NAN), double(INFINITY)}) {
      assert(rejects([&] { validate_arm_planning_limits(invalid, 2, true, true); }));
      assert(rejects([&] { validate_arm_planning_limits(2, invalid, true, true); }));
    }
    assert(rejects([&] { validate_arm_planning_limits(2, 2, false, true); }));
    PositionMotionModel model; model.lower = std::vector<double>(6, -1); model.upper = std::vector<double>(6, 1);
    std::vector<TimedMotionPoint> path{{std::vector<double>(6, 0), std::vector<double>(6, 2), {}, {}, 0},
        {std::vector<double>(6, 1), std::vector<double>(6, 2), {}, {}, 500000000}};
    assert(stretch_motion(path, .5, model).back().velocities[0] == 2);
    path[0].velocities[0] = 2.01;
    assert(rejects([&] { stretch_motion(path, .5, model); }));
    path[0].velocities[0] = 2;
    path[0].accelerations = std::vector<double>(6, 0); path[1].accelerations = std::vector<double>(6, 0);
    path[0].accelerations[0] = 2.01;
    assert(rejects([&] { stretch_motion(path, .5, model); }));
  }
  {
    using namespace easy_debug_bridge;
    PositionMotionModel model; model.lower = std::vector<double>(6, -1); model.upper = std::vector<double>(6, 1);
    PositionGroupSpec spec{"group", "test", 2, {{"a", "A", std::vector<double>(6, 0), {}, 0, 1}, {"b", "B", std::vector<double>(6, .1), .03, 3, 2}}, true};
    validate_position_group(spec, model, true, 0, .05);
    auto rejects = [&](auto mutate) {
      auto invalid = spec; mutate(invalid); bool rejected = false;
      try { validate_position_group(invalid, model, true, 0, .05); } catch (const std::exception &) { rejected = true; }
      assert(rejected);
    };
    rejects([](auto &s) { s.steps[1].positions[5] = 2; }); // Future steps validated before preparation.
    rejects([](auto &s) { s.steps[1].gripper_position = .06; });
    rejects([](auto &s) { s.steps[0].motion_duration_s = 1; });
    rejects([](auto &s) { s.steps[1].motion_duration_s = 0; });
    rejects([](auto &s) { s.steps[1].hold_duration_s = -1; });
    rejects([](auto &s) { s.steps[1].hold_duration_s = std::numeric_limits<double>::infinity(); });
    rejects([](auto &s) { s.preparation_duration_s = std::numeric_limits<double>::quiet_NaN(); });
    rejects([](auto &s) { s.steps[1].id = "a"; });
    rejects([](auto &s) { s.steps[1].label = std::string(513, 'x'); });
    rejects([](auto &s) { s.steps.resize(101, s.steps[0]); });
    rejects([](auto &s) { s.steps.clear(); });
    rejects([](auto &s) { s.steps[0].hold_duration_s = 7 * 86400; });
    bool rejected = false;
    try { validate_position_group(spec, model, false, 0, .05); } catch (...) { rejected = true; }
    assert(rejected);
    PositionGroupTimeline t; t.last_s = 10;
    t.pause(11); assert(t.phase == "preparing" && t.pause_requested);
    t.segment_complete(12, 3); assert(t.phase == "paused" && t.elapsed_s == 0);
    t.advance(100); assert(t.elapsed_s == 0 && t.hold_remaining_s == 3);
    t.resume(101); t.advance(102); assert(t.elapsed_s == 1 && t.hold_remaining_s == 2);
    t.pause(103); assert(t.elapsed_s == 2 && t.hold_remaining_s == 1);
    t.advance(110); assert(t.elapsed_s == 2 && t.hold_remaining_s == 1);
    t.resume(111); t.advance(112); assert(t.elapsed_s == 3 && t.hold_remaining_s == 0);
    t.next(112); assert(t.index == 1 && t.phase == "moving");
    t.pause(113); assert(t.phase == "moving");
    t.segment_complete(114, 0); assert(t.phase == "paused" && t.elapsed_s == 5);
    t.resume(120); assert(t.hold_remaining_s == 0 && t.elapsed_s == 5);
  }
  {
    using namespace std::chrono_literals;
    using easy_debug_bridge::rgbd_preview_wait;
    using easy_debug_bridge::rgbd_preview_rate;
    assert(rgbd_preview_rate(60., true, false) == 30.);
    assert(rgbd_preview_rate(30., true, false) == 30.);
    assert(rgbd_preview_rate(7.5, true, false) == 7.5);
    assert(rgbd_preview_rate(30., true, true) == 10.);
    assert(rgbd_preview_rate(5., true, true) == 5.);
    assert(rgbd_preview_rate(45., false, false) == 45.);
    assert(rgbd_preview_rate(30., false, true) == 30.);
    const auto start = std::chrono::steady_clock::time_point(1s);
    const auto deadline = start + 500ms;
    using easy_debug_bridge::rgb_only_due;
    assert(!rgb_only_due(start + 99ms, start, start, 30.));
    assert(rgb_only_due(start + 100ms, start, start, 30.));
    assert(!rgb_only_due(start + 120ms, start, start, 30., true));
    assert(!rgb_only_due(start + 199ms, start, start, 30., true));
    assert(rgb_only_due(start + 200ms, start, start, 30., true));
    assert(rgb_only_due(start + 140ms, start, start + 100ms, 30., true));
    assert(!rgb_only_due(start + 260ms, start + 140ms, start + 100ms, 30., true));
    assert(!rgb_only_due(start + 130ms, start, start + 100ms, 30.));
    assert(rgb_only_due(start + 135ms, start, start + 100ms, 30.));
    assert(!rgb_only_due(start + 150ms, start, start, 5.));
    assert(!rgb_only_due(start + 500ms, start, start, 0.));
    assert(easy_debug_bridge::preview_write_fits(start + 450ms, deadline));
    assert(!easy_debug_bridge::preview_write_fits(start + 450ms + 1ns, deadline));
    assert(!easy_debug_bridge::preview_write_fits(deadline, deadline));
    assert(!easy_debug_bridge::preview_write_fits(deadline + 1ms, deadline));
    // At 15Hz an input arriving 1.67ms early should be processed when due,
    // independent of the poll phase. A pending TF must keep its retry cadence.
    const auto wait = rgbd_preview_wait(start, start + 65ms, 15., false);
    assert(wait >= 1666us && wait <= 1667us);
    assert(rgbd_preview_wait(start, start + 80ms, 12., false) < 3334us);
    assert(rgbd_preview_wait(start, start + 30ms, 30., false) < 3334us);
    assert(rgbd_preview_wait(start, start + 65ms, 15., true) == 10ms);
    using easy_debug_bridge::rgbd_preview_slot;
    assert(rgbd_preview_slot({}, start, 30.) == start);
    assert(rgbd_preview_slot(start, start + 42ms, 25.) == start + 40ms);
    assert(rgbd_preview_slot(start, start + 68ms, 25.) == start + 48ms);
    assert(rgbd_preview_slot(start, start + 200ms, 25.) == start + 200ms);
    assert(rgbd_preview_slot(start, start + 95ms, 12.) == start + 95ms);
    // Ordinary 24+ Hz preview can absorb a delayed wake without bursting
    // through the next full period or reducing the long-run target rate.
    const auto fps = rgbd_preview_rate(30., false, false);
    const auto interval = std::chrono::ceil<std::chrono::steady_clock::duration>(
        std::chrono::duration<double>(1. / fps));
    auto ordinary = start;
    for (int i = 1; i <= 300; ++i)
      ordinary = rgbd_preview_slot(ordinary, start + i * interval + (i % 2 ? 9ms : 0ms), fps);
    assert(ordinary == start + 300 * interval);
    assert(rgbd_preview_slot(ordinary, ordinary + interval * 3, fps) == ordinary + interval * 3);
    auto slot = start;
    for (int i = 1; i <= 100; ++i)
      slot = rgbd_preview_slot(slot, start + i * 40ms + (i % 2 ? 5ms : 0ms), 25.);
    assert(slot == start + 4s);
  }
  {
    using easy_debug_bridge::latest_rgbd_pair;
    constexpr int64_t now = 1'000'000'000;
    const auto select = [&](const std::vector<int64_t> &rgb, const std::vector<int64_t> &depth,
                            int64_t consumed_rgb = 0, int64_t consumed_depth = 0) {
      return latest_rgbd_pair(rgb, depth, now, consumed_rgb, consumed_depth);
    };
    // The RGB-only arrival at +33ms cannot steal the older synchronized depth.
    const auto exact = select({now, now + 33'000'000}, {now});
    assert(exact && exact->first == 0 && exact->second == 0);
    const auto newest = select({now, now + 33'000'000}, {now, now + 33'000'000});
    assert(newest && newest->first == 1 && newest->second == 1);
    // A new independent pair with jitter supersedes an old exact pair even
    // when the older samples arrived later.
    const auto jitter = select({now, now - 98'000'000}, {now - 98'000'000, now + 2'000'000});
    assert(jitter && jitter->first == 0 && jitter->second == 1);
    const auto expired = now - 500'000'000;
    const auto live = select({expired, now}, {expired, now - 1'000'000});
    assert(live && live->first == 1 && live->second == 1);
    assert(!select({expired}, {expired + 1}));
    assert(select({expired + 1}, {expired + 1}));
    assert(!select({now}, {now}, now, 0));
    assert(!select({now}, {now}, 0, now));
    assert(!select({0, -1}, {now}));
    assert(!select({now}, {now + 50'000'001}));
    assert(select({now}, {now + 50'000'000}));
    assert(!select({now - 100'000'000}, {now - 49'999'999}));
    assert(!select({}, {now}));
  }
  {
    using easy_debug_bridge::ControllerHealthPoll;
    using namespace std::chrono_literals;
    ControllerHealthPoll poll;
    auto now = ControllerHealthPoll::Time{};
    assert(poll.due(now));
    const auto first = poll.start(now);
    assert(poll.pending() && !poll.due(now + 10s));
    assert(!poll.expired(now + 1999ms) && poll.expired(now + 2s));
    bool duplicate_rejected = false;
    try { poll.start(now + 100ms); } catch (const std::logic_error &) { duplicate_rejected = true; }
    assert(duplicate_rejected);
    assert(poll.matches(first));
    assert(std::abs(poll.latency(now + 1300ms) - 1.3) < 1e-9);
    poll.succeeded(now + 1300ms);
    assert(!poll.matches(first));
    assert(!poll.due(now + 2299ms) && poll.due(now + 2300ms));
    now += 2300ms;
    // Persistent failures back off 1/2/4/8 seconds, without accumulating requests.
    for (const auto delay : {1s, 2s, 4s, 8s, 8s}) {
      const auto old = poll.start(now);
      now += 2s;
      assert(poll.expired(now));
      poll.failed(now);
      assert(!poll.pending() && !poll.matches(old));
      assert(!poll.due(now + delay - 1ms) && poll.due(now + delay));
      now += delay;
    }
    // Recovery restores normal scheduling; a service disappearance also backs off.
    poll.start(now); poll.succeeded(now);
    assert(!poll.due(now + 999ms) && poll.due(now + 1s));
    now += 1s;
    poll.failed(now);
    assert(!poll.due(now + 999ms) && poll.due(now + 1s));
  }
  {
    using namespace easy_debug_bridge;
    const GripperCalibration c{-.008612826752, .004282757541, 0, .05};
    auto rejects = [](auto f) { try { f(); } catch (const std::exception &) { return true; } return false; };
    assert(std::abs(calibrated_gripper_value({gripper_motion_joint()}, {.497253418}, c)) < 1e-8);
    assert(std::abs(calibrated_gripper_value({gripper_motion_joint()}, {-5.308041573}, c) - .05) < 1e-8);
    assert(std::abs(calibrated_gripper_value({gripper_motion_joint()}, {2}, c, true) - 2*c.scale) < 1e-12);
    for (const auto &invalid : {GripperCalibration{0, 0, 0, .05}, GripperCalibration{NAN, 0, 0, .05},
        GripperCalibration{1, INFINITY, 0, .05}, GripperCalibration{1, 0, -.01, .05},
        GripperCalibration{1, 0, 0, .0715}, GripperCalibration{1, 0, .05, .05}})
      assert(rejects([&] { validate_gripper_calibration(invalid); }));
    assert(rejects([&] { calibrated_gripper_value({"joint7"}, {0}, c); }));
    assert(rejects([&] { calibrated_gripper_value({gripper_motion_joint(), gripper_motion_joint()}, {0, 0}, c); }));
    assert(rejects([&] { calibrated_gripper_value({gripper_motion_joint()}, {NAN}, c); }));
    assert(!same_motion_joints({"joint1", "joint1"}, {"joint1", "joint1"}));
    const PositionMotionModel arm{std::vector<double>(6, -1), std::vector<double>(6, 1), std::vector<double>(6, 0)};
    const auto gripper = gripper_motion_model(arm, c, false);
    const auto combined = gripper_motion_model(arm, c, true);
    assert(gripper.joint_names == std::vector<std::string>{gripper_motion_joint()});
    assert(combined.joint_names.size() == 7 && combined.lower.back() == 0 && combined.upper.back() == .05);
    assert(edited_motion_target({.025}, {{gripper_motion_joint(), .04}}, gripper) == std::vector<double>{.04});
    const std::vector<double> actual{.1, .2, .3, .4, .5, .6, .025};
    const auto target = edited_motion_target(actual, {{"joint2", -.2}, {gripper_motion_joint(), .04}}, combined);
    assert((target == std::vector<double>{.1, -.2, .3, .4, .5, .6, .04}));
    assert(rejects([&] { edited_motion_target(actual, {{gripper_motion_joint(), .06}}, combined); }));
    assert(rejects([&] { edited_motion_target(actual, {{gripper_motion_joint(), NAN}}, combined); }));
    assert(rejects([&] { edited_motion_target(actual, {{gripper_motion_joint(), 0}, {gripper_motion_joint(), .01}}, combined); }));
    assert(rejects([&] { edited_motion_target(actual, {{"joint7", 0}}, combined); }));
    assert(rejects([&] { edited_motion_target(actual, {}, combined); }));
    assert(motion_target_reached(gripper.joint_names, {.025}, {.0255}, {0}));
    assert(!motion_target_reached(gripper.joint_names, {.025}, {.027}, {0}));
    assert(!motion_target_reached(gripper.joint_names, {.025}, {.025}, {.002}));
    assert(!motion_target_reached(gripper.joint_names, {NAN}, {.025}, {0}));
    assert(!motion_stopped(gripper.joint_names, {NAN}));
    const std::vector<TimedMotionPoint> path{{{0}, {0}, {0}, {}, 0}, {{.05}, {0}, {0}, {}, 10000000000}};
    const auto diagnostic_error = [&](std::vector<TimedMotionPoint> candidate, double seconds) {
      try { stretch_motion(candidate, seconds, gripper, {.02}, {.04}); }
      catch (const std::exception &e) { return std::string(e.what()); }
      assert(false); return std::string{};
    };
    auto excessive = path; excessive.front().velocities = {.03};
    const auto velocity_error = diagnostic_error(excessive, 10);
    for (const auto *field : {"joint=gripper_finger_left_joint", "unit=m", "segment=0->1", "velocity_endpoints=", "velocity_limit=", "acceleration_limit=", "t_s=[", "time_scale=1", "p=[", "v=[", "a=["})
      assert(velocity_error.find(field) != std::string::npos);
    excessive = path; excessive.back().accelerations = {.05};
    assert(diagnostic_error(excessive, 10).find("acceleration_endpoints=") != std::string::npos);
    auto interior = path; interior.back().positions = {.04}; interior.back().time_ns = 3000000000;
    assert(diagnostic_error(interior, 3).find("subdivision_depth=1") != std::string::npos);
    // Reported 100 ms opening: endpoint derivatives fit, quintic interior does not.
    const std::vector<TimedMotionPoint> reported{{{.000003285532861328419}, {0}, {0}, {.7}, 0},
        {{.00020328553286132846}, {.004}, {.04}, {.7}, 100000000}};
    size_t retries = 0;
    const auto on_retry = [&](double before, double after, const std::string &reason) {
      ++retries; assert(after == before * 1.25); assert(reason.find("joint=gripper_finger_left_joint") != std::string::npos);
    };
    TimedMotionPoint no_motion{{.035142591294956657}, {0}, {0}, {}, 0};
    const std::vector<double> reached_target{.034947236180305478};
    assert(valid_gripper_no_motion_plan(no_motion, gripper, reached_target, no_motion.positions));
    assert(!valid_gripper_no_motion_plan(no_motion, gripper, {.033}, no_motion.positions));
    assert(!valid_gripper_no_motion_plan(no_motion, gripper, reached_target, {.036}));
    assert(!valid_gripper_no_motion_plan(no_motion, gripper, reached_target, {NAN}));
    assert(!valid_gripper_no_motion_plan(no_motion, gripper, {.051}, {.051}));
    for (int fault=0; fault<7; ++fault) {
      auto bad=no_motion;
      if(fault==0) bad.time_ns=1;
      if(fault==1) bad.positions={NAN};
      if(fault==2) bad.positions={.035, .035};
      if(fault==3) bad.velocities={.0001};
      if(fault==4) bad.accelerations={NAN};
      if(fault==5) bad.effort={1};
      if(fault==6) bad.accelerations={0,0};
      assert(!valid_gripper_no_motion_plan(bad, gripper, reached_target, no_motion.positions));
    }
    auto wrong_model=gripper; wrong_model.joint_names={"joint1"};
    assert(!valid_gripper_no_motion_plan(no_motion, wrong_model, reached_target, no_motion.positions));
    const auto automatic = automatic_motion_timing(reported, gripper, {.02}, {.04}, on_retry);
    assert(automatic.duration_s == .125 && automatic.adjustments == 1 && retries == 1);
    assert(automatic.points.back().time_ns == 125000000);
    for (size_t i = 0; i < reported.size(); ++i) {
      assert(automatic.points[i].positions == reported[i].positions && automatic.points[i].effort == reported[i].effort);
      assert(std::abs(automatic.points[i].velocities[0] - reported[i].velocities[0]/1.25) < 1e-12);
      assert(std::abs(automatic.points[i].accelerations[0] - reported[i].accelerations[0]/(1.25*1.25)) < 1e-12);
    }
    // Explicit timing still refuses the original unsafe duration.
    assert(rejects([&] { stretch_motion(reported, .1, gripper, {.02}, {.04}); }));
    const auto unchanged = automatic_motion_timing(path, gripper, {.02}, {.04});
    assert(unchanged.adjustments == 0 && unchanged.duration_s == 10 && unchanged.points.back().velocities == path.back().velocities);
    auto impossible = reported; impossible.front().velocities = {1e6}; retries = 0;
    assert(rejects([&] { automatic_motion_timing(impossible, gripper, {.02}, {.04}, on_retry); }));
    assert(retries == 8);
    retries = 0; auto invalid_auto = path; invalid_auto.front().velocities.clear();
    assert(rejects([&] { automatic_motion_timing(invalid_auto, gripper, {.02}, {.04}, on_retry); }));
    invalid_auto = path; invalid_auto.front().positions = {NAN};
    assert(rejects([&] { automatic_motion_timing(invalid_auto, gripper, {.02}, {.04}, on_retry); }));
    invalid_auto = path; invalid_auto.front().velocities = {-.001};
    assert(rejects([&] { automatic_motion_timing(invalid_auto, gripper, {.02}, {.04}, on_retry); }));
    assert(retries == 0);
    const auto one_point = motion_point_summary({{.029438824448436887},{0},{0},{},0},0);
    assert(one_point.find("index=0 time_s=0 positions=[") != std::string::npos);
    const auto bounded_point = motion_point_summary({std::vector<double>(10000,1),{},{},{},0},0);
    assert(bounded_point.size() < 512 && bounded_point.find("count=10000") != std::string::npos);
    const auto summaries = motion_plan_summaries(path, gripper, {.02}, {.04});
    assert(summaries.size() == 1 && summaries.front().find("unit=m") != std::string::npos);
    assert(summaries.front().find("p_knot_peak=") != std::string::npos);
    assert(summaries.front().size() < 1024);
    auto incomplete = path; incomplete.front().velocities.clear(); incomplete.back().accelerations = {NAN};
    const auto incomplete_summary = motion_plan_summaries(incomplete, gripper, {.02}, {.04}).front();
    assert(incomplete_summary.find("missing=1") != std::string::npos && incomplete_summary.find("nonfinite=1") != std::string::npos);
    assert(motion_plan_summaries({}, gripper, {}, {}).size() == 1);
    assert(stretch_motion(path, 10, gripper, {.02}, {.04}).back().positions.front() == .05);
    assert(rejects([&] { stretch_motion(path, .1, gripper, {.02}, {.04}); }));
    auto malformed = path; malformed.back().velocities.push_back(0);
    assert(rejects([&] { stretch_motion(malformed, 10, gripper, {.02}, {.04}); }));
    auto overshoot = path;
    overshoot.front().velocities = {-.001};
    // Every knot and derivative limit passes, but interpolation drives past the closed stop.
    assert(rejects([&] { stretch_motion(overshoot, 10, gripper, {.02}, {.04}); }));
    overshoot.front().accelerations.clear(); overshoot.back().accelerations.clear();
    assert(rejects([&] { stretch_motion(overshoot, 10, gripper, {.02}, {.04}); }));
    malformed = path; malformed.front().velocities.clear();
    assert(rejects([&] { stretch_motion(malformed, 20, gripper, {.02}, {.04}); }));
  }
  {
    easy_debug_bridge::MotionLog log;
    log.append(1, "secret", "planning", "private target", "info");
    log.append(0, "", "health", "global warning\nwith quotes \"", "warn");
    assert(log.page(2, 0).find("private target") == std::string::npos);
    assert(log.page(1, 0).find("private target") != std::string::npos);
    assert(log.page(2, 0).find("global warning\\nwith quotes \\\"") != std::string::npos);
    assert(log.page(1, 2).find("\"motion_logs\":[]") != std::string::npos);
    for (int i = 0; i < 2100; ++i) log.append(1, "id", "feedback", "data", "info");
    assert(log.page(1, 1).find("\"motion_log_truncated\":true") != std::string::npos);
    assert(log.page(1, 1).find("\"motion_log_cursor\":310") != std::string::npos);
    assert(log.page(2, 0).find("\"motion_log_cursor\":2102") != std::string::npos);
  }
  {
    using namespace easy_debug_bridge;
    const PositionMotionModel model{{-1, -1, -1, -1, -1, -1}, {1, 1, 1, 1, 1, 1}, {0, 0, 0, 0, 0, 0}};
    assert(arm_joint_set({"joint6", "joint5", "joint4", "joint3", "joint2", "joint1"}));
    assert(!arm_joint_set({"joint1", "joint1", "joint3", "joint4", "joint5", "joint6"}));
    const auto ordered = ordered_arm_values({"joint6", "joint1", "joint2", "joint3", "joint4", "joint5"}, {6, 1, 2, 3, 4, 5});
    assert((ordered == std::vector<double>{1, 2, 3, 4, 5, 6}));
    auto rejected = [](auto operation) { try { operation(); } catch (...) { return true; } return false; };
    assert(rejected([] { ordered_arm_values({"joint1", "joint1"}, {0, 0}); }));
    assert(rejected([] { ordered_arm_values({"joint1"}, {0}); }));
    assert(rejected([&] { ordered_arm_values(arm_motion_joints(), {0, 0, NAN, 0, 0, 0}); }));
    assert(rejected([&] { ordered_arm_values(arm_motion_joints(), {0, 0, 0, 0, 0}); }));
    assert(rejected([&] { validate_position_target({0, 0, 0, 0, 0, 2}, model); }));
    assert(rejected([&] { validate_position_target({0, 0, 0, 0, 0, NAN}, model); }));
    validate_position_target(model.home, model);
    // The measured start can be just outside the URDF range. Caller inputs
    // and explicit targets must not inherit this allowance.
    const PositionMotionModel arm{{-2.8,-3.14,-3.14,-1.87,-1.57,-3.14}, {2.8,0,0,1.57,1.57,3.14}, {}};
    const std::vector<double> startup{0,.00438690185546875,.00133514404296875,0,0,0};
    const std::vector<double> later{0,.00133514404296875,-.00553131103515625,0,0,0};
    auto normalized = later;
    normalized[1] = 0;
    assert(bounded_motion_start(later, arm) == normalized);
    assert(bounded_motion_start(normalized, arm) == normalized);
    for (size_t i = 0; i < arm.joint_names.size(); ++i) {
      for (const double sign : {-1., 1.}) {
        const double bound = sign < 0 ? arm.lower[i] : arm.upper[i];
        auto measurement = normalized;
        measurement[i] = bound + sign * .01;
        assert(bounded_motion_start(measurement, arm)[i] == bound);
        assert(rejected([&] { validate_position_target(measurement, arm); }));
        measurement[i] = std::nextafter(measurement[i], sign * INFINITY);
        assert(rejected([&] { bounded_motion_start(measurement, arm); }));
      }
    }
    assert(rejected([&] { bounded_motion_start({0,0}, arm); }));
    assert(rejected([&] { bounded_motion_start({0,NAN,0,0,0,0}, arm); }));
    assert(rejected([&] { bounded_motion_start({0,0,INFINITY,0,0,0}, arm); }));
    auto malformed = arm;
    malformed.upper[1] = NAN;
    assert(rejected([&] { bounded_motion_start(startup, malformed); }));
    malformed.upper[1] = -4.;
    assert(rejected([&] { bounded_motion_start(startup, malformed); }));
    malformed.lower.pop_back();
    assert(rejected([&] { bounded_motion_start(startup, malformed); }));
    const auto held = edited_motion_target(startup, {{"joint1", .1}}, arm);
    assert((held == std::vector<double>{.1,0,0,0,0,0}));
    assert(startup[1] > 0 && startup[2] > 0);
    assert(joint_rotation_target(startup, "joint1", .1, arm) == held);
    assert(combined_joint_target(startup, {{"joint1", .1}}, arm) == held);
    assert(rejected([&] { joint_rotation_target(startup, "joint2", .0001, arm); }));
    assert(rejected([&] { combined_joint_target(startup, {{"joint2", .0001}}, arm); }));
    assert(rejected([&] { stretch_motion({{startup, {}, {}, {}, 0}, {held, {}, {}, {}, 1000000000}},
                                         1., arm); }));
    const std::vector<double> zero(6, 0.);
    std::vector<TimedMotionPoint> inward{
      {bounded_motion_start(startup, arm), zero, {}, {}, 0},
      {{0,-.1,-.1,0,0,0}, zero, {}, {}, 1000000000}};
    assert(stretch_motion(inward, 1., arm).size() == 2);
    inward.front().velocities[1] = .01;  // Legal knots, outward cubic at the upper stop.
    assert(rejected([&] { stretch_motion(inward, 1., arm); }));
    assert(rejected([&] { validate_position_target(startup, arm); }));
    assert(rejected([&] { edited_motion_target(startup, {{"joint2", .0001}}, arm); }));
    assert(rejected([&] { edited_motion_target({0,.010001,0,0,0,0}, {{"joint2", -.1}}, arm); }));
    assert(rejected([&] { edited_motion_target({0,0,0,0,0,0,.0501}, {{"joint1", .1}},
        gripper_motion_model(arm, {-.008612826752, .004282757541, 0, .05}, true)); }));
    assert(position_target_reached(model.home, model.home, model.home));
    assert(!position_target_reached(model.home, {0, 0, 0, 0, 0, .03}, model.home));
    assert(!position_target_reached(model.home, model.home, {0, 0, 0, 0, 0, .1}));
    assert(!position_target_reached(model.home, model.home, {0, 0, 0, 0, 0, NAN}));
    const auto actual = std::vector<double>{.1, .2, .3, .4, .5, .6};
    assert((combined_joint_target(actual, {{"joint1", -.2}, {"joint6", -.6}}, model) ==
        std::vector<double>{-.2, .2, .3, .4, .5, -.6}));
    assert(rejected([&] { combined_joint_target(actual, {}, model); }));
    assert(rejected([&] { combined_joint_target(actual, {{"joint1", 0}, {"joint1", .1}}, model); }));
    assert(rejected([&] { combined_joint_target(actual, {{"joint7", 0}}, model); }));
    assert(rejected([&] { combined_joint_target(actual, {{"joint1", NAN}}, model); }));
    assert(rejected([&] { combined_joint_target(actual, {{"joint1", 2}}, model); }));
    for (double seconds : {double(NAN), double(INFINITY), -.1, 0., 2147483648.})
      assert(rejected([&] { validate_motion_duration(seconds); }));
    validate_motion_duration(.001); validate_motion_duration(121);
    const std::vector<TimedMotionPoint> path{
        {model.home, std::vector<double>(6, .4), std::vector<double>(6, .8), {}, 0},
        {actual, std::vector<double>(6, .4), std::vector<double>(6, .8), {}, 2000000000}};
    const auto stretched = stretch_motion(path, 4, model);
    assert(stretched.back().time_ns == 4000000000 && stretched.front().time_ns == 0);
    assert(stretched.back().positions == actual);
    assert(stretch_motion(path, 5.125, model).back().time_ns == 5125000000);
    assert(stretched.back().velocities == std::vector<double>(6, .2));
    assert(stretched.back().accelerations == std::vector<double>(6, .2));
    // Endpoint derivatives alone are insufficient: this spline exceeds the
    // limit inside the segment at its original duration.
    assert(rejected([&] { stretch_motion(path, 2, model, std::vector<double>(6, 1), std::vector<double>(6, 1)); }));
    const std::vector<TimedMotionPoint> safe_path{
        {model.home, model.home, model.home, {}, 0},
        {std::vector<double>(6,.1), model.home, model.home, {}, 2000000000}};
    assert(stretch_motion(safe_path, 1., model).back().time_ns == 1000000000);
    assert(rejected([&] { stretch_motion(safe_path, .05, model); }));
    assert(rejected([&] { stretch_motion(path, .2, model); }));
    assert(rejected([&] { stretch_motion({}, 5, model); }));
    auto invalid_path = path; invalid_path.back().time_ns = 0;
    assert(rejected([&] { stretch_motion(invalid_path, 5, model); }));
    invalid_path = path; invalid_path.back().positions[0] = NAN;
    assert(rejected([&] { stretch_motion(invalid_path, 5, model); }));
    invalid_path = path; invalid_path.back().accelerations[0] = NAN;
    assert(rejected([&] { stretch_motion(invalid_path, 5, model); }));
    invalid_path = path; invalid_path.back().velocities.pop_back();
    assert(rejected([&] { stretch_motion(invalid_path, 5, model); }));
    std::vector<std::string> claims;
    for (const auto &joint : arm_motion_joints()) claims.push_back(joint + "/position");
    assert(!arm_position_velocity_claimed(claims));
    for (const auto &joint : arm_motion_joints()) claims.push_back(joint + "/velocity");
    assert(arm_position_velocity_claimed(claims));
    claims.pop_back(); assert(!arm_position_velocity_claimed(claims));
  }

  const auto now = std::chrono::steady_clock::now();
  assert(easy_debug_bridge::should_report_rgbd_tf_failure({}, now));
  assert(!easy_debug_bridge::should_report_rgbd_tf_failure(now - std::chrono::milliseconds(300), now));
  assert(easy_debug_bridge::should_report_rgbd_tf_failure(now - std::chrono::milliseconds(500), now));
  easy_debug_bridge::ImageInterests interests;
  interests.add("/image", 1); interests.add("/image", 1); interests.add("/image", 2);
  assert(interests.clients("/image").size() == 2);
  assert(!interests.remove("/image", 1));
  assert(interests.clients("/image").count(2));
  interests.add("/other_image", 2);
  const auto empty = interests.disconnect(2);
  assert(empty.size() == 2);
  assert(interests.clients("/image").empty());
  assert(!interests.remove("/missing", 1));
  const auto resource = easy_debug_bridge::binary_resource_frame("{}", {1, 2, 3});
  assert(resource.size() == 13 && resource[2] == 'R' && resource[7] == 2 && resource[10] == 1);
  CommandFields command;
  command.mode = 1;
  command.position = 0.6;
  command.velocity = 0.2;
  command.kp = 80.0;
  command.kd = 12.0;
  command.effort = 0.5;
  command.confirmation = "ARMED";
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::Ok);
  assert(easy_debug_bridge::requested_command_mask(command) == 0x01U);

  command.confirmation = "";
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::NotArmed);
  command.confirmation = "ARMED";
  command.mode = 4;
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::InvalidMode);
  command.mode = 1;
  command.position = std::nan("");
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::NonFinite);
  command.position = 0.0;
  command.effort = 1.01;
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::EffortLimit);
  command.effort = 0.5;
  command.mask_specified = true;
  command.requested_joint_mask = 0;
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::EmptyJointMask);
  command.requested_joint_mask = 0x05U;
  command.positions = {0.1, 0.0, 0.2};
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::Ok);
  command.positions[1] = std::nan("");
  assert(easy_debug_bridge::validate_command(command) == CommandValidation::NonFinite);
  command.positions[1] = 0.0;

  assert(easy_debug_bridge::resolve_command_mask(0x01U, 0x01U) == 0x01U);
  assert(easy_debug_bridge::resolve_command_mask(0x05U, 0x01U) == 0);
  assert(easy_debug_bridge::resolve_command_mask(0x05U, 0x07U) == 0x05U);
  assert(easy_debug_bridge::resolve_command_mask(0U, 0xFFU) == 0);

  double position[4] = {9, 9, 9, 9};
  double velocity[4] = {9, 9, 9, 9};
  double kp[4] = {9, 9, 9, 9};
  double kd[4] = {9, 9, 9, 9};
  double effort[4] = {9, 9, 9, 9};
  easy_debug_bridge::fill_joint_command_channels(
      0x05U, command, 4, position, velocity, kp, kd, effort);
  assert(position[0] == 0.1 && position[1] == 0.0 && position[2] == 0.2 && position[3] == 0.0);
  assert(velocity[0] == 0.2 && velocity[1] == 0.0 && velocity[2] == 0.2 && velocity[3] == 0.0);
  assert(kp[0] == 80.0 && kp[2] == 80.0 && kp[1] == 0.0);
  assert(kd[0] == 12.0 && effort[0] == 0.5 && effort[1] == 0.0);

  CommandFields legacy;
  legacy.mode = 1;
  legacy.position = 0.35;
  legacy.velocity = 0.0;
  legacy.kp = 8.0;
  legacy.kd = 2.0;
  legacy.effort = 0.0;
  legacy.confirmation = "ARMED";
  double legacy_position[2] = {};
  double legacy_velocity[2] = {};
  double legacy_kp[2] = {};
  double legacy_kd[2] = {};
  double legacy_effort[2] = {};
  easy_debug_bridge::fill_joint_command_channels(
      0x01U, legacy, 2, legacy_position, legacy_velocity, legacy_kp, legacy_kd, legacy_effort);
  assert(legacy_position[0] == 0.35 && legacy_position[1] == 0.0);
  assert(legacy_kp[0] == 8.0 && legacy_kp[1] == 0.0);

  uint32_t sequence = 41;
  const auto track = easy_debug_bridge::allocate_sequences(sequence, 1);
  assert((track == std::vector<uint32_t>{42}));
  const auto disable = easy_debug_bridge::allocate_sequences(sequence, 3);
  assert((disable == std::vector<uint32_t>{43, 44, 45}));
  assert(sequence == 45);

  assert(easy_debug_bridge::fully_qualified_node_name("/", "controller_manager") ==
         "/controller_manager");
  assert(easy_debug_bridge::fully_qualified_node_name("/robot", "driver") ==
         "/robot/driver");
  assert(easy_debug_bridge::fully_qualified_node_name("robot", "driver") ==
         "/robot/driver");
  assert(easy_debug_bridge::is_valid_graph_name("/stm32/joint_commands"));
  assert(easy_debug_bridge::is_valid_graph_name("/arm/follow_joint_trajectory/_action/status"));
  assert(!easy_debug_bridge::is_valid_graph_name("stm32/joint_commands"));
  assert(!easy_debug_bridge::is_valid_graph_name("/stm32//status"));
  assert(!easy_debug_bridge::is_valid_graph_name("/stm32/status/"));
  assert(!easy_debug_bridge::is_valid_graph_name("/stm32/status;rm"));
  assert(easy_debug_bridge::is_robot_description_topic("/robot_description"));
  assert(easy_debug_bridge::is_robot_description_topic("/arm/robot_description"));
  assert(!easy_debug_bridge::is_robot_description_topic("/robot_description_semantic"));
  assert(!easy_debug_bridge::is_robot_description_topic("/debug/robot_description_copy"));

  const std::filesystem::path package_root("/opt/robot/share/rebotarm_gazebo");
  assert(easy_debug_bridge::package_resource_path(package_root, "meshes/base_link.STL") ==
         package_root / "meshes/base_link.STL");
  assert(easy_debug_bridge::package_resource_path(package_root, "meshes/../textures/base.png") ==
         package_root / "textures/base.png");
  assert(!easy_debug_bridge::package_resource_path(package_root, "../secret.txt"));
  assert(!easy_debug_bridge::package_resource_path(package_root, "/etc/passwd"));
  assert(!easy_debug_bridge::package_resource_path(package_root, "."));

  using easy_debug_bridge::TrajectoryCommand;
  using easy_debug_bridge::TrajectoryPointSpec;
  using easy_debug_bridge::TrajectoryValidation;

  assert(easy_debug_bridge::is_trajectory_topic("/arm/trajectory_controller/joint_trajectory"));
  assert(easy_debug_bridge::is_trajectory_topic("/joint_trajectory"));
  assert(!easy_debug_bridge::is_trajectory_topic("/arm/trajectory_controller/joint_trajectory/"));
  assert(!easy_debug_bridge::is_trajectory_topic("arm/joint_trajectory"));
  assert(!easy_debug_bridge::is_trajectory_topic("/arm//joint_trajectory"));
  assert(!easy_debug_bridge::is_trajectory_topic("/arm/joint trajectory"));
  assert(!easy_debug_bridge::is_trajectory_topic("/stm32/joint_commands"));

  TrajectoryCommand trajectory;
  trajectory.topic = "/arm/trajectory_controller/joint_trajectory";
  trajectory.joint_names = {"joint1", "joint2"};
  trajectory.points = {{ {0.1, 0.2}, {}, 0.1 }, { {0.3, 0.4}, {0.0, 0.0}, 0.5 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::Ok);
  assert(easy_debug_bridge::trajectory_validation_message(TrajectoryValidation::Ok).empty());

  trajectory.topic = "/stm32/joint_commands";
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::InvalidTopic);
  trajectory.topic = "/arm/trajectory_controller/joint_trajectory";

  trajectory.joint_names.clear();
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::EmptyJoints);
  trajectory.joint_names.assign(33, "joint");
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::TooManyJoints);
  trajectory.joint_names = {"joint1", "joint2"};
  trajectory.joint_names[1] = "joint 2";
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::InvalidJointName);
  trajectory.joint_names = {"joint1", "joint1"};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::DuplicateJointName);
  trajectory.joint_names = {"joint1", "joint2"};

  const auto points = trajectory.points;
  trajectory.points.clear();
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::EmptyPoints);
  trajectory.points.assign(65, TrajectoryPointSpec{{0.0, 0.0}, {}, 1.0});
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::TooManyPoints);

  trajectory.points = {{ {0.1}, {}, 0.1 }, { {0.3, 0.4}, {}, 0.5 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::SizeMismatch);
  trajectory.points = {{ {0.1, 0.2}, {0.0}, 0.1 }, { {0.3, 0.4}, {}, 0.5 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::SizeMismatch);

  trajectory.points = {{ {0.1, std::nan("")}, {}, 0.1 }, { {0.3, 0.4}, {}, 0.5 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::NonFinite);
  trajectory.points = {{ {0.1, 0.2}, {}, 0.0 }, { {0.3, 0.4}, {}, 0.5 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::NonPositiveTime);
  trajectory.points = {{ {0.1, 0.2}, {}, 0.4 }, { {0.3, 0.4}, {}, 0.4 }};
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::NonMonotonicTime);

  trajectory.points = points;
  assert(easy_debug_bridge::validate_trajectory_command(trajectory) == TrajectoryValidation::Ok);
  assert(!easy_debug_bridge::trajectory_validation_message(TrajectoryValidation::SizeMismatch).empty());
  assert(!easy_debug_bridge::trajectory_validation_message(TrajectoryValidation::NonMonotonicTime).empty());

  const auto lead = easy_debug_bridge::duration_fields(0.1);
  assert(lead.first == 0 && lead.second == 100000000);
  const auto total = easy_debug_bridge::duration_fields(1.25);
  assert(total.first == 1 && total.second == 250000000);

  assert(easy_debug_bridge::base64_encode({}) == "");
  assert(easy_debug_bridge::base64_encode({1, 2, 3}) == "AQID");
  assert(easy_debug_bridge::base64_encode({255, 0, 128, 64}) == "/wCAQA==");
  const auto image_frame = easy_debug_bridge::binary_image_frame("{\"width\":2}", {1, 2, 3});
  assert(std::string(image_frame.begin(), image_frame.begin() + 4) == "RCI1");
  assert(image_frame[4] == 0 && image_frame[5] == 0 && image_frame[6] == 0 && image_frame[7] == 11);
  assert(std::string(image_frame.begin() + 8, image_frame.begin() + 19) == "{\"width\":2}");
  assert((std::vector<uint8_t>(image_frame.begin() + 19, image_frame.end()) ==
          std::vector<uint8_t>{1, 2, 3}));
  sequence = UINT32_MAX;
  const auto wrapped = easy_debug_bridge::allocate_sequences(sequence, 1);
  assert(wrapped.front() == 0);

  {
    using easy_debug_bridge::GravityIdGoalFields;
    using easy_debug_bridge::GravityIdGoalValidation;
    GravityIdGoalFields goal;
    goal.confirmation = "ARMED";
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::Ok);
    assert(easy_debug_bridge::gravity_id_effective_mask(0) == 0x3Fu);
    assert(easy_debug_bridge::gravity_id_effective_mask(0x15) == 0x15u);
    goal.confirmation = "";
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::NotArmed);
    goal.confirmation = "ARMED";
    goal.mode = 9;
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::InvalidMode);
    goal.mode = 1;
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::PayloadRejected);
    goal.mode = 0;
    goal.settle_time_s = std::nan("");
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::NonFinite);
    goal.settle_time_s = 1.0;
    goal.max_effort_nm = 28.0;
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::Ok);
    goal.max_effort_nm = std::nextafter(28.0, 29.0);
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::EffortLimit);
    goal.max_effort_nm = -0.1;
    assert(easy_debug_bridge::validate_gravity_id_goal(goal) == GravityIdGoalValidation::Negative);
    assert(!easy_debug_bridge::gravity_id_goal_validation_message(GravityIdGoalValidation::NotArmed).empty());
  }


  {
    const auto frame = easy_debug_bridge::binary_rgbd_frame("{}", {9}, {8, 7});
    assert(frame == std::vector<uint8_t>({'R', 'C', 'D', '1', 0, 0, 0, 2, '{', '}', 9, 8, 7}));
    assert(easy_debug_bridge::bytes_per_pixel("rgb8") == 3);
    assert(easy_debug_bridge::bytes_per_pixel("16UC1") == 2);
    assert(easy_debug_bridge::bytes_per_pixel("32FC1") == 4);
    assert(easy_debug_bridge::stamps_within_tolerance(1, 0, 1, 40'000'000, 50'000'000));
    assert(!easy_debug_bridge::stamps_within_tolerance(1, 0, 1, 60'000'000, 50'000'000));
    const auto size = easy_debug_bridge::choose_preview_size(640, 480, 320, 240);
    assert(size.width == 320 && size.height == 240);
    double k[9] = {200, 0, 100, 0, 200, 50, 0, 0, 1};
    const auto sk = easy_debug_bridge::scale_intrinsics(k, 640, 480, 320, 240);
    assert(std::abs(sk[0] - 100.0) < 1e-9);
    assert(std::abs(sk[2] - 50.0) < 1e-9);
    // 2x2 rgb8 → 1x1 nearest
    const uint8_t src[] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12};
    const auto ds = easy_debug_bridge::downsample_image_nn(
        src, sizeof(src), 2, 2, 6, "rgb8", 0, 1, 1);
    assert(ds && ds->width == 1 && ds->height == 1 && ds->data.size() == 3);
    assert(ds->data[0] == 1 && ds->data[1] == 2 && ds->data[2] == 3);
    // Truncated buffer: step ok but nbytes < h*step → reject (no OOB)
    const auto truncated = easy_debug_bridge::downsample_image_nn(
        src, 6, 2, 2, 6, "rgb8", 0, 1, 1);
    assert(!truncated);
    easy_debug_bridge::LatestFrameGroupQueue<int> queue;
    queue.push(1);
    queue.push(2);
    assert(queue.dropped_count() == 1);
    const auto taken = queue.take();
    assert(taken && *taken == 2);
  }

  return 0;
}

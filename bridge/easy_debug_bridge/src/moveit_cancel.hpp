#pragma once

#include <action_msgs/msg/goal_status_array.hpp>
#include <control_msgs/msg/joint_trajectory_controller_state.hpp>
#include <rclcpp/rclcpp.hpp>
#include <std_msgs/msg/string.hpp>
#include <array>
#include <cmath>
#include <optional>

namespace easy_debug_bridge {

// All callbacks run in PositionMotion's mutually exclusive callback group.
// Humble ExecuteTrajectory accepts cancellation without necessarily stopping
// the controller handles. Its execution manager also listens for "stop".
// This event is NOT goal-scoped: never publish it for an ambiguous owner.
class MoveItCancel {
  using Status = action_msgs::msg::GoalStatus;
  using List = action_msgs::msg::GoalStatusArray;
  using Id = std::array<uint8_t, 16>;
  using Event = std_msgs::msg::String;
  using State = control_msgs::msg::JointTrajectoryControllerState;
  struct Watch {
    rclcpp::Subscription<List>::SharedPtr sub;
    List::ConstSharedPtr last;
    bool busy_except(const Id *own = nullptr) const {
      if (last) for (const auto &s : last->status_list)
        if (s.status <= Status::STATUS_CANCELING && (!own || s.goal_info.goal_id.uuid != *own)) return true;
      return false;
    }
    const Status *find(const Id &id) const {
      if (last) for (const auto &s : last->status_list)
        if (s.goal_info.goal_id.uuid == id) return &s;
      return nullptr;
    }
  };
  rclcpp::Node &node_;
  rclcpp::Publisher<Event>::SharedPtr stop_;
  Watch plans_, executions_;
  std::array<Watch, 2> joints_;
  static constexpr const char *topic = "/trajectory_execution_event";
 public:
  struct Proof {
    struct Target {
      Id id;
      bool completed;
      std::vector<double> reference;
    };
    std::array<std::optional<Target>, 2> targets;
    Id execution;
    int64_t stamp;
  };

  MoveItCancel(rclcpp::Node &node, rclcpp::CallbackGroup::SharedPtr group,
               const std::string &arm, const std::string &gripper) : node_(node) {
    rclcpp::SubscriptionOptions options;
    options.callback_group = group;
    const auto watch = [&](Watch &w, const std::string &name) {
      w.sub = node.create_subscription<List>(name + "/_action/status",
          rclcpp::QoS(1).reliable().transient_local(),
          [&w](List::ConstSharedPtr states) { w.last = std::move(states); }, options);
    };
    watch(plans_, "/move_action");
    watch(executions_, "/execute_trajectory");
    watch(joints_[0], "/" + arm + "/follow_joint_trajectory");
    watch(joints_[1], "/" + gripper + "/follow_joint_trajectory");
    stop_ = node.create_publisher<Event>(topic, rclcpp::QoS(1).reliable().durability_volatile()
        .lifespan(std::chrono::milliseconds(150)));
  }

  // Completed segments (including group dwell) already have a verified
  // Action result. Never send a stop event for a goal which has finished.
  std::optional<Proof> begin(const Id &id, bool arm, bool gripper, bool completed) {
    const auto *own = executions_.find(id);
    if (!own || executions_.sub->get_publisher_count() != 1 || plans_.busy_except() ||
        executions_.busy_except(&id) ||
        own->status != (completed ? Status::STATUS_SUCCEEDED : Status::STATUS_EXECUTING)) return {};
    Proof proof{{}, id, node_.now().nanoseconds()};
    const auto start = rclcpp::Time(own->goal_info.stamp).nanoseconds();
    if (start <= 0 || start > proof.stamp) return {};
    bool running = false;
    for (size_t i = 0; i < joints_.size(); ++i) {
      const auto &watch = joints_[i];
      if (!(i == 0 ? arm : gripper)) {
        if (watch.busy_except()) return {};
        continue;
      }
      if (!watch.last || watch.sub->get_publisher_count() != 1) return {};
      // MoveIt allocates independent controller UUIDs. Bind only the sole
      // goal accepted on each participating JTC during this execution.
      for (const auto &s : watch.last->status_list) {
        const auto stamp = rclcpp::Time(s.goal_info.stamp).nanoseconds();
        if (stamp < start) continue;
        if (stamp > proof.stamp || proof.targets[i] ||
            (s.status != Status::STATUS_SUCCEEDED && (completed || s.status != Status::STATUS_EXECUTING)))
          return {};
        proof.targets[i] = Proof::Target{s.goal_info.goal_id.uuid, s.status == Status::STATUS_SUCCEEDED, {}};
        running |= s.status == Status::STATUS_EXECUTING;
      }
      if (!proof.targets[i] || watch.busy_except(&proof.targets[i]->id)) return {};
    }
    if (!completed) {
      const auto peers = node_.get_subscriptions_info_by_topic(topic);
      if (!running || peers.size() != 1 || stop_->get_subscription_count() != 1 ||
          peers.front().node_name() != "move_group" || peers.front().node_namespace() != "/") return {};
      Event event;
      event.data = "stop";
      stop_->publish(event);
    }
    return proof;
  }

  bool controllers_stopped(const Proof &proof) const {
    if (plans_.busy_except() || executions_.busy_except(&proof.execution)) return false;
    for (size_t i = 0; i < joints_.size(); ++i) {
      const auto &watch = joints_[i];
      if (watch.busy_except()) return false;
      if (const auto &target = proof.targets[i]) {
        const auto *s = watch.find(target->id);
        if (!s || watch.sub->get_publisher_count() != 1 ||
            s->status != (target->completed ? Status::STATUS_SUCCEEDED : Status::STATUS_CANCELED))
          return false;
      }
    }
    return true;
  }

  // Require new controller samples at a fixed position with zero commanded
  // velocity. Measured joint velocity is independently checked by the caller.
  static bool holding(Proof &proof, const State &arm, const State &gripper, int64_t now) {
    for (size_t i = 0; i < proof.targets.size(); ++i) {
      auto &target = proof.targets[i];
      if (!target) continue;
      const auto &state = i == 0 ? arm : gripper;
      if (state.header.stamp.sec < 0 || state.header.stamp.nanosec >= 1000000000u) return false;
      const auto stamp = rclcpp::Time(state.header.stamp).nanoseconds();
      const auto &q = state.desired.positions;
      const auto &v = state.desired.velocities;
      if (stamp <= proof.stamp || stamp > now || now - stamp > 200000000 ||
          q.size() != (i == 0 ? 6u : 1u) || v.size() != q.size()) return false;
      for (size_t j = 0; j < q.size(); ++j)
        if (!std::isfinite(q[j]) || !std::isfinite(v[j]) || std::abs(v[j]) > 1e-6 ||
            (!target->reference.empty() && std::abs(q[j] - target->reference[j]) > 1e-6)) return false;
      target->reference = q;
    }
    return true;
  }
};
}

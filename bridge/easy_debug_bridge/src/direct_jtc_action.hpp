#pragma once
#include "easy_debug_bridge/trajectory_task_core.hpp"
#include <control_msgs/action/follow_joint_trajectory.hpp>
#include <rclcpp/rclcpp.hpp>
#include <rclcpp_action/rclcpp_action.hpp>

namespace easy_debug_bridge {
// One binding per submission, including when a textual command ID is reused
// after history eviction. All callbacks run on the motion callback group.
class DirectJtcAction {
 public:
  using Follow = control_msgs::action::FollowJointTrajectory;
  using Client = rclcpp_action::Client<Follow>;
  using Handle = rclcpp_action::ClientGoalHandle<Follow>;
  using Goal = TrajectoryTaskCore::Goal;
  using Clock = TrajectoryTaskCore::Clock;

  static Client::SharedPtr client(rclcpp::Node &node, const rclcpp::CallbackGroup::SharedPtr &group,
                                  const std::string &controller) {
    return rclcpp_action::create_client<Follow>(node.get_node_base_interface(),node.get_node_graph_interface(),
      node.get_node_logging_interface(),node.get_node_waitables_interface(),
      "/"+controller+"/follow_joint_trajectory",group);
  }
  void submit(const Client::SharedPtr &client, const Follow::Goal &goal) {
    current_=std::make_shared<Binding>();
    current_->client=client;
    const std::weak_ptr<Binding> binding=current_;
    const std::weak_ptr<Client> endpoint=client;
    Client::SendGoalOptions options;
    options.goal_response_callback=[binding,endpoint](Handle::SharedPtr handle) {
      if (auto live=binding.lock()) {
        live->response_at=Clock::now();
        live->handle=handle;
        if (handle && live->cancel_requested) live->cancel();
      } else if (handle) {
        // A protective latch might already have closed the old task.
        // Never cancel all goals on this controller.
        if (auto old=endpoint.lock()) {
          try { old->async_cancel_goal(handle); } catch (const std::exception &) {}
        }
      }
    };
    options.result_callback=[binding](const Handle::WrappedResult &result) {
      auto live=binding.lock();
      if (!live || !live->handle || live->handle->get_goal_id()!=result.goal_id || live->result) return;
      live->result=result;
      live->received=Clock::now();
    };
    client->async_send_goal(goal,options);
  }
  void reset() { current_.reset(); }
  void poll(TrajectoryTaskCore &core) {
    const auto &task=*core.active();
    if (!current_) return;
    auto &live=*current_;
    if (live.response_at) core.response(task.id,static_cast<bool>(live.handle),*live.response_at);
    if (live.result && task.goal==Goal::Executing) {
      const auto &response=*live.result;
      if (!response.result) {
        core.protect("JTC 结果为空");
      } else {
        const auto &payload=*response.result;
        const auto detail="error_code="+std::to_string(payload.error_code)+
          (payload.error_string.empty() ? "" : " "+payload.error_string);
        switch (response.code) {
          case rclcpp_action::ResultCode::SUCCEEDED:
            if (payload.error_code==Follow::Result::SUCCESSFUL)
              core.completed(task.id,Goal::Succeeded,live.received,"");
            else core.completed(task.id,Goal::Aborted,live.received,detail);
            break;
          case rclcpp_action::ResultCode::ABORTED:
            core.completed(task.id,Goal::Aborted,live.received,detail);
            break;
          case rclcpp_action::ResultCode::CANCELED:
            core.completed(task.id,Goal::Canceled,live.received,payload.error_string);
            break;
          default: core.protect("JTC 未返回可核实的终态");
        }
      }
    }
    if (task.stopping && task.awaiting_result() && !live.result) live.cancel();
  }
 private:
  struct Binding {
    Client::SharedPtr client;
    Handle::SharedPtr handle;
    std::optional<Handle::WrappedResult> result;
    Clock::time_point received{};
    std::optional<Clock::time_point> response_at;
    bool cancel_requested{},cancel_sent{};
    void cancel() {
      cancel_requested=true;
      if (!handle || cancel_sent || result) return;
      try {
        // The cancel RPC response is not proof of termination. Wait for the
        // matching Action result; the core escalates if it does not arrive.
        client->async_cancel_goal(handle);
        cancel_sent=true;
      } catch (const std::exception &) {
        // A terminal result can race cancellation. Retry only this handle.
      }
    }
  };
  std::shared_ptr<Binding> current_;
};
}

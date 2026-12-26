#pragma once
#include "easy_debug_bridge/bridge_core.hpp"
#include "easy_debug_bridge/clock_sync_core.hpp"
#include "easy_debug_bridge/task_observation_core.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <deque>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace easy_debug_bridge {
inline int64_t direct_trajectory_time_ns(double seconds) {
  return std::llround(seconds * 1e9);
}

// Only the JTC Action result decides trajectory execution. Independent measured
// velocities are used to prove a stop, never to regrade the controller's goal.
class TrajectoryTaskCore {
 public:
  using Clock = std::chrono::steady_clock;
  using Time = Clock::time_point;
  enum class Goal { Pending, Executing, Rejected, Succeeded, Canceled, Aborted };
  struct Sample {
    int64_t stamp{};
    Time received{};
    std::vector<std::string> names;
    std::vector<double> positions, velocities;
  };
  struct Feedback {
    int64_t ros_now{};
    uint64_t clock_epoch{};
    bool clock_valid{};
    Sample reference, actual, joint;
    int64_t status_stamp{};
    Time status_received{};
    uint8_t mode{};
    uint32_t sequence{};
    bool hold_confirmed{};
    bool other_axes_stopped{true};
  };
  struct Result {
    std::string id, phase, evidence, message;
  };
  struct Task {
    uint64_t owner{}, epoch{};
    std::string id, phase{"queued"}, message;
    std::vector<std::string> names;
    std::vector<double> stop_velocity;
    Time lease{}, sent_at{}, disable_at{}, cancel_at{}, result_at{};
    std::optional<Time> settled_at;
    std::optional<uint32_t> disable_sequence;
    int64_t duration_ns{}, status_baseline{}, joint_baseline{}, controller_baseline{};
    Goal goal{Goal::Pending};
    bool sent{}, stopping{}, protective{}, clock_changed{}, hold_on_stop{};
    bool awaiting_result() const { return goal==Goal::Pending || goal==Goal::Executing; }
  };
  const std::optional<Task> &active() const { return active_; }
  bool busy() const { return active_.has_value(); }
  bool matches(const std::string &id) const { return active_ && active_->id==id; }

  // Firmware stamps use exactly the skew budget of the synchronized STM32
  // clock. Controller stamps are local. Never adjust or re-stamp a sample.
  static bool valid_source(int64_t stamp, int64_t now, bool firmware) {
    const auto lead = firmware ? static_cast<int64_t>(ClockSyncMonitor::future_limit_ms * 1000000.) : 0;
    return stamp>0 && now>=0 && stamp-now<=lead && now-stamp<1000000000LL;
  }
  void reserve(uint64_t owner, const std::string &id, const TrajectoryCommand &command,
               const std::vector<double> &stop_velocity, uint64_t epoch, Time now, bool hold_on_stop = false) {
    if (!owner || !valid_motion_command_id(id)) throw std::runtime_error("轨迹任务身份无效");
    if (busy()) throw std::runtime_error("已有直接轨迹任务，等待终态确认");
    if (result(id)) throw std::runtime_error("轨迹任务编号已使用");
    if (validate_trajectory_command(command)!=TrajectoryValidation::Ok)
      throw std::runtime_error("轨迹任务输入无效");
    for (double velocity: command.points.back().velocities)
      if (velocity!=0.) throw std::runtime_error("有限轨迹末点速度必须为零");
    if (stop_velocity.size()!=command.joint_names.size()) throw std::runtime_error("缺少关节停稳阈值");
    for (double limit: stop_velocity)
      if (!std::isfinite(limit) || limit<=0) throw std::runtime_error("停稳阈值必须为正有限值");
    if (command.points.back().time_from_start>=static_cast<double>(std::numeric_limits<int32_t>::max()))
      throw std::runtime_error("轨迹时长无法表示为 ROS Duration");
    Task task;
    task.owner=owner; task.id=id; task.names=command.joint_names; task.stop_velocity=stop_velocity;
    task.epoch=epoch; task.lease=now; task.hold_on_stop=hold_on_stop;
    task.duration_ns=direct_trajectory_time_ns(command.points.back().time_from_start);
    active_=std::move(task);
  }
  void sending(const std::string &id, int64_t stamp, Time now) {
    if (!matches(id) || active_->sent || active_->stopping) throw std::runtime_error("轨迹已发送或撤销");
    if (stamp<=0 || stamp>std::numeric_limits<int64_t>::max()-active_->duration_ns)
      throw std::runtime_error("轨迹源时间无效");
    active_->sent=true; active_->sent_at=now; active_->phase="running";
    active_->status_baseline=active_->joint_baseline=active_->controller_baseline=stamp;
  }
  bool renew(uint64_t owner, const std::string &id, Time now) {
    if (!matches(id) || owner!=active_->owner || active_->stopping) return false;
    if (now-active_->lease>=std::chrono::seconds(5)) {
      protect("轨迹所属窗口续租超时"); return false;
    }
    active_->lease=now;return true;
  }
  bool cancel(const std::string &id, Time now) {
    if (!matches(id)) return false;
    if (!active_->stopping) {
      active_->cancel_at=now; active_->stopping=true; active_->phase="stopping";
      active_->message="等待 JTC 确认取消当前目标";
    }
    return true;
  }
  void protect(const std::string &reason) {
    if (!active_ || active_->protective) return;
    active_->stopping=active_->protective=true;
    active_->phase="stopping";active_->message=reason;active_->settled_at.reset();
  }
  void lost(uint64_t owner) {
    if (active_ && (owner==0 || owner==active_->owner)) protect("轨迹所属连接已断开");
  }
  void explicit_disable() {
    if (!active_) return;
    active_->hold_on_stop=false;
    protect("收到 DISABLE，等待输出关闭确认");
  }
  bool reject(const std::string &id) {
    if (!matches(id) || active_->sent) return false;
    finish("failed","not_published"); return true;
  }
  bool reject_unpublished(const std::string &id) {
    if (!valid_motion_command_id(id) || result(id)) return false;
    if (matches(id)) return reject(id);
    remember({id,"failed","not_published",{}});
    return true;
  }
  void response(const std::string &id, bool accepted, Time received) {
    if (!matches(id) || !active_->sent || active_->goal!=Goal::Pending) return;
    tick(received);
    active_->goal=accepted ? Goal::Executing : Goal::Rejected;
    if (!accepted && !active_->protective) active_->message="JTC 拒绝目标";
  }
  void completed(const std::string &id, Goal outcome, Time now, const std::string &detail) {
    if (!matches(id) || active_->goal!=Goal::Executing) return;
    tick(now);
    if (outcome!=Goal::Succeeded && outcome!=Goal::Canceled && outcome!=Goal::Aborted) {
      protect("JTC 返回未知目标状态"); return;
    }
    active_->goal=outcome; active_->result_at=now; active_->settled_at.reset();
    if (active_->protective) return;
    active_->message=detail;
    if (outcome!=Goal::Succeeded) {active_->stopping=true;active_->phase="stopping";}
  }
  void tick(Time now) {
    if (!active_ || active_->protective || active_->goal==Goal::Rejected) return;
    const auto &task=*active_;
    if (!task.stopping && now-task.lease>=std::chrono::seconds(5)) protect("轨迹所属窗口续租超时");
    else if (!task.sent) return;
    else if (task.stopping && task.awaiting_result() && now-task.cancel_at>=std::chrono::seconds(1))
      protect("JTC 取消未在 1 秒内确认");
    else if (task.goal==Goal::Pending && now-task.sent_at>=std::chrono::seconds(3))
      protect("JTC 目标受理超时");
    else if (task.awaiting_result() && now-task.sent_at>std::chrono::nanoseconds(task.duration_ns)+std::chrono::seconds(5))
      protect("未收到对应的 JTC 执行结果");
    else if (!task.awaiting_result() && now-task.result_at>=std::chrono::seconds(2))
      protect("JTC 结束后未能确认停稳");
  }
  bool disable_due(Time now) const {
    return active_ && !active_->hold_on_stop && active_->sent && active_->protective &&
      (!active_->disable_sequence || now-active_->disable_at>=std::chrono::seconds(1));
  }
  void disabled_sent(const std::string &id, uint32_t sequence, Time now,
                     int64_t status_baseline, int64_t joint_baseline, int64_t controller_baseline) {
    if (!matches(id) || !active_->sent || !active_->protective) return;
    active_->disable_sequence=sequence;active_->disable_at=now;active_->settled_at.reset();
    active_->status_baseline=std::max(active_->status_baseline,status_baseline);
    active_->joint_baseline=std::max(active_->joint_baseline,joint_baseline);
    active_->controller_baseline=std::max(active_->controller_baseline,controller_baseline);
  }
  std::optional<Result> observe(const Feedback &f, Time now) {
    if (!active_ || !active_->sent) return std::nullopt;
    auto &task=*active_;
    tick(now);
    if (task.goal==Goal::Rejected && !task.protective) return finish("failed","not_published");
    if (!f.clock_valid || f.clock_epoch!=task.epoch) {
      protect("轨迹执行期间时钟基准改变");task.clock_changed=true;task.phase="uncertain";
    }
    if (task.clock_changed) return std::nullopt;
    if (!task.protective) {
      if (task.goal==Goal::Succeeded) {
        if (!f.other_axes_stopped) return std::nullopt;
        return finish("succeeded","jtc_succeeded");
      }
      if (task.awaiting_result()) return std::nullopt;
    }
    // Stop evidence cannot be accumulated from a replay or pre-result frame.
    const auto after=task.protective ? task.sent_at : task.result_at;
    const bool frames=fresh(f.reference.stamp,f.reference.received,f.ros_now,now,false) &&
      fresh(f.joint.stamp,f.joint.received,f.ros_now,now,true) &&
      fresh(f.status_stamp,f.status_received,f.ros_now,now,true) &&
      f.reference.stamp==f.actual.stamp && f.reference.received==f.actual.received &&
      f.status_received>=after && f.joint.received>=after && f.actual.received>=after;
    if (!frames) {task.settled_at.reset();return std::nullopt;}
    if (f.reference.stamp<=task.controller_baseline || f.joint.stamp<=task.joint_baseline ||
        f.status_stamp<=task.status_baseline) return std::nullopt;
    task.controller_baseline=f.reference.stamp;task.joint_baseline=f.joint.stamp;task.status_baseline=f.status_stamp;
    bool settled=f.other_axes_stopped && stationary(f.actual,task,true) && stationary(f.joint,task,false);
    if (task.protective && task.hold_on_stop) {
      settled=settled && f.hold_confirmed && (f.mode==0 || f.mode==1);
    } else if (task.protective) {
      // A late goal must not resume after re-enable. An output-off ACK alone
      // is insufficient while the original Action might still be executing.
      settled=settled && !task.awaiting_result() && stationary(f.reference,task,true,true) &&
        task.disable_sequence && f.mode==3 && f.sequence>=*task.disable_sequence &&
        f.status_received>=task.disable_at && f.joint.received>=task.disable_at && f.reference.received>=task.disable_at;
    } else {
      settled=settled && (f.mode==0 || f.mode==1) && stationary(f.reference,task,true,true);
    }
    if (!settled) {task.settled_at.reset();return std::nullopt;}
    if (!task.settled_at) task.settled_at=now;
    if (now-*task.settled_at<std::chrono::milliseconds(200)) return std::nullopt;
    if (task.protective) return finish("canceled",task.hold_on_stop?"hold_observed":"output_disabled");
    if (task.goal==Goal::Aborted) return finish("failed","jtc_aborted");
    return finish("canceled","jtc_canceled");
  }
  std::optional<Result> result(const std::string &id) const {
    for (const auto &entry: history_) if (entry.id==id) return entry;
    return std::nullopt;
  }
 private:
  std::optional<Task> active_;
  std::deque<Result> history_;
  void remember(const Result &value) {
    history_.push_back(value);
    if (history_.size()>256) history_.pop_front();
  }
  Result finish(const std::string &phase,const std::string &evidence) {
    Result value{active_->id,phase,evidence,active_->message};remember(value);
    active_.reset();return value;
  }
  static bool fresh(int64_t stamp,Time received,int64_t ros_now,Time now,bool firmware) {
    return valid_source(stamp,ros_now,firmware) && now>=received && now-received<std::chrono::milliseconds(500);
  }
  static bool stationary(const Sample &sample,const Task &task,bool exact_names,bool reference=false) {
    const auto count=sample.names.size();
    if (count>32 || (exact_names && count!=task.names.size()) || sample.positions.size()!=count || sample.velocities.size()!=count) return false;
    for (size_t i=0;i<task.names.size();++i) {
      const auto &name=task.names[i];
      if (std::count(sample.names.begin(),sample.names.end(),name)!=1) return false;
      const size_t j=std::distance(sample.names.begin(),std::find(sample.names.begin(),sample.names.end(),name));
      if (!std::isfinite(sample.positions[j]) || !std::isfinite(sample.velocities[j]) ||
          std::abs(sample.velocities[j])>(reference ? 1e-9 : task.stop_velocity[i])) return false;
    }
    return true;
  }
};
}

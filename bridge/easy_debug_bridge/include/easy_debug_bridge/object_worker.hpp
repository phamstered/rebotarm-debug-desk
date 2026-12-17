#pragma once

#include "easy_debug_bridge/object_detection.hpp"

#include <condition_variable>
#include <functional>
#include <future>
#include <mutex>
#include <thread>

namespace easy_debug_bridge {
// One detector per compatibility subscription. Only the submitting preview
// owns the future. A late result cannot attach to the next camera pair or
// mutate the tracker, even when the subscription or clock changes.
class ObjectWorker {
 public:
  using Job = std::function<ObjectResult()>;
  ObjectWorker() : thread_([this] { run(); }) {}
  ~ObjectWorker() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stop_ = true;
    }
    ready_.notify_one();
    thread_.join();
  }

  std::future<ObjectResult> submit(Job job) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (busy_) return {};
    promise_ = std::promise<ObjectResult>();
    auto result = promise_.get_future();
    job_ = std::move(job);
    busy_ = true;
    ready_.notify_one();
    return result;
  }

 private:
  void run() {
    std::unique_lock<std::mutex> lock(mutex_);
    while (true) {
      ready_.wait(lock, [this] { return stop_ || job_; });
      if (stop_) return;
      Job task = std::move(job_);
      job_ = {};
      auto reply = std::move(promise_);
      lock.unlock();
      ObjectResult result;
      std::exception_ptr error;
      try {
        result = task();
      } catch (...) {
        error = std::current_exception();
      }
      lock.lock();
      // Publish completion only after releasing the slot. Otherwise a woken
      // preview thread can find the detector busy even after a successful get.
      busy_ = false;
      if (error) reply.set_exception(error);
      else reply.set_value(std::move(result));
    }
  }

  Job job_;
  std::promise<ObjectResult> promise_;
  bool busy_ = false, stop_ = false;
  std::mutex mutex_;
  std::condition_variable ready_;
  std::thread thread_;
};

inline ObjectResult frame_objects(std::future<ObjectResult> &result,
                                  std::chrono::steady_clock::time_point deadline) {
  if (!result.valid() || result.wait_until(deadline) != std::future_status::ready ||
      std::chrono::steady_clock::now() > deadline)
    return {"error", "本帧物体检测未及时完成", {}};
  return result.get();
}
}  // namespace easy_debug_bridge

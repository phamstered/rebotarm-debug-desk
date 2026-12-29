#include "easy_debug_bridge/friction_identification.hpp"
#include "easy_debug_bridge/session_outbox.hpp"
#include "easy_debug_bridge/preview_writer.hpp"
#include "easy_debug_bridge/quic_preview.hpp"
#include "easy_debug_bridge/lan_preview.hpp"
#include <ament_index_cpp/get_package_share_directory.hpp>
#include <boost/asio.hpp>
#include "easy_debug_bridge/controller_registry.hpp"
#include "easy_debug_bridge/trajectory_drive_registry.hpp"
#ifdef REBOTARM_RUNTIME
#include <rebotarm_gateway/client.hpp>
#include <rebotarm_interfaces/authority.hpp>
#include "easy_debug_bridge/runtime_objects.hpp"
#endif
#include "easy_debug_bridge/motor_control.hpp"
#include "easy_debug_bridge/motor_control_core.hpp"
#include <boost/beast/core.hpp>
#include <boost/beast/http.hpp>
#include <boost/uuid/random_generator.hpp>
#include <boost/uuid/uuid_io.hpp>
#include <sys/ioctl.h>
#include <boost/beast/websocket.hpp>
#include <boost/property_tree/json_parser.hpp>
#include <boost/property_tree/ptree.hpp>
#include <microros_stm32h723_bridge/msg/hardware_status.hpp>
#include <microros_stm32h723_bridge/msg/joint_command.hpp>
#if __has_include(<microros_stm32h723_bridge/msg/joint_command_masked.hpp>)
#define EASY_DEBUG_HAS_MASKED_MIT 1
#include <microros_stm32h723_bridge/msg/joint_command_masked.hpp>
#endif
#if __has_include(<microros_stm32h723_bridge/action/gravity_identification.hpp>)
#define EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID 1
#include <action_msgs/msg/goal_info.hpp>
#include <rclcpp_action/rclcpp_action.hpp>
#include <microros_stm32h723_bridge/action/gravity_identification.hpp>
#endif
#include <rclcpp/rclcpp.hpp>
#include <rclcpp/serialization.hpp>
#include <rclcpp/typesupport_helpers.hpp>
#include <rmw/types.h>
#include <rmw/time.h>
#include <sensor_msgs/msg/image.hpp>
#include <sensor_msgs/msg/camera_info.hpp>
#include <sensor_msgs/msg/joint_state.hpp>
#include <tf2_ros/buffer.h>
#include <tf2_ros/transform_listener.h>
#include <tf2/exceptions.h>
#include "easy_debug_bridge/rgbd_core.hpp"
#include "easy_debug_bridge/object_detection.hpp"
#include "easy_debug_bridge/object_worker.hpp"
#include "easy_debug_bridge/visual_pick.hpp"
#include "easy_debug_bridge/rgb_target.hpp"
#include "easy_debug_bridge/rgbd_qos.hpp"
#include <std_msgs/msg/bool.hpp>
#include <std_msgs/msg/float32.hpp>
#include <std_msgs/msg/float32_multi_array.hpp>
#include <std_msgs/msg/float64.hpp>
#include <std_msgs/msg/float64_multi_array.hpp>
#include <std_msgs/msg/int32.hpp>
#include <std_msgs/msg/string.hpp>
#include <std_msgs/msg/u_int32.hpp>
#include <std_msgs/msg/u_int32_multi_array.hpp>
#include <trajectory_msgs/msg/joint_trajectory.hpp>
#include <trajectory_msgs/msg/joint_trajectory_point.hpp>
#include "easy_debug_bridge/bridge_build_id.hpp"
#include "easy_debug_bridge/bridge_core.hpp"
#include "easy_debug_bridge/position_motion.hpp"
#include "easy_debug_bridge/gravity_task_core.hpp"
#include "easy_debug_bridge/joint4_calibration.hpp"
#include "easy_debug_bridge/clock_sync_core.hpp"
#include "easy_debug_bridge/topic_json.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cctype>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <tuple>
#include <unordered_map>
#include <vector>
#include <deque>
#include <condition_variable>
#include <future>
#include <sys/socket.h>

namespace asio = boost::asio;
namespace beast = boost::beast;
namespace websocket = beast::websocket;
using tcp = asio::ip::tcp;

static std::string json_quote(const std::string &value) {
  std::ostringstream out;
  out << '"';
  for (unsigned char c : value) {
    switch (c) {
      case '"': out << "\\\""; break;
      case '\\': out << "\\\\"; break;
      case '\b': out << "\\b"; break;
      case '\f': out << "\\f"; break;
      case '\n': out << "\\n"; break;
      case '\r': out << "\\r"; break;
      case '\t': out << "\\t"; break;
      default:
        if (c < 0x20) {
          out << "\\u" << std::hex << std::setw(4) << std::setfill('0') << static_cast<int>(c)
              << std::dec;
        } else {
          out << c;
        }
    }
  }
  out << '"';
  return out.str();
}

template <typename Container>
static std::string number_array(const Container &values) {
  std::ostringstream out;
  out << '[';
  for (size_t index = 0; index < values.size(); ++index) {
    if (index) out << ',';
    if (!std::isfinite(static_cast<long double>(values[index]))) out << "null";
    else out << std::setprecision(15) << values[index];
  }
  out << ']';
  return out.str();
}

static std::string header_json(const std_msgs::msg::Header &header) {
  return "{\"stamp\":{\"sec\":" + std::to_string(header.stamp.sec) +
         ",\"nanosec\":" + std::to_string(header.stamp.nanosec) +
         "},\"frame_id\":" + json_quote(header.frame_id) + "}";
}

static std::string mode_name(uint8_t mode) {
  switch (mode) {
    case 0: return "HOLD";
    case 1: return "TRACK";
    case 2: return "RETURN";
    case 3: return "DISABLE";
    default: return "UNKNOWN";
  }
}

static std::string active_joints_json(uint32_t mask) {
  std::ostringstream out;
  out << '[';
  bool first = true;
  for (unsigned index = 0; index < 32; ++index) {
    if ((mask & (uint32_t{1} << index)) == 0) continue;
    if (!first) out << ',';
    first = false;
    out << index;
  }
  out << ']';
  return out.str();
}

static std::string string_array(const std::vector<std::string> &values) {
  std::ostringstream out;
  out << '[';
  for (size_t index = 0; index < values.size(); ++index) {
    if (index) out << ',';
    out << json_quote(values[index]);
  }
  out << ']';
  return out.str();
}

static std::string names_and_types_json(const std::map<std::string, std::vector<std::string>> &entries) {
  std::ostringstream out;
  out << '[';
  bool first = true;
  for (const auto &[name, types] : entries) {
    if (!first) out << ',';
    first = false;
    out << "{\"name\":" << json_quote(name) << ",\"types\":" << string_array(types) << '}';
  }
  out << ']';
  return out.str();
}

static std::string reliability_name(rmw_qos_reliability_policy_t value) {
  switch (value) {
    case RMW_QOS_POLICY_RELIABILITY_RELIABLE: return "RELIABLE";
    case RMW_QOS_POLICY_RELIABILITY_BEST_EFFORT: return "BEST_EFFORT";
    case RMW_QOS_POLICY_RELIABILITY_SYSTEM_DEFAULT: return "SYSTEM_DEFAULT";
    default: return "UNKNOWN";
  }
}

static std::string history_name(rmw_qos_history_policy_t value) {
  switch (value) {
    case RMW_QOS_POLICY_HISTORY_KEEP_LAST: return "KEEP_LAST";
    case RMW_QOS_POLICY_HISTORY_KEEP_ALL: return "KEEP_ALL";
    case RMW_QOS_POLICY_HISTORY_SYSTEM_DEFAULT: return "SYSTEM_DEFAULT";
    default: return "UNKNOWN";
  }
}

static std::string durability_name(rmw_qos_durability_policy_t value) {
  switch (value) {
    case RMW_QOS_POLICY_DURABILITY_VOLATILE: return "VOLATILE";
    case RMW_QOS_POLICY_DURABILITY_TRANSIENT_LOCAL: return "TRANSIENT_LOCAL";
    case RMW_QOS_POLICY_DURABILITY_SYSTEM_DEFAULT: return "SYSTEM_DEFAULT";
    default: return "UNKNOWN";
  }
}

static std::string liveliness_name(rmw_qos_liveliness_policy_t value) {
  switch (value) {
    case RMW_QOS_POLICY_LIVELINESS_AUTOMATIC: return "AUTOMATIC";
    case RMW_QOS_POLICY_LIVELINESS_MANUAL_BY_TOPIC: return "MANUAL_BY_TOPIC";
    case RMW_QOS_POLICY_LIVELINESS_SYSTEM_DEFAULT: return "SYSTEM_DEFAULT";
    default: return "UNKNOWN";
  }
}

static std::string duration_name(const rmw_time_t &value) {
  const rmw_time_t infinite = RMW_DURATION_INFINITE;
  const rmw_time_t unspecified = RMW_DURATION_UNSPECIFIED;
  if (value.sec == infinite.sec && value.nsec == infinite.nsec) return "Infinite";
  if (value.sec == unspecified.sec && value.nsec == unspecified.nsec) return "Default";
  return std::to_string(value.sec) + "s " + std::to_string(value.nsec) + "ns";
}

static std::string gid_name(const std::array<uint8_t, RMW_GID_STORAGE_SIZE> &gid) {
  std::ostringstream out;
  for (size_t index = 0; index < gid.size(); ++index) {
    if (index) out << '.';
    out << std::hex << std::setw(2) << std::setfill('0') << static_cast<unsigned>(gid[index]);
  }
  return out.str();
}

static std::string endpoint_json(const rclcpp::TopicEndpointInfo &endpoint) {
  const auto &qos = endpoint.qos_profile().get_rmw_qos_profile();
  std::ostringstream out;
  out << "{\"node_name\":" << json_quote(endpoint.node_name())
      << ",\"node_namespace\":" << json_quote(endpoint.node_namespace())
      << ",\"topic_type\":" << json_quote(endpoint.topic_type())
      << ",\"endpoint_type\":" << json_quote(endpoint.endpoint_type() == rclcpp::EndpointType::Publisher ? "PUBLISHER" : "SUBSCRIPTION")
      << ",\"gid\":" << json_quote(gid_name(endpoint.endpoint_gid()))
      << ",\"qos\":{\"reliability\":" << json_quote(reliability_name(qos.reliability))
      << ",\"history\":" << json_quote(history_name(qos.history))
      << ",\"depth\":" << qos.depth
      << ",\"durability\":" << json_quote(durability_name(qos.durability))
      << ",\"lifespan\":" << json_quote(duration_name(qos.lifespan))
      << ",\"deadline\":" << json_quote(duration_name(qos.deadline))
      << ",\"liveliness\":" << json_quote(liveliness_name(qos.liveliness))
      << ",\"liveliness_lease_duration\":" << json_quote(duration_name(qos.liveliness_lease_duration))
      << "}}";
  return out.str();
}

static std::string endpoints_json(const std::vector<rclcpp::TopicEndpointInfo> &endpoints) {
  std::ostringstream out;
  out << '[';
  for (size_t index = 0; index < endpoints.size(); ++index) {
    if (index) out << ',';
    out << endpoint_json(endpoints[index]);
  }
  out << ']';
  return out.str();
}

static std::string image_metadata_json(const sensor_msgs::msg::Image &image) {
  return "{\"header\":" + header_json(image.header) +
         ",\"height\":" + std::to_string(image.height) +
         ",\"width\":" + std::to_string(image.width) +
         ",\"encoding\":" + json_quote(image.encoding) +
         ",\"is_bigendian\":" + std::to_string(image.is_bigendian) +
         ",\"step\":" + std::to_string(image.step) +
         ",\"data_length\":" + std::to_string(image.data.size()) + "}";
}

static std::string mime_for(const std::filesystem::path &path) {
  std::string extension = path.extension().string();
  std::transform(extension.begin(), extension.end(), extension.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  if (extension == ".stl") return "model/stl";
  if (extension == ".dae") return "model/vnd.collada+xml";
  if (extension == ".obj") return "model/obj";
  if (extension == ".png") return "image/png";
  if (extension == ".jpg" || extension == ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

class BridgeNode;

class WebSocketSession : public std::enable_shared_from_this<WebSocketSession> {
 public:
  WebSocketSession(tcp::socket socket, std::shared_ptr<BridgeNode> bridge)
      : socket_(std::move(socket)), bridge_(std::move(bridge)) {}
  ~WebSocketSession() {
    { std::lock_guard<std::mutex> lock(deadline_mutex_); watchdog_stop_ = true; }
    deadline_cv_.notify_all();
    if (watchdog_.joinable()) watchdog_.join();
  }

  void run();
  uint64_t id() const { return id_; }
  bool topic_unsubscribe_enabled{false};  // owned by the serial request reader

  std::string enable_resource_channel() {
    std::lock_guard<std::mutex> lock(resource_mutex_);
    if (resource_key_.empty())
      resource_key_ = boost::uuids::to_string(boost::uuids::random_generator()());
    return resource_key_;
  }

  bool bind_resource(const std::string &key, const std::shared_ptr<WebSocketSession> &channel) {
    std::lock_guard<std::mutex> lock(resource_mutex_);
    if (!open_ || key.empty() || key != resource_key_) return false;
    if (auto previous = resource_.lock(); previous && previous->open_) return false;
    resource_ = channel;
    return true;
  }

  bool resource_only() const { return resource_only_; }
  // Only read on this session's serial request thread.
  bool resources_detached() const { return !resource_key_.empty(); }

  std::string enable_preview_channel() {
    std::lock_guard<std::mutex> lock(preview_mutex_);
    if (preview_key_.empty())
      preview_key_ = boost::uuids::to_string(boost::uuids::random_generator()());
    return preview_key_;
  }

  bool bind_preview(const std::string &key, const std::shared_ptr<WebSocketSession> &channel) {
    std::lock_guard<std::mutex> lock(preview_mutex_);
    if (!open_ || key.empty() || key != preview_key_) return false;
    if (auto previous = preview_.lock(); previous && previous->open_) return false;
    preview_ = channel;
    return true;
  }

  std::shared_ptr<WebSocketSession> preview_channel() {
    std::lock_guard<std::mutex> lock(preview_mutex_);
    // Once negotiated, never let an absent preview reader block the command stream.
    if (preview_key_.empty()) return shared_from_this();
    auto channel = preview_.lock();
    return channel && channel->preview_attached_.load() ? channel : nullptr;
  }

  using Outbox = easy_debug_bridge::delivery::Outbox;
  using Clock = easy_debug_bridge::delivery::Clock;
  using Pixels = easy_debug_bridge::delivery::Pixels;

  bool send(const std::string &payload) {
    if (preview_only_ || resource_only_) return send_direct(payload);
    return enqueue({Clock::now(), payload, {}, {}, {}});
  }

  bool send_direct(const std::string &payload) {
    return write_text(payload, Clock::now() + std::chrono::seconds(5), {});
  }

  bool send_motor(const std::string &payload, easy_debug_bridge::motor_delivery::Time generated) {
    return enqueue({generated, payload, {}, {}, generated});
  }

  void send_topic(const std::string &topic, const std::string &payload) {
    enqueue({Clock::now(), payload, topic, {}, {}});
  }

  void discard_topic(const std::string &topic) {
    std::lock_guard<std::mutex> lock(outbox_mutex_);
    outbox_.discard(topic);
  }

  std::string delivery_stats(const std::string &request_id) {
    auto preview = preview_channel();
    const uint64_t skipped = preview ? preview->preview_dropped_.load() : 0;
    std::lock_guard<std::mutex> lock(outbox_mutex_);
    const auto &stats = outbox_.stats;
    std::ostringstream out;
    out << "{\"op\":\"delivery_stats\",\"request_id\":" << json_quote(request_id)
        << ",\"queue_messages\":" << outbox_.count() << ",\"queue_bytes\":" << outbox_.bytes()
        << ",\"peak_messages\":" << stats.peak_messages << ",\"peak_bytes\":" << stats.peak_bytes
        << ",\"sent\":" << stats.sent << ",\"coalesced\":" << stats.coalesced
        << ",\"dropped\":" << stats.dropped << ",\"max_queue_us\":" << stats.max_queue_us
        << ",\"max_write_us\":" << stats.max_write_us << ",\"preview_dropped\":" << skipped << "}";
    return out.str();
  }

  // RCR1 is still one message. Read only one chunk ahead of the socket, so
  // neither a slow client nor a large mesh requires a second file-sized buffer.
  void stream_resource(std::ifstream &file, const std::string &metadata, size_t remaining) {
    const auto header = easy_debug_bridge::binary_resource_frame(metadata, {});
    std::array<char, 16384> buffer;
    std::lock_guard<std::mutex> lock(write_mutex_);
    if (!open_) return;
    WriteDeadline lease(*this, Clock::now() + std::chrono::seconds(resource_only_ ? 25 : 5));
    beast::error_code error;
    socket_.binary(true);
    socket_.write_some(!remaining, asio::buffer(header), error);
    while (!error && remaining && open_) {
      const size_t count = std::min(remaining, buffer.size());
      if (!file.read(buffer.data(), static_cast<std::streamsize>(count))) {
        // Never follow a partial message with an error envelope.
        interrupt();
        return;
      }
      remaining -= count;
      socket_.write_some(!remaining, asio::buffer(buffer.data(), count), error);
    }
    if (error) interrupt();
  }

  uint64_t preview_sequence() {
    return quic_offered_.load() ? ++preview_sequence_ : 0;
  }

  bool handled_datagram(uint64_t sequence, const std::vector<uint8_t>& payload, Clock::time_point deadline) {
    using Outcome = easy_debug_bridge::QuicPreview::Result;
    if (!sequence) return false;
    if (!open_ || !easy_debug_bridge::preview_write_fits(Clock::now(), deadline)) {
      ++preview_dropped_;
      return true;
    }
    const auto result = quic_preview_->send(sequence, payload, deadline);
    if (result == Outcome::dropped) ++preview_dropped_;
    return result != Outcome::use_websocket;
  }

  bool send_binary(const std::vector<uint8_t> &payload,
                   std::chrono::steady_clock::time_point deadline = std::chrono::steady_clock::time_point::max()) {
    std::unique_lock<std::mutex> lock(write_mutex_, std::defer_lock);
    if (preview_only_) {
      // Drop whole frames before the first WebSocket fragment. Never truncate
      // a message in place: an in-flight timeout closes only this reader.
      const auto queued_bytes = [this] {
        int queued = 0;
        return ::ioctl(data_socket().next_layer().native_handle(), TIOCOUTQ, &queued) == 0 ? queued : 0;
      };
      if (!easy_debug_bridge::delivery::acquire_preview_writer(
              lock, deadline, queued_bytes, Clock::now, [](auto at) { std::this_thread::sleep_until(at); })) {
        ++preview_dropped_;
        return false;
      }
    } else {
      lock.lock();
    }
    if (!open_) return false;
    const auto now = Clock::now();
    const bool preview = deadline != Clock::time_point::max();
    if (preview && !easy_debug_bridge::preview_write_fits(now, deadline)) {
      ++preview_dropped_;
      return false;
    }
    deadline = std::min(deadline, now +
        std::chrono::milliseconds(preview ? 250 : 5000));
    WriteDeadline lease(*this, deadline);
    beast::error_code error;
    auto& outgoing = data_socket();
    outgoing.binary(true);
    if (lan_) {
      easy_debug_bridge::LanPreview::Prefix prefix;
      if (!lan_->sign(prefix, 2, payload.data(), payload.size())) { interrupt(); return false; }
      outgoing.write_some(false, asio::buffer(prefix), error);
      if (error) { interrupt(); return false; }
    }
    // Bound an entire frame, including a trickling peer: SO_SNDTIMEO alone
    // restarts after every partial write. Check the deadline between fragments.
    size_t offset = 0;
    while (offset < payload.size()) {
      const auto steady = std::chrono::steady_clock::now();
      if (steady >= deadline) { error = asio::error::timed_out; break; }
      const auto count = std::min<size_t>(16384, payload.size() - offset);
      const auto written = outgoing.write_some(offset + count == payload.size(),
          asio::buffer(payload.data() + offset, count), error);
      if (error) break;
      if (!written) { error = asio::error::fault; break; }
      offset += written;
    }
    if (error) interrupt();
    return !error && open_.load();
  }

  void image_interest(const std::string &topic, bool enabled) {
    std::lock_guard<std::mutex> lock(image_mutex_);
    if (enabled) image_topics_.insert(topic);
    else {
      image_topics_.erase(topic);
      if (auto channel = preview_channel()) channel->discard_topic(topic);
    }
  }
  void send_image(const std::string &topic, const Pixels &payload) {
    std::lock_guard<std::mutex> lock(image_mutex_);
    if (!image_topics_.count(topic)) return;
    if (auto channel = preview_channel())
      channel->enqueue({Clock::now(), {}, topic, payload, {}});
  }

 private:
  // Only the writer lock and the session reader after attachment use this
  // selection. The watchdog and owner can interrupt either socket by FD.
  easy_debug_bridge::LanPreview::Stream& data_socket() {
    return lan_socket_ ? *lan_socket_ : socket_;
  }

  void interrupt() {
    if (open_.exchange(false)) {
      ::shutdown(socket_.next_layer().native_handle(), SHUT_RDWR);
      const int fd = lan_descriptor_.load();
      if (fd >= 0) ::shutdown(fd, SHUT_RDWR);
    }
    outbox_cv_.notify_one();
  }

  bool enqueue(easy_debug_bridge::delivery::Message next) {
    Outbox::Result result;
    {
      std::lock_guard<std::mutex> lock(outbox_mutex_);
      if (!open_) return false;
      result = outbox_.push(std::move(next));
    }
    if (result == Outbox::Result::overflow) {
      // A reliable event cannot be overwritten or reported as delivered.
      // The existing disconnect/reconciliation path now owns this session.
      interrupt();
      return false;
    }
    if (result == Outbox::Result::skipped) return false;
    outbox_cv_.notify_one();
    return true;
  }

  bool write_text(const std::string &payload, Clock::time_point deadline,
                  std::optional<Clock::time_point> generated) {
    std::lock_guard<std::mutex> lock(write_mutex_);
    const auto now = Clock::now();
    if (!open_ || now >= deadline) return false;
    std::optional<std::string> aged;
    if (generated) {
      aged = easy_debug_bridge::motor_delivery::age_payload(payload, *generated, now);
      if (!aged) return false;
    }
    WriteDeadline lease(*this, deadline);
    beast::error_code error;
    auto& outgoing = data_socket();
    const auto& body = aged ? *aged : payload;
    if (lan_) {
      easy_debug_bridge::LanPreview::Prefix prefix;
      if (!lan_->sign(prefix, 1, body.data(), body.size())) { interrupt(); return false; }
      outgoing.binary(true);
      const std::array<asio::const_buffer, 2> parts{asio::buffer(prefix), asio::buffer(body)};
      outgoing.write(parts, error);
    } else {
      outgoing.text(true);
      outgoing.write(asio::buffer(body), error);
    }
    if (error) interrupt();
    return !error && open_;
  }

  // Only this worker drains normal traffic. RGBD tracking workers keep their
  // synchronous write receipt, so a queued frame can never authorize a pick.
  void drain() {
    while (true) {
      std::unique_lock<std::mutex> lock(outbox_mutex_);
      outbox_cv_.wait(lock, [this] { return !open_ || outbox_.count(); });
      if (!open_) return;
      const auto start = Clock::now();
      auto next = outbox_.pop(start);
      lock.unlock();
      const auto deadline = next.queued + std::chrono::milliseconds(
          next.motor_generated || !next.topic.empty() ? 250 : 5000);
      if (start >= deadline && !next.topic.empty()) {
        lock.lock();
        ++outbox_.stats.dropped;
        continue;
      }
      const bool sent = next.pixels ? send_binary(*next.pixels, deadline)
                                    : write_text(next.text, deadline, next.motor_generated);
      if (!sent && next.topic.empty()) { interrupt(); return; }
      lock.lock();
      if (sent) outbox_.sent(start, Clock::now());
      else ++outbox_.stats.dropped;
    }
  }

  std::mutex outbox_mutex_;
  std::condition_variable outbox_cv_;
  Outbox outbox_;
  std::atomic<uint64_t> preview_dropped_{0};
  std::unique_ptr<easy_debug_bridge::QuicPreview> quic_preview_;
  std::atomic<bool> quic_offered_{false};
  std::atomic<uint64_t> preview_sequence_{0};

  struct WriteDeadline {
    WebSocketSession &owner;
    WriteDeadline(WebSocketSession &session, std::chrono::steady_clock::time_point at) : owner(session) {
      { std::lock_guard<std::mutex> lock(owner.deadline_mutex_);
        owner.deadline_ = at; owner.deadline_armed_ = true; ++owner.deadline_generation_; }
      owner.deadline_cv_.notify_all();
    }
    ~WriteDeadline() {
      { std::lock_guard<std::mutex> lock(owner.deadline_mutex_);
        owner.deadline_armed_ = false; ++owner.deadline_generation_; }
      owner.deadline_cv_.notify_all();
    }
  };
  inline static std::atomic<uint64_t> next_id_{1};
  const uint64_t id_ = next_id_++;
  std::mutex preview_mutex_;
  std::string preview_key_;
  std::weak_ptr<WebSocketSession> preview_;
  bool preview_only_ = false;
  bool resource_only_ = false;
  std::mutex resource_mutex_;
  std::string resource_key_;
  std::weak_ptr<WebSocketSession> resource_;
  std::mutex image_mutex_;
  std::set<std::string> image_topics_;
  websocket::stream<tcp::socket> socket_;
  std::atomic<bool> preview_attached_{false};
  std::unique_ptr<easy_debug_bridge::LanPreview> lan_;
  std::unique_ptr<easy_debug_bridge::LanPreview::Stream> lan_socket_;
  std::atomic<int> lan_descriptor_{-1};
  std::shared_ptr<BridgeNode> bridge_;
  std::mutex write_mutex_;
  std::atomic<bool> open_{false};
  std::thread watchdog_;
  std::mutex deadline_mutex_;
  std::condition_variable deadline_cv_;
  bool watchdog_stop_{false}, deadline_armed_{false};
  uint64_t deadline_generation_{0};
  std::chrono::steady_clock::time_point deadline_{};
};

class BridgeNode : public rclcpp::Node {
 public:
  BridgeNode() : Node("easy_debug_bridge") {
    port_ = declare_parameter<int>("port", 8765);
    runtime_mode_ = declare_parameter<bool>("runtime_gateway", false);
#ifdef REBOTARM_RUNTIME
    if (runtime_mode_) {
      runtime_ = std::make_unique<rebotarm_gateway::Client>(*this);
    } else {
      legacy_ = std::make_unique<rebotarm_interfaces::Authority>(
        get_node_base_interface()->get_context()->get_domain_id(), false);
    }
#else
    if (runtime_mode_) throw std::runtime_error("Runtime Gateway requires the rebotarm_gateway overlay");
#endif
    declare_parameter<std::string>("object_detection_config", ament_index_cpp::get_package_share_directory("easy_debug_bridge") + "/config/object_detection.json");
    declare_parameter<bool>("object_cuda", true);
    declare_parameter<std::string>("visual_pick_config", ament_index_cpp::get_package_share_directory("easy_debug_bridge") + "/config/visual_pick.json");
    command_topic_ = declare_parameter<std::string>("command_topic", "/stm32/joint_commands");
    status_topic_ = declare_parameter<std::string>("status_topic", "/stm32/status");
    joint_state_topic_ = declare_parameter<std::string>("joint_state_topic", "/stm32/joint_states");
    // Humble's executor can retain its last subscription while waiting for work.
    // A one-shot executable releases that reference even if the camera stops.
    image_cleanup_timer_ = create_wall_timer(std::chrono::milliseconds(10), [this] {
      image_cleanup_timer_->cancel();
    });
    image_cleanup_timer_->cancel();
    tf_context_ = make_tf_context(0);
    // Humble Fast DDS waitsets must not race subscription destruction. Only
    // this private executor sees RGBD subscriptions; it also owns their updates.
    // An executor alone does not isolate DDS ingress: large image fragments and
    // reliable TF otherwise share one Fast DDS participant/socket receive path.
    rgbd_receiver_context_ = std::make_shared<rclcpp::Context>();
    auto receiver_init = get_node_base_interface()->get_context()->get_init_options();
    receiver_init.set_domain_id(get_node_base_interface()->get_context()->get_domain_id());
    rgbd_receiver_context_->init(0, nullptr, receiver_init);
    rgbd_receiver_node_ = std::make_shared<rclcpp::Node>(
        "easy_debug_rgbd_receiver", rclcpp::NodeOptions().context(rgbd_receiver_context_).use_global_arguments(false));
    rgbd_receive_group_ = rgbd_receiver_node_->create_callback_group(rclcpp::CallbackGroupType::MutuallyExclusive, false);
    rclcpp::ExecutorOptions receiver_options;
    receiver_options.context = rgbd_receiver_context_;
    rgbd_receiver_executor_ = std::make_unique<rclcpp::executors::SingleThreadedExecutor>(receiver_options);
    rgbd_receiver_executor_->add_callback_group(rgbd_receive_group_, rgbd_receiver_node_->get_node_base_interface());
    clock_callback_group_ = create_callback_group(rclcpp::CallbackGroupType::MutuallyExclusive);
    rclcpp::SubscriptionOptions safety_options;
    safety_options.callback_group = clock_callback_group_;
    auto qos = rclcpp::QoS(10).best_effort().durability_volatile();
    command_publisher_ = create_publisher<microros_stm32h723_bridge::msg::JointCommand>(
        command_topic_, qos);
#ifdef EASY_DEBUG_HAS_MASKED_MIT
    masked_command_publisher_ = create_publisher<microros_stm32h723_bridge::msg::JointCommandMasked>(
        command_topic_ + "_masked", rclcpp::QoS(10).best_effort());
#endif
    safety_status_subscription_ = create_subscription<microros_stm32h723_bridge::msg::HardwareStatus>(
        status_topic_, qos,
        [this](const microros_stm32h723_bridge::msg::HardwareStatus::SharedPtr message) {
          std::lock_guard<std::mutex> lock(control_mutex_);
          latest_status_ = *message;
          have_status_ = true;
          status_received_at_ = std::chrono::steady_clock::now();
          if (!motor_sequence_v2_ && (!have_remote_sequence_ || easy_debug_bridge::motor_v2::sequence_after(message->last_command_sequence, sequence_))) {
            have_remote_sequence_ = true;
            sequence_ = message->last_command_sequence;
          }
        }, safety_options);
    safety_joint_subscription_ = create_subscription<sensor_msgs::msg::JointState>(
        joint_state_topic_, qos, [this](const sensor_msgs::msg::JointState::SharedPtr message) {
          const auto received = std::chrono::steady_clock::now();
          {
            std::lock_guard<std::mutex> lock(control_mutex_);
            latest_joint_state_ = *message;
            have_joint_state_ = !message->position.empty() && !message->velocity.empty() &&
                                !message->effort.empty();
            joint_received_at_ = received;
          }
          std::lock_guard<std::mutex> lock(clock_mutex_);
          clock_monitor_.observe(message->header.stamp.sec, message->header.stamp.nanosec,
                                 now().nanoseconds(), received);
        }, safety_options);
    clock_diagnostics_subscription_ = create_subscription<std_msgs::msg::UInt32MultiArray>(
        "/stm32/microros_diagnostics", qos,
        [this](std_msgs::msg::UInt32MultiArray::ConstSharedPtr message) {
          std::lock_guard<std::mutex> lock(clock_mutex_);
          if (firmware_clock_.observe(message->data, std::chrono::steady_clock::now()))
            clock_monitor_.new_epoch();
        }, safety_options);
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
    ensure_gravity_id_client();
    gravity_id_timer_ = create_wall_timer(std::chrono::milliseconds(50), [this] { gravity_id_tick(); });
#endif
    motor_control_ = std::make_unique<easy_debug_bridge::MotorControl>(*this, command_topic_,
      [this] { return publish_task_disable(); },
      [this] { std::lock_guard<std::mutex> lock(control_mutex_); return ++sequence_; },
      [this](uint32_t sequence, bool boot_changed) { std::lock_guard<std::mutex> lock(control_mutex_);
        motor_sequence_v2_ = true;
        if (boot_changed || !have_remote_sequence_ || easy_debug_bridge::motor_v2::sequence_after(sequence, sequence_)) sequence_ = sequence;
        have_remote_sequence_ = true; },
      [this](uint32_t mask, bool recovery) { std::lock_guard<std::mutex> lock(control_mutex_); const auto at=std::chrono::steady_clock::now();
        return easy_debug_bridge::motor_v2::mask_valid(mask) && have_status_ && have_joint_state_ && (recovery ? latest_status_.fault_code == 7 && latest_status_.mode == 3 : latest_status_.fault_code == 0) &&
          (latest_status_.active_joint_mask & mask) == mask && at-status_received_at_<std::chrono::seconds(1) && at-joint_received_at_<std::chrono::seconds(1); });
    controller_registry_ = std::make_shared<easy_debug_bridge::ControllerRegistry>(*this);
    trajectory_drive_ = std::make_shared<easy_debug_bridge::TrajectoryDriveRegistry>(*this, controller_registry_, *motor_control_);
    position_motion_ = std::make_unique<easy_debug_bridge::PositionMotion>(*this, joint_state_topic_, status_topic_, controller_registry_, trajectory_drive_, [this] { return publish_task_disable(); });
    joint4_calibration_ = std::make_unique<easy_debug_bridge::Joint4Calibration>(*this, controller_registry_,
      [this] { return joint4_safety(); }, [this] { return publish_task_disable(); },
      [this](const std::string &event) { broadcast(event); });
    visual_pick_ = std::make_unique<easy_debug_bridge::VisualPick>(get_parameter("visual_pick_config").as_string(),
      [this](uint64_t owner, const auto &r, auto send){position_motion_->request(owner,r,std::move(send));},
      [this](uint64_t owner, const std::string &token, uint64_t id){return pick_observation(owner,token,id);},
      [this](const std::string &link){
        const auto sync=clock_snapshot(); if(!sync.healthy())throw std::runtime_error("时钟未同步");
        std::shared_ptr<TfContext> context; {std::lock_guard<std::mutex> lock(tf_mutex_);context=tf_context_;}
        const auto t=context->buffer->lookupTransform("base_link",link,tf2::TimePointZero);
        const int64_t stamp=int64_t(t.header.stamp.sec)*1000000000LL+t.header.stamp.nanosec;
        if(now().nanoseconds()-stamp< -50000000LL||now().nanoseconds()-stamp>=500000000LL)throw std::runtime_error("TCP TF 已过期");
        easy_debug_bridge::TcpPose p;p.position={t.transform.translation.x,t.transform.translation.y,t.transform.translation.z};
        p.orientation={t.transform.rotation.x,t.transform.rotation.y,t.transform.rotation.z,t.transform.rotation.w};return easy_debug_bridge::validate_tcp_pose(p);
      }, [this](uint64_t owner, const auto &id, const auto &phase, const auto &message) {
        position_motion_->diagnostic(owner, id, phase, message);
      });
    rgbd_receiver_ = std::thread([this] {
      while (rclcpp::ok() && !rgbd_receiver_stop_.load()) {
        rgbd_receiver_executor_->spin_some(std::chrono::milliseconds(5));
        std::deque<std::function<void()>> jobs;
        std::vector<std::shared_ptr<RgbdSession>> retired;
        { std::lock_guard<std::mutex> lock(rgbd_jobs_mutex_);
          jobs.swap(rgbd_jobs_); retired.swap(retired_rgbd_); }
        for (auto &job : jobs) job();
        retired.clear(); // No rmw_wait or callback is active on this executor.
        prune_rgbd_sources();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
      }
      rgbd_receiver_stop_.store(true);
      std::lock_guard<std::mutex> lock(rgbd_jobs_mutex_);
      rgbd_jobs_.clear(); // Break promises so waiting socket handlers can exit.
    });
    RCLCPP_INFO(get_logger(), "Easy Debug Bridge configured on 127.0.0.1:%d", port_);
  }
  ~BridgeNode() override {
    visual_pick_->cancel();
    std::vector<uint64_t> clients;
    { std::lock_guard<std::mutex> lock(rgbd_mutex_); for (const auto &item : rgbd_sessions_) clients.push_back(item.first); }
    for (const auto client : clients) clear_rgbd_session(client);
    visual_pick_.reset();
    rgbd_receiver_stop_.store(true);
    if (rgbd_receiver_.joinable()) rgbd_receiver_.join();
    retired_rgbd_.clear();
    rgbd_receiver_executor_.reset();
    rgbd_receive_group_.reset();
    rgbd_receiver_node_.reset();
    rgbd_receiver_context_->shutdown("RGBD receiver stopped");
  }

  int port() const { return port_; }

  void add_session(const std::shared_ptr<WebSocketSession> &session) {
    const std::weak_ptr<WebSocketSession> weak = session;
    motor_control_->connected(session->id(), [weak](const std::string &reply, easy_debug_bridge::motor_delivery::Time generated) { if (const auto target=weak.lock()) target->send_motor(reply, generated); });
    std::lock_guard<std::mutex> lock(session_mutex_);
    sessions_.push_back(session);
  }

  bool bind_resource(const std::string &key, const std::shared_ptr<WebSocketSession> &channel) {
    std::lock_guard<std::mutex> lock(session_mutex_);
    for (auto &weak : sessions_) {
      if (auto owner = weak.lock(); owner && owner->bind_resource(key, channel)) return true;
    }
    return false;
  }

  bool bind_preview(const std::string &key, const std::shared_ptr<WebSocketSession> &channel) {
    std::lock_guard<std::mutex> lock(session_mutex_);
    for (auto &weak : sessions_) {
      if (auto owner = weak.lock(); owner && owner->bind_preview(key, channel)) return true;
    }
    return false;
  }

  void broadcast(const std::string &payload) {
    std::vector<std::shared_ptr<WebSocketSession>> targets;
    {
      std::lock_guard<std::mutex> lock(session_mutex_);
      for (auto &weak : sessions_) if (auto session = weak.lock()) targets.push_back(session);
    }
    for (auto &target : targets) target->send(payload);
  }

  void broadcast_image(const std::string &topic, std::vector<uint8_t> payload) {
    std::set<uint64_t> clients;
    { std::lock_guard<std::mutex> lock(subscription_mutex_); clients = image_interests_.clients(topic); }
    std::vector<std::shared_ptr<WebSocketSession>> targets;
    {
      std::lock_guard<std::mutex> lock(session_mutex_);
      for (auto &weak : sessions_) if (auto session = weak.lock()) {
        if (clients.count(session->id())) targets.push_back(session);
      }
    }
    auto shared = std::make_shared<const std::vector<uint8_t>>(std::move(payload));
    for (auto &session : targets) session->send_image(topic, shared);
  }

  // One audience per ROS subscription lifetime. Old callbacks cannot reach
  // readers of a replacement subscription, even when the topic name is reused.
  struct TopicReaders {
    std::map<uint64_t, std::weak_ptr<WebSocketSession>> clients;
    std::string description;
    bool retain_description{}, reliable{};
  };
  using Readers = std::shared_ptr<TopicReaders>;

  void publish_topic(const std::string &topic, const Readers &readers, const std::string &payload) {
    // Enqueue only. Order enqueue and discard with the same interest lock.
    std::lock_guard<std::mutex> lock(subscription_mutex_);
    if (readers->retain_description) readers->description = payload;
    for (const auto &entry : readers->clients) {
      if (auto session = entry.second.lock()) {
        if (readers->reliable) session->send(payload);
        else session->send_topic(topic, payload);
      }
    }
  }

  void release_subscription(const std::string &topic) {
    subscriptions_.erase(topic);
    subscription_types_.erase(topic);
    image_cleanup_timer_->reset();
  }

  void remove_session(uint64_t client) {
#ifdef REBOTARM_RUNTIME
    if (runtime_) runtime_->disconnected(client);
#endif
    motor_control_->disconnected(client);
    gravity_id_disconnect(client);
    if(joint4_calibration_)joint4_calibration_->disconnected(client);
    if(visual_pick_)visual_pick_->cancel(client);
    controller_registry_->disconnected(client);
    position_motion_->disconnected(client);
    {
      std::lock_guard<std::mutex> lock(subscription_mutex_);
      for (const auto &topic : image_interests_.disconnect(client)) release_subscription(topic);
      for (auto it = topic_readers_.begin(); it != topic_readers_.end();) {
        it->second->clients.erase(client);
        if (it->second->clients.empty()) {
          release_subscription(it->first);
          it = topic_readers_.erase(it);
        } else ++it;
      }
    }
    clear_rgbd_session(client);
    std::lock_guard<std::mutex> sessions_lock(session_mutex_);
    sessions_.erase(std::remove_if(sessions_.begin(), sessions_.end(), [client](auto &weak) {
      const auto session = weak.lock(); return !session || session->id() == client;
    }), sessions_.end());
  }

  void unsubscribe_topic(const std::shared_ptr<WebSocketSession> &session, const std::string &topic, const std::string &request_id) {
    if (!easy_debug_bridge::is_valid_graph_name(topic)) { session->send(error_message(request_id, "无效的 Topic 名称")); return; }
    {
      std::lock_guard<std::mutex> lock(subscription_mutex_);
      const auto it = topic_readers_.find(topic);
      if (it != topic_readers_.end()) {
        if (!session->topic_unsubscribe_enabled) {
          session->send(error_message(request_id, "请先通过 hello 协商普通 Topic 退订能力")); return;
        }
        it->second->clients.erase(session->id());
        session->discard_topic(topic);
        if (it->second->clients.empty()) {
          release_subscription(topic);
          topic_readers_.erase(it);
        }
      } else {
        session->image_interest(topic, false);
        if (image_interests_.remove(topic, session->id())) release_subscription(topic);
      }
    }
    session->send("{\"op\":\"unsubscribed\",\"request_id\":" + json_quote(request_id) + ",\"topic\":" + json_quote(topic) + "}");
  }

  void handle(const std::shared_ptr<WebSocketSession> &session, const std::string &payload) {
    boost::property_tree::ptree request;
    try {
      std::istringstream input(payload);
      boost::property_tree::read_json(input, request);
    } catch (const std::exception &error) {
      session->send(error_message("", std::string("JSON 解析失败：") + error.what()));
      return;
    }
    const std::string op = request.get<std::string>("op", "");
    const std::string request_id = request.get<std::string>("request_id", "");
    // The resource socket never enters actuation admission or the general dispatcher.
    if (session->resource_only() && (op != "resource" || request_id.empty())) {
      session->send(error_message(request_id, "资源通道仅接受带 request_id 的 resource 请求"));
      return;
    }
    if (op == "resource") {
      if (session->resources_detached()) {
        session->send(error_message(request_id, "已协商独立资源通道，请通过该通道请求资源"));
        return;
      }
      send_resource(session, request.get<std::string>("uri", ""), request_id, request.get<std::string>("encoding", "base64"));
      return;
    }
    const auto motor_generation = motor_stop_generation_.load();
    try {
      if (op == "runtime_task") {
#ifdef REBOTARM_RUNTIME
        if (runtime_) {
          std::weak_ptr<WebSocketSession> weak(session);
          runtime_->request(session->id(), payload, [weak](const std::string &response) {
            if (auto target = weak.lock()) target->send(response);
          });
          return;
        }
#endif
        throw std::runtime_error("此 Bridge 未启用 Robot Runtime");
      }
      const bool motor_v2=op=="motor_recover_fault" || op=="motor_set_control_mode" || op=="motor_control_lease" || op=="motor_command_v2";
      const bool starts=motor_v2 || op=="position_move" || op=="position_group_start" || op=="position_group_resume" ||
        op=="visual_pick_start" || op=="trajectory_command" || op=="gravity_id_send_goal" || op=="joint4_start" || op=="joint4_capture" ||
        (op=="joint_command" && request.get<int>("mode",-1)!=3);
      // Serialize admission across socket clients. DISABLE bypasses this lock.
      std::unique_lock<std::mutex> ingress(actuation_ingress_mutex_,std::defer_lock);
      if (starts) ingress.lock();
      if (runtime_mode_ && (starts || op == "visual_pick_preview" || op == "visual_target_release"))
        throw std::runtime_error("Robot Runtime 独占运动控制，请通过 Runtime 提交任务");
#ifdef REBOTARM_RUNTIME
      if (starts && legacy_ && legacy_->unresolved())
        throw std::runtime_error("Robot Runtime 的停止结果尚未核验");
#endif
      std::string admission_error;
      const bool trajectory_start = op=="position_move" || op=="position_group_start" || op=="position_group_resume" ||
          op=="visual_pick_start" || op=="trajectory_command";
      // Trajectory admission runs on the motion executor with the actual joint
      // set. Gravity dispatch validates the decoded drive profile before
      // acquiring its task lock. All other legacy operations remain MIT-only.
      if (starts && !motor_v2 && !trajectory_start && op!="gravity_id_send_goal")
        motor_control_->require_mit();
      if (motor_v2 && (position_motion_->busy() || visual_pick_->busy() || gravity_id_busy()))
        admission_error="已有运动任务，需等待停止确认后操作 Motor";
      if (joint4_calibration_->busy() && starts && op!="joint4_start" && op!="joint4_capture")
        admission_error="Joint4 标定持有任务锁，需等待释放确认";
      if (gravity_id_busy() && (op=="position_move" || op=="position_group_start" || op=="position_group_resume" || op=="visual_pick_start" || op=="trajectory_command" || (op=="joint_command" && request.get<int>("mode",-1)!=3)))
        admission_error="重力辨识持有运动锁，需等待停止确认";
      if (op=="trajectory_command" && (request.count("range_confirmation") || request.count("range_preview")) &&
          !wide_identification_supported())
        admission_error="当前 Bridge 或控制栈不支持大行程辨识，请先更新";
      if (op=="trajectory_command" && visual_pick_->busy())
        admission_error="视觉抓取持有运动锁";
      if(!admission_error.empty()) {
        if(op=="trajectory_command") {
          const std::weak_ptr<WebSocketSession> weak=session;
          position_motion_->request(session->id(),request,[weak](const std::string &reply) {
            if(const auto target=weak.lock())target->send(reply);
          },admission_error);
          return;
        }
        throw std::runtime_error(admission_error);
      }
      if (op == "hello") {
        session->topic_unsubscribe_enabled = true;
        const std::string resources = request.get<bool>("split_resources", false)
            ? ",\"resource_key\":" + json_quote(session->enable_resource_channel()) : "";
        const std::string preview = request.get<bool>("split_preview", false)
            ? ",\"preview_key\":" + json_quote(session->enable_preview_channel()) : "";
        const bool friction = !runtime_mode_ && position_motion_->trajectory_supported() &&
                              easy_debug_bridge::has_friction_sweep;
        session->send(std::string("{\"op\":\"hello\",\"bridge_version\":\"") +
                     EASY_DEBUG_BRIDGE_VERSION + "\"" + preview + resources +
                     (runtime_mode_ ? ",\"runtime_gateway\":true" : "") + ",\"bridge_build_id\":\"" +
                     EASY_DEBUG_BRIDGE_BUILD_ID + "\",\"ros_distro\":\"humble\",\"delivery_stats_supported\":true,\"motion_observation_supported\":true,\"gravity_task_supported\":true,\"rgbd_subscription_id_supported\":true,\"controllers_info_supported\":" +
                     (controller_registry_->supported() ? "true" : "false") +
                     ",\"topic_unsubscribe_supported\":true,\"motor_control_supported\":" + (motor_control_->supported() ? "true" : "false") +
                     ",\"joint4_task_supported\":" + (joint4_calibration_->supported() ? "true" : "false") +
                     ",\"friction_sweep_supported\":" + (friction ? "true" : "false") +
                     ",\"friction_direction_supported\":" + (friction && easy_debug_bridge::has_directional_friction ? "true" : "false") +
                     ",\"friction_triple_supported\":" + (friction && easy_debug_bridge::has_triple_friction ? "true" : "false") +
                     ",\"managed_gravity_supported\":" + (managed_gravity_supported() ? "true" : "false") +
                     ",\"gravity_table_supported\":" + (gravity_table_supported() ? "true" : "false") +
                     ",\"gravity_profiles_supported\":" + (gravity_profiles_supported() ? "true" : "false") +
                     ",\"wide_identification_supported\":" + (wide_identification_supported() ? "true" : "false") +
                     ",\"trajectory_task_supported\":" + (position_motion_->trajectory_supported() ? "true" : "false") +
                     ",\"trajectory_action_supported\":" + (!runtime_mode_ && position_motion_->trajectory_supported() ? "true" : "false") +
                     ",\"rgb_target_tracking_supported\":" + (!runtime_mode_ && easy_debug_bridge::rgb_target_supported() ? "true" : "false") +
                     ",\"visual_pick_supported\":" + (runtime_mode_ ? "false" : "true") +
                     ",\"visual_pick_cancel_id_supported\":" + (runtime_mode_ ? "false" : "true") +
                     ",\"object_detection_supported\":" + (runtime_mode_ || easy_debug_bridge::object_detection_supported() ? "true}" : "false}"));
      } else if (op == "delivery_stats") {
        session->send(session->delivery_stats(request_id));
      } else if (op == "controllers_info") {
        const std::weak_ptr<WebSocketSession> weak = session;
        if (const auto field = request.get_child_optional("refresh")) {
          if (!field->empty() || (field->data() != "true" && field->data() != "false"))
            throw std::runtime_error("controllers_info refresh 必须为 boolean");
        }
        controller_registry_->request(session->id(), request_id, request.get<bool>("refresh", false), [weak](const std::string &reply) {
          if (const auto target = weak.lock()) target->send(reply);
        });
      } else if (op == "clock_sync_info") {
        send_clock_sync_info(session, request_id);
      } else if (op == "visual_target_release") {
        if(visual_pick_->busy())throw std::runtime_error("抓取执行期间不能释放目标，请先取消");
        std::set<std::string> fields;
        for(const auto &field:request)if((field.first!="op"&&field.first!="request_id"&&field.first!="subscription_id"&&field.first!="target_id")||!field.second.empty()||!fields.insert(field.first).second)throw std::runtime_error("释放目标请求字段无效");
        std::shared_ptr<RgbdSession> selected;
        {std::lock_guard<std::mutex> lock(rgbd_mutex_);auto it=rgbd_sessions_.find(session->id());if(it!=rgbd_sessions_.end())selected=it->second;}
        if(!selected||selected->subscription_id!=request.get<std::string>("subscription_id",""))throw std::runtime_error("目标订阅令牌无效");
        const auto tracking=selected->target_tracker.snapshot();
        if(tracking.target_id!=request.get<std::string>("target_id",""))throw std::runtime_error("目标身份代次不匹配");
        selected->target_tracker.release();visual_pick_->cancel(session->id());
        session->send("{\"op\":\"visual_target_released\",\"request_id\":"+json_quote(request_id)+"}");
      } else if (op == "visual_pick_preview" || op == "visual_pick_start" || op == "visual_pick_status" || op == "visual_pick_observe" || op == "visual_pick_cancel") {
        if (op=="visual_pick_start" && position_motion_->busy()) throw std::runtime_error("已有运动任务，等待停止确认");
        const std::weak_ptr<WebSocketSession> weak=session;
        visual_pick_->request(session->id(),request,[weak](const std::string &reply){if(auto target=weak.lock())target->send(reply);});
      } else if (op == "position_motion_info" || op == "position_motion_observe" || op == "position_motion_heartbeat" || op == "position_task_status" || op == "position_move" || op == "position_cancel" ||
                 op == "position_group_start" || op == "position_group_pause" || op == "position_group_resume") {
        if(visual_pick_->busy() && (op=="position_move"||op=="position_group_start"||op=="position_group_resume")) {
          session->send(error_message(request_id,"视觉抓取持有运动锁，请先取消"));return;
        }
        if (op == "position_group_start" && payload.size() > 256 * 1024) {
          session->send("{\"op\":\"position_group_start_ack\",\"request_id\":" + json_quote(request_id) +
              ",\"command_id\":" + json_quote(request.get<std::string>("command_id", "")) + ",\"accepted\":false,\"message\":\"动作组请求超过 256 KiB\"}");
          return;
        }
        const std::weak_ptr<WebSocketSession> weak = session;
        position_motion_->request(session->id(), request, [weak](const std::string &reply) {
          if (const auto target = weak.lock()) target->send(reply);
        });
      } else if (op == "joint4_start" || op == "joint4_capture" || op == "joint4_cancel" || op == "joint4_heartbeat" || op == "joint4_task_status") {
        const std::weak_ptr<WebSocketSession> weak=session;
        const bool conflict=position_motion_->busy()||visual_pick_->busy()||gravity_id_busy();
        joint4_calibration_->request(session->id(),request,[weak](const std::string &reply) {
          if(const auto target=weak.lock())target->send(reply);
        },conflict);
      } else if (op == "topics") {
        send_topics(session, request_id);
      } else if (op == "graph") {
        send_graph(session, request_id);
      } else if (op == "topic_info") {
        send_topic_info(session, request.get<std::string>("topic", ""), request_id);
      } else if (op == "node_info") {
        send_node_info(session, request.get<std::string>("node", ""), request_id);
      } else if (op == "subscribe") {
        subscribe(session, request.get<std::string>("topic", ""),
                  request.get<std::string>("type", ""), request_id);
      } else if (op == "unsubscribe") {
        unsubscribe_topic(session, request.get<std::string>("topic", ""), request_id);
      } else if (op == "subscribe_rgbd") {
        subscribe_rgbd(session, request, request_id);
      } else if (op == "unsubscribe_rgbd") {
        unsubscribe_rgbd(session, request_id);
      } else if (motor_v2 || op == "motor_capabilities") {
        const std::weak_ptr<WebSocketSession> weak=session;
        motor_control_->request(session->id(), request, [weak](const std::string &reply, easy_debug_bridge::motor_delivery::Time generated) { if (const auto target=weak.lock()) target->send_motor(reply, generated); },
          [this,motor_generation] { return motor_stop_generation_.load() == motor_generation; });
      } else if (op == "joint_command") {
        publish_joint_command(session, request, request_id, motor_generation);
      } else if (op == "trajectory_command" || op == "trajectory_heartbeat" || op == "trajectory_cancel" || op == "trajectory_task_status") {
        const std::weak_ptr<WebSocketSession> weak=session;
        position_motion_->request(session->id(),request,[weak](const std::string &reply){if(auto target=weak.lock())target->send(reply);});
      } else if (op == "gravity_id_send_goal") {
        gravity_id_send_goal(session, request, request_id);
      } else if (op == "gravity_id_cancel") {
        gravity_id_cancel(session, request, request_id);
      } else if (op == "gravity_id_status" || op == "gravity_id_task_status" || op == "gravity_id_heartbeat") {
        gravity_id_send_status(session, request, request_id);
      } else {
        session->send(error_message(request_id, "未知操作：" + op));
      }
    } catch (const std::exception &error) {
      session->send(error_message(request_id, std::string("请求字段无效：") + error.what()));
    }
  }

 private:
  struct TfContext {
    uint64_t generation;
    std::shared_ptr<tf2_ros::Buffer> buffer;
    std::shared_ptr<tf2_ros::TransformListener> listener;
  };
  std::shared_ptr<TfContext> make_tf_context(uint64_t generation) {
    auto context = std::make_shared<TfContext>();
    context->generation = generation;
    context->buffer = std::make_shared<tf2_ros::Buffer>(get_clock());
    context->listener = std::make_shared<tf2_ros::TransformListener>(*context->buffer);
    return context;
  }
  easy_debug_bridge::ClockSyncSnapshot clock_snapshot() {
    std::lock_guard<std::mutex> lock(clock_mutex_);
    const auto steady = std::chrono::steady_clock::now();
    auto snapshot = clock_monitor_.snapshot(now().nanoseconds(), steady);
    firmware_clock_.apply(snapshot, steady);
    return snapshot;
  }
  void send_clock_sync_info(const std::shared_ptr<WebSocketSession> &session, const std::string &request_id) {
    std::ostringstream out;
    {
      std::lock_guard<std::mutex> lock(clock_mutex_);
      const auto steady = std::chrono::steady_clock::now();
      auto snapshot = clock_monitor_.snapshot(now().nanoseconds(), steady);
      firmware_clock_.apply(snapshot, steady);
      out << "{\"op\":\"clock_sync_info\",\"request_id\":" << json_quote(request_id)
          << ",\"supported\":true,\"state\":" << json_quote(snapshot.state)
          << ",\"message\":" << json_quote(snapshot.message)
          << ",\"source_topic\":" << json_quote(joint_state_topic_)
          << ",\"generation\":" << snapshot.generation;
      if (snapshot.source_offset_ms) out << ",\"source_offset_ms\":" << *snapshot.source_offset_ms;
      if (snapshot.feedback_age_ms) out << ",\"feedback_age_ms\":" << *snapshot.feedback_age_ms;
      out << ",\"firmware\":{\"supported\":" << (firmware_clock_.supported() ? "true" : "false");
      if (firmware_clock_.supported()) {
        out << ",\"synchronized\":" << (firmware_clock_.reason(steady).empty() ? "true" : "false")
            << ",\"failure_count\":" << firmware_clock_.failure_count()
            << ",\"last_sync_duration_ms\":" << firmware_clock_.duration_ms();
        if (const auto age = firmware_clock_.age_ms(steady)) out << ",\"sync_age_ms\":" << *age;
      }
      out << "}}";
    }
    session->send(out.str());
  }

  std::string error_message(const std::string &request_id, const std::string &message) const {
    return "{\"op\":\"error\",\"request_id\":" + json_quote(request_id) +
           ",\"message\":" + json_quote(message) + "}";
  }

  rclcpp::QoS compatible_qos(const std::string &topic) {
    // robot_state_publisher normally publishes the URDF once with transient-local durability.
    // Do not depend on graph discovery timing here: a volatile late-joiner cannot recover it.
    if (easy_debug_bridge::is_robot_description_topic(topic)) {
      return rclcpp::QoS(1).reliable().transient_local();
    }
    rclcpp::QoS qos(10);
    const auto publishers = get_publishers_info_by_topic(topic);
    if (publishers.empty()) return qos.best_effort().durability_volatile();
    const auto offered = publishers.front().qos_profile();
    if (offered.reliability() == rclcpp::ReliabilityPolicy::BestEffort) qos.best_effort();
    else qos.reliable();
    if (offered.durability() == rclcpp::DurabilityPolicy::TransientLocal) qos.transient_local();
    else qos.durability_volatile();
    return qos;
  }

  void send_topics(const std::shared_ptr<WebSocketSession> &session, const std::string &request_id) {
    const auto graph = get_topic_names_and_types();
    std::ostringstream out;
    out << "{\"op\":\"topics\",\"request_id\":" << json_quote(request_id) << ",\"topics\":[";
    bool first_topic = true;
    for (const auto &[name, types] : graph) {
      if (!first_topic) out << ',';
      first_topic = false;
      out << "{\"name\":" << json_quote(name) << ",\"types\":" << string_array(types) << '}';
    }
    out << "]}";
    session->send(out.str());
  }

  void send_graph(const std::shared_ptr<WebSocketSession> &session, const std::string &request_id) {
    auto topics = get_topic_names_and_types();
    const auto graph_interface = get_node_graph_interface();
    std::set<std::string> nodes;
    std::set<std::tuple<std::string, std::string, std::string>> edges;
    for (const auto &[node_name, node_namespace] : graph_interface->get_node_names_and_namespaces()) {
      const std::string full_name =
          easy_debug_bridge::fully_qualified_node_name(node_namespace, node_name);
      nodes.insert(full_name);
      try {
        for (const auto &[topic, types] :
             graph_interface->get_publisher_names_and_types_by_node(node_name, node_namespace)) {
          topics[topic] = types;
          edges.emplace("node:" + full_name, "topic:" + topic, "publish");
        }
        for (const auto &[topic, types] :
             graph_interface->get_subscriber_names_and_types_by_node(node_name, node_namespace)) {
          topics[topic] = types;
          edges.emplace("topic:" + topic, "node:" + full_name, "subscribe");
        }
      } catch (const std::exception &) {
        // ROS graph can change between listing a node and querying its endpoints.
      }
    }

    std::ostringstream out;
    out << "{\"op\":\"graph\",\"request_id\":" << json_quote(request_id)
        << ",\"nodes\":[";
    bool first = true;
    for (const auto &node : nodes) {
      if (!first) out << ',';
      first = false;
      out << "{\"id\":" << json_quote("node:" + node)
          << ",\"label\":" << json_quote(node)
          << ",\"kind\":\"node\",\"types\":[]}";
    }
    for (const auto &[topic, types] : topics) {
      if (!first) out << ',';
      first = false;
      out << "{\"id\":" << json_quote("topic:" + topic)
          << ",\"label\":" << json_quote(topic)
          << ",\"kind\":\"topic\",\"types\":" << string_array(types) << '}';
    }
    out << "],\"edges\":[";
    first = true;
    for (const auto &[source, target, relation] : edges) {
      if (!first) out << ',';
      first = false;
      out << "{\"source\":" << json_quote(source)
          << ",\"target\":" << json_quote(target)
          << ",\"relation\":" << json_quote(relation) << '}';
    }
    out << "]}";
    session->send(out.str());
  }

  void send_topic_info(const std::shared_ptr<WebSocketSession> &session,
                       const std::string &topic, const std::string &request_id) {
    if (!easy_debug_bridge::is_valid_graph_name(topic)) {
      session->send(error_message(request_id, "无效 Topic 名称"));
      return;
    }
    const auto topics = get_topic_names_and_types();
    const auto found = topics.find(topic);
    if (found == topics.end()) {
      session->send(error_message(request_id, "Topic 不存在或已离线：" + topic));
      return;
    }
    const auto publishers = get_publishers_info_by_topic(topic);
    const auto subscriptions = get_subscriptions_info_by_topic(topic);
    std::ostringstream out;
    out << "{\"op\":\"topic_info\",\"request_id\":" << json_quote(request_id)
        << ",\"topic_info\":{\"name\":" << json_quote(topic)
        << ",\"types\":" << string_array(found->second)
        << ",\"publishers\":" << endpoints_json(publishers)
        << ",\"subscriptions\":" << endpoints_json(subscriptions) << "}}";
    session->send(out.str());
  }

  void send_node_info(const std::shared_ptr<WebSocketSession> &session,
                      const std::string &full_name, const std::string &request_id) {
    if (!easy_debug_bridge::is_valid_graph_name(full_name)) {
      session->send(error_message(request_id, "无效 Node 名称"));
      return;
    }
    const auto graph_interface = get_node_graph_interface();
    for (const auto &[name, node_namespace] : graph_interface->get_node_names_and_namespaces()) {
      if (easy_debug_bridge::fully_qualified_node_name(node_namespace, name) != full_name) continue;
      std::ostringstream out;
      out << "{\"op\":\"node_info\",\"request_id\":" << json_quote(request_id)
          << ",\"node_info\":{\"name\":" << json_quote(full_name)
          << ",\"namespace\":" << json_quote(node_namespace)
          << ",\"publishers\":" << names_and_types_json(graph_interface->get_publisher_names_and_types_by_node(name, node_namespace))
          << ",\"subscriptions\":" << names_and_types_json(graph_interface->get_subscriber_names_and_types_by_node(name, node_namespace))
          << ",\"services\":" << names_and_types_json(graph_interface->get_service_names_and_types_by_node(name, node_namespace))
          << ",\"clients\":" << names_and_types_json(graph_interface->get_client_names_and_types_by_node(name, node_namespace))
          << "}}";
      session->send(out.str());
      return;
    }
    session->send(error_message(request_id, "Node 不存在或已离线：" + full_name));
  }

  template <typename Message, typename Encoder>
  void create_typed_subscription(const std::string &topic, const Readers &readers, Encoder encoder) {
    auto subscription = create_subscription<Message>(
        topic, compatible_qos(topic),
        [this, topic, readers, encoder](const typename Message::SharedPtr message) {
          publish_topic(topic, readers, "{\"op\":\"topic_message\",\"topic\":" + json_quote(topic) +
                    ",\"data\":" + encoder(*message) + "}");
        });
    subscriptions_[topic] = subscription;
  }

  void subscribe(const std::shared_ptr<WebSocketSession> &session, const std::string &topic,
                 const std::string &type, const std::string &request_id) {
    if (topic.empty() || type.empty()) {
      session->send(error_message(request_id, "Topic 和类型不能为空"));
      return;
    }
    const auto discovered = get_topic_names_and_types();
    const auto topic_types = discovered.find(topic);
    if (topic_types != discovered.end() &&
        std::find(topic_types->second.begin(), topic_types->second.end(), type) == topic_types->second.end()) {
      session->send(error_message(request_id, "Topic 的实际类型与请求不符：" + type));
      return;
    }
    {
      std::lock_guard<std::mutex> lock(subscription_mutex_);
      if (subscriptions_.count(topic)) {
        if (subscription_types_.at(topic) != type) {
          session->send(error_message(request_id, "该 Topic 已按其他消息类型订阅：" + subscription_types_.at(topic)));
          return;
        }
        if (type == "sensor_msgs/msg/Image") {
          image_interests_.add(topic, session->id());
          session->image_interest(topic, true);
        } else {
          auto &readers = *topic_readers_.at(topic);
          if (readers.clients.emplace(session->id(), session).second && !readers.description.empty())
            session->send(readers.description);
        }
        session->send("{\"op\":\"subscribed\",\"request_id\":" + json_quote(request_id) +
                      ",\"topic\":" + json_quote(topic) + "}");
        return;
      }
      const auto readers = std::make_shared<TopicReaders>();
      readers->retain_description = type == "std_msgs/msg/String" && easy_debug_bridge::is_robot_description_topic(topic);
      readers->reliable = readers->retain_description || type == "microros_stm32h723_bridge/msg/HardwareStatus";
      if (type == "std_msgs/msg/String") {
        create_typed_subscription<std_msgs::msg::String>(topic, readers,
          [](const auto &m) { return json_quote(m.data); });
      } else if (type == "std_msgs/msg/Float64") {
        create_typed_subscription<std_msgs::msg::Float64>(topic, readers,
          [](const auto &m) { return std::isfinite(m.data) ? std::to_string(m.data) : std::string("null"); });
      } else if (type == "std_msgs/msg/Float32") {
        create_typed_subscription<std_msgs::msg::Float32>(topic, readers,
          [](const auto &m) { return std::isfinite(m.data) ? std::to_string(m.data) : std::string("null"); });
      } else if (type == "std_msgs/msg/Int32") {
        create_typed_subscription<std_msgs::msg::Int32>(topic, readers,
          [](const auto &m) { return std::to_string(m.data); });
      } else if (type == "std_msgs/msg/UInt32") {
        create_typed_subscription<std_msgs::msg::UInt32>(topic, readers,
          [](const auto &m) { return std::to_string(m.data); });
      } else if (type == "std_msgs/msg/Bool") {
        create_typed_subscription<std_msgs::msg::Bool>(topic, readers,
          [](const auto &m) { return m.data ? std::string("true") : std::string("false"); });
      } else if (type == "std_msgs/msg/Float64MultiArray") {
        create_typed_subscription<std_msgs::msg::Float64MultiArray>(topic, readers,
          [](const auto &m) { return "{\"data\":" + number_array(m.data) + "}"; });
      } else if (type == "std_msgs/msg/Float32MultiArray") {
        create_typed_subscription<std_msgs::msg::Float32MultiArray>(topic, readers,
          [](const auto &m) { return "{\"data\":" + number_array(m.data) + "}"; });
      } else if (type == "sensor_msgs/msg/JointState") {
        create_typed_subscription<sensor_msgs::msg::JointState>(topic, readers, [](const auto &m) {
          return "{\"header\":" + header_json(m.header) + ",\"name\":" + string_array(m.name) + ",\"position\":" + number_array(m.position) +
                 ",\"velocity\":" + number_array(m.velocity) + ",\"effort\":" + number_array(m.effort) + "}";
        });
      } else if (type == "sensor_msgs/msg/Image") {
        auto subscription = create_subscription<sensor_msgs::msg::Image>(
            topic, compatible_qos(topic), [this, topic](const sensor_msgs::msg::Image::SharedPtr message) {
              const std::string metadata = "{\"op\":\"topic_message\",\"topic\":" +
                  json_quote(topic) + ",\"data\":" + image_metadata_json(*message) + "}";
              broadcast_image(topic, easy_debug_bridge::binary_image_frame(metadata, message->data));
            });
        subscriptions_[topic] = subscription;
        image_interests_.add(topic, session->id());
        session->image_interest(topic, true);
      } else if (type == "microros_stm32h723_bridge/msg/JointCommand") {
        create_typed_subscription<microros_stm32h723_bridge::msg::JointCommand>(topic, readers, [](const auto &m) {
          return "{\"header\":" + header_json(m.header) +
                 ",\"sequence\":" + std::to_string(m.sequence) +
                 ",\"mode\":" + std::to_string(m.mode) +
                 ",\"mode_name\":" + json_quote(mode_name(m.mode)) +
                 ",\"position\":" + number_array(m.position) +
                 ",\"velocity\":" + number_array(m.velocity) +
                 ",\"kp\":" + number_array(m.kp) +
                 ",\"kd\":" + number_array(m.kd) +
                 ",\"effort\":" + number_array(m.effort) + "}";
        });

#ifdef EASY_DEBUG_HAS_MASKED_MIT
      } else if (type == "microros_stm32h723_bridge/msg/JointCommandMasked") {
        create_typed_subscription<microros_stm32h723_bridge::msg::JointCommandMasked>(topic, readers, [](const auto &m) {
          return "{\"header\":" + header_json(m.header) +
                 ",\"sequence\":" + std::to_string(m.sequence) +
                 ",\"active_joint_mask\":" + std::to_string(m.active_joint_mask) +
                 ",\"mode\":" + std::to_string(m.mode) +
                 ",\"mode_name\":" + json_quote(mode_name(m.mode)) +
                 ",\"position\":" + number_array(m.position) +
                 ",\"velocity\":" + number_array(m.velocity) +
                 ",\"kp\":" + number_array(m.kp) +
                 ",\"kd\":" + number_array(m.kd) +
                 ",\"effort\":" + number_array(m.effort) + "}";
        });

#endif
      } else if (type == "microros_stm32h723_bridge/msg/HardwareStatus") {
        create_typed_subscription<microros_stm32h723_bridge::msg::HardwareStatus>(topic, readers, [](const auto &m) {
          return "{\"header\":" + header_json(m.header) +
                 ",\"last_command_sequence\":" + std::to_string(m.last_command_sequence) +
                 ",\"mode\":" + std::to_string(m.mode) +
                 ",\"mode_name\":" + json_quote(mode_name(m.mode)) +
                 ",\"active_joint_mask\":" + std::to_string(m.active_joint_mask) +
                 ",\"active_joints\":" + active_joints_json(m.active_joint_mask) +
                 ",\"fault_code\":" + std::to_string(m.fault_code) + "}";
        });
      } else {
        try {
          constexpr const char *identifier = "rosidl_typesupport_introspection_cpp";
          auto library = rclcpp::get_typesupport_library(type, identifier);
          const auto *handle = rclcpp::get_typesupport_handle(type, identifier, *library);
          if (!handle || !handle->data) throw std::runtime_error("缺少消息字段描述");
          const auto *members = static_cast<const rosidl_typesupport_introspection_cpp::MessageMembers *>(handle->data);
          if (!members->init_function || !members->fini_function) {
            throw std::runtime_error("缺少消息构造或释放函数");
          }
          auto serialization_library = rclcpp::get_typesupport_library(type, "rosidl_typesupport_cpp");
          const auto *serialization_handle = rclcpp::get_typesupport_handle(
              type, "rosidl_typesupport_cpp", *serialization_library);
          if (!serialization_handle) throw std::runtime_error("缺少序列化类型支持");
          auto serializer = std::make_shared<rclcpp::SerializationBase>(serialization_handle);
          auto subscription = create_generic_subscription(
              topic, type, compatible_qos(topic),
              [this, topic, readers, library, serialization_library, members, serializer](
                  std::shared_ptr<rclcpp::SerializedMessage> serialized) {
                try {
                  void *storage = ::operator new(members->size_of_);
                  try {
                    members->init_function(storage, rosidl_runtime_cpp::MessageInitialization::ALL);
                  } catch (...) {
                    ::operator delete(storage);
                    throw;
                  }
                  const auto cleanup = [members](void *value) {
                    members->fini_function(value);
                    ::operator delete(value);
                  };
                  std::unique_ptr<void, decltype(cleanup)> message(storage, cleanup);
                  serializer->deserialize_message(serialized.get(), message.get());
                  publish_topic(topic, readers, "{\"op\":\"topic_message\",\"topic\":" + json_quote(topic) +
                            ",\"data\":" + easy_debug_bridge::message_to_json(message.get(), *members) + "}");
                } catch (const std::exception &error) {
                  RCLCPP_ERROR(get_logger(), "Topic %s 解码失败：%s", topic.c_str(), error.what());
                }
              });
          subscriptions_[topic] = subscription;
        } catch (const std::exception &error) {
          session->send(error_message(request_id, "无法加载消息类型 " + type + "：" + error.what()));
          return;
        }
      }
      if (type != "sensor_msgs/msg/Image") {
        readers->clients.emplace(session->id(), session);
        topic_readers_[topic] = readers;
      }
      subscription_types_[topic] = type;
    }
    session->send("{\"op\":\"subscribed\",\"request_id\":" + json_quote(request_id) +
                  ",\"topic\":" + json_quote(topic) + "}");
  }

  void send_resource(const std::shared_ptr<WebSocketSession> &session, const std::string &uri,
                     const std::string &request_id, const std::string &encoding) {
    if (encoding != "base64" && encoding != "binary") { session->send(error_message(request_id, "不支持的资源编码")); return; }
    constexpr const char *prefix = "package://";
    if (uri.rfind(prefix, 0) != 0) {
      session->send(error_message(request_id, "仅允许 package:// 资源"));
      return;
    }
    const std::string remainder = uri.substr(std::char_traits<char>::length(prefix));
    const auto slash = remainder.find('/');
    if (slash == std::string::npos) {
      session->send(error_message(request_id, "无效的 package URI"));
      return;
    }
    try {
      const auto root = std::filesystem::canonical(
          ament_index_cpp::get_package_share_directory(remainder.substr(0, slash)));
      const auto path = easy_debug_bridge::package_resource_path(
          root, std::filesystem::path(remainder.substr(slash + 1)));
      if (!path) {
        session->send(error_message(request_id, "资源路径越过 package 目录"));
        return;
      }
      if (!std::filesystem::is_regular_file(*path)) {
        session->send(error_message(request_id, "资源不存在或不是普通文件"));
        return;
      }
      std::ifstream file(*path, std::ios::binary);
      if (!file) {
        session->send(error_message(request_id, "资源文件无法读取"));
        return;
      }
      const auto size = std::filesystem::file_size(*path);
      if (size > 64 * 1024 * 1024) { session->send(error_message(request_id, "资源超过 64 MiB 上限")); return; }
      const std::string metadata = "{\"op\":\"resource\",\"request_id\":" + json_quote(request_id) +
          ",\"uri\":" + json_quote(uri) + ",\"mime\":" + json_quote(mime_for(*path));
      if (encoding == "binary") {
        session->stream_resource(file, metadata + ",\"data_length\":" + std::to_string(size) + "}", size);
      } else {
        std::vector<uint8_t> bytes(size);
        if (size && !file.read(reinterpret_cast<char *>(bytes.data()), static_cast<std::streamsize>(size))) {
          session->send(error_message(request_id, "资源文件读取不完整")); return;
        }
        session->send_direct(metadata + ",\"base64\":" + json_quote(easy_debug_bridge::base64_encode(bytes)) + "}");
      }
    } catch (const std::exception &error) {
      session->send(error_message(request_id, std::string("资源读取失败：") + error.what()));
    }
  }

  void publish_joint_command(const std::shared_ptr<WebSocketSession> &session,
                             const boost::property_tree::ptree &request,
                             const std::string &request_id, uint64_t generation) {
    const int mode_value = request.get<int>("mode", -1);
    const bool stopping = mode_value == 3;
    if (stopping) motor_stop_generation_.fetch_add(1);
    if (!stopping) {
      for (const auto *field : {"control_mode", "drive_mode", "pos_vel", "boot_id", "control_epoch", "lease_id", "source_id"})
        if (request.get_child_optional(field)) throw std::runtime_error("V1 JointCommand 只支持 MIT；POS_VEL 必须使用 V2 入口");
      motor_control_->require_mit();
    }
    const double velocity = stopping ? 0.0 : request.get<double>("velocity", 0.0);
    const double kp = stopping ? 0.0 : request.get<double>("kp", 0.0);
    const double kd = stopping ? 0.0 : request.get<double>("kd", 0.0);
    const double effort = stopping ? 0.0 : request.get<double>("effort", 0.0);
    const bool disable = mode_value == microros_stm32h723_bridge::msg::JointCommand::MODE_DISABLE;
    if ((position_motion_->busy() || visual_pick_->busy()) && !disable) { session->send(error_message(request_id, "MoveIt 点位运动正在执行，请先取消")); return; }
    if (disable) { motor_control_->stopping(); joint4_calibration_->disable(); gravity_id_disable(); visual_pick_->cancel(); position_motion_->disconnected(0); }

    easy_debug_bridge::CommandFields fields;
    fields.mode = mode_value;
    fields.position = 0.0;
    fields.velocity = velocity;
    fields.kp = kp;
    fields.kd = kd;
    fields.effort = effort;
    fields.confirmation = request.get<std::string>("confirmation", "");
    if (!disable) if (const auto position_node = request.get_child_optional("position")) {
      if (!position_node->empty()) {
        for (const auto &item : *position_node) {
          fields.positions.push_back(item.second.get_value<double>());
        }
      } else {
        fields.position = position_node->get_value<double>();
      }
    }
    if (!disable && request.get_child_optional("active_joint_mask")) {
      fields.mask_specified = true;
      fields.requested_joint_mask = request.get<uint32_t>("active_joint_mask", 0);
    }

    switch (easy_debug_bridge::validate_command(fields)) {
      case easy_debug_bridge::CommandValidation::InvalidMode:
        session->send(error_message(request_id, "无效的 JointCommand.mode")); return;
      case easy_debug_bridge::CommandValidation::NotArmed:
        session->send(error_message(request_id, "控制面板尚未解锁")); return;
      case easy_debug_bridge::CommandValidation::NonFinite:
        session->send(error_message(request_id, "控制指令包含非有限数值")); return;
      case easy_debug_bridge::CommandValidation::EffortLimit:
        session->send(error_message(request_id, "超过安全限幅：|effort|≤1")); return;
      case easy_debug_bridge::CommandValidation::EmptyJointMask:
        session->send(error_message(request_id, "未选择要控制的关节")); return;
      case easy_debug_bridge::CommandValidation::Ok:
        break;
    }
    const bool masked_route = !disable && motor_control_->mit_masked_route(
        easy_debug_bridge::requested_command_mask(fields),
#ifdef EASY_DEBUG_HAS_MASKED_MIT
        true
#else
        false
#endif
    );
    size_t subscribers = command_publisher_->get_subscription_count();
#ifdef EASY_DEBUG_HAS_MASKED_MIT
    if (masked_route) subscribers = masked_command_publisher_->get_subscription_count();
#endif
    if (subscribers == 0) {
      session->send(error_message(request_id, "STM32 command subscriber 不可用"));
      return;
    }

    microros_stm32h723_bridge::msg::JointCommand command;
    std::vector<uint32_t> sequences;
    uint32_t effective_mask = 0;
    {
      std::lock_guard<std::mutex> lock(control_mutex_);
      const auto now_steady = std::chrono::steady_clock::now();
      if (!disable) {
        if (generation != motor_stop_generation_.load()) throw std::runtime_error("较早的 Motor 请求已被 DISABLE 撤销");
        if (!have_status_ || !have_joint_state_) {
          throw std::runtime_error("尚未收到 STM32 status 或 joint feedback");
        }
        const auto status_age = std::chrono::duration_cast<std::chrono::milliseconds>(
            now_steady - status_received_at_).count();
        const auto joint_age = std::chrono::duration_cast<std::chrono::milliseconds>(
            now_steady - joint_received_at_).count();
        if (status_age > 1000 || joint_age > 1000) {
          throw std::runtime_error("STM32 status 或 joint feedback 已过期");
        }
        const uint32_t requested = easy_debug_bridge::requested_command_mask(fields);
        effective_mask = easy_debug_bridge::resolve_command_mask(
            requested, latest_status_.active_joint_mask);
        if (effective_mask == 0) {
          throw std::runtime_error("所选关节未全部处于固件 active_joint_mask");
        }
      }
      sequences = easy_debug_bridge::allocate_sequences(sequence_, disable ? 3U : 1U);
      command.sequence = sequences.front();

      command.header.stamp = now();
      command.header.frame_id = "base_link";
      command.mode = static_cast<uint8_t>(mode_value);
      command.position.fill(0.0F);
      command.velocity.fill(0.0F);
      command.kp.fill(0.0F);
      command.kd.fill(0.0F);
      command.effort.fill(0.0F);
      if (!disable) {
        const size_t joint_count = command.position.size();
        std::vector<double> positions(joint_count, 0.0);
        std::vector<double> velocities(joint_count, 0.0);
        std::vector<double> kps(joint_count, 0.0);
        std::vector<double> kds(joint_count, 0.0);
        std::vector<double> efforts(joint_count, 0.0);
        easy_debug_bridge::fill_joint_command_channels(
            effective_mask, fields, joint_count,
            positions.data(), velocities.data(), kps.data(), kds.data(), efforts.data());
        for (size_t index = 0; index < joint_count; ++index) {
          command.position[index] = static_cast<float>(positions[index]);
          command.velocity[index] = static_cast<float>(velocities[index]);
          command.kp[index] = static_cast<float>(kps[index]);
          command.kd[index] = static_cast<float>(kds[index]);
          command.effort[index] = static_cast<float>(efforts[index]);
        }
      }
      for (const uint32_t sequence : sequences) {
        command.sequence = sequence;
        command.header.stamp = now();
#ifdef EASY_DEBUG_HAS_MASKED_MIT
        if (masked_route) {
          microros_stm32h723_bridge::msg::JointCommandMasked masked;
          masked.header = command.header; masked.sequence = command.sequence; masked.mode = command.mode;
          masked.active_joint_mask = effective_mask;
          masked.position = command.position; masked.velocity = command.velocity;
          masked.kp = command.kp; masked.kd = command.kd; masked.effort = command.effort;
          masked_command_publisher_->publish(masked);
        } else
#endif
        command_publisher_->publish(command);
      }
    } // Allocation and publication share the short DISABLE critical section.
    if (disable) motor_control_->disabled_published(command.sequence);
    session->send("{\"op\":\"joint_command_ack\",\"request_id\":" + json_quote(request_id) +
                  ",\"sequence\":" + std::to_string(command.sequence) +
                  ",\"mode\":" + std::to_string(command.mode) + "}");
  }

  easy_debug_bridge::Joint4Calibration::Safety joint4_safety() {
    using Clock=std::chrono::steady_clock;
    easy_debug_bridge::Joint4Calibration::Safety result;
    const auto sync=clock_snapshot();const auto at=Clock::now();
    std::lock_guard<std::mutex> lock(control_mutex_);
    auto &o=result.observation;o.ros_now=now().nanoseconds();o.clock_generation=sync.generation;
    o.joint_stamp=int64_t(latest_joint_state_.header.stamp.sec)*1000000000LL+latest_joint_state_.header.stamp.nanosec;
    o.hardware_stamp=int64_t(latest_status_.header.stamp.sec)*1000000000LL+latest_status_.header.stamp.nanosec;
    o.mode=latest_status_.mode;o.sequence=latest_status_.last_command_sequence;
    const auto source_fresh=[&](int64_t stamp) {return stamp>0&&stamp<=o.ros_now+50000000LL&&o.ros_now-stamp<1000000000LL;};
    // Joint4 needs positions and velocities, not effort fields in JointState.
    o.fresh=have_status_&&sync.healthy()&&latest_status_.header.stamp.sec>0&&latest_status_.header.stamp.nanosec<1000000000u&&
      latest_joint_state_.header.stamp.sec>0&&latest_joint_state_.header.stamp.nanosec<1000000000u&&at-status_received_at_<std::chrono::milliseconds(500)&&
      at-joint_received_at_<std::chrono::milliseconds(500)&&source_fresh(o.joint_stamp)&&source_fresh(o.hardware_stamp);
    o.stopped=true;
    for(int joint=1;joint<=6;++joint) {
      const auto &names=latest_joint_state_.name;const auto name="joint"+std::to_string(joint);
      const auto found=std::find(names.begin(),names.end(),name);const auto index=static_cast<size_t>(std::distance(names.begin(),found));
      const bool valid=found!=names.end()&&std::count(names.begin(),names.end(),name)==1&&
        index<latest_joint_state_.position.size()&&index<latest_joint_state_.velocity.size()&&
        std::isfinite(latest_joint_state_.position[index])&&std::isfinite(latest_joint_state_.velocity[index]);
      o.fresh=o.fresh&&valid;o.stopped=o.stopped&&valid&&(valid?std::abs(latest_joint_state_.velocity[index])<=.02:false);
    }
    result.tracking=latest_status_.mode==microros_stm32h723_bridge::msg::HardwareStatus::MODE_TRACK;
    result.healthy=latest_status_.fault_code==0&&(latest_status_.active_joint_mask&0x3f)==0x3f;
    return result;
  }

  uint32_t publish_task_disable() {
    motor_stop_generation_.fetch_add(1);
    if (!command_publisher_->get_subscription_count()) throw std::runtime_error("DISABLE 订阅不可用，仍保留轨迹占用");
    microros_stm32h723_bridge::msg::JointCommand command;
    command.mode=3;command.position.fill(0);command.velocity.fill(0);
    command.kp.fill(0);command.kd.fill(0);command.effort.fill(0);
    std::lock_guard<std::mutex> control(control_mutex_);
    const auto sequences=easy_debug_bridge::allocate_sequences(sequence_,3);
    for (const auto value:sequences) {command.sequence=value;command.header.stamp=now();command_publisher_->publish(command);}
    return sequences.back();
  }

  static std::string float_array_json(const std::vector<float> &values) {
    std::ostringstream out;
    out << '[';
    for (size_t i = 0; i < values.size(); ++i) {
      if (i) out << ',';
      if (std::isfinite(values[i])) out << values[i];
      else out << "null";
    }
    out << ']';
    return out.str();
  }

  static std::string string_array_json(const std::vector<std::string> &values) {
    std::ostringstream out;
    out << '[';
    for (size_t i = 0; i < values.size(); ++i) {
      if (i) out << ',';
      out << json_quote(values[i]);
    }
    out << ']';
    return out.str();
  }

#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
  using GravityIdentification = microros_stm32h723_bridge::action::GravityIdentification;
  using GoalHandleGravityId = rclcpp_action::ClientGoalHandle<GravityIdentification>;

  void ensure_gravity_id_client() {
    if (!gravity_id_client_) {
      gravity_id_client_ = rclcpp_action::create_client<GravityIdentification>(
          this, "/StartGravityID");
      managed_gravity_client_ = rclcpp_action::create_client<GravityIdentification>(
          this, "/gravity_identification_controller/identify");
      managed_gravity_lease_ = create_publisher<action_msgs::msg::GoalInfo>(
          "/gravity_identification_controller/lease", rclcpp::QoS(1));
    }
  }
#endif

  bool managed_gravity_supported() const {
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && __has_include(<microros_stm32h723_bridge/managed_gravity.hpp>)
    return wide_identification_supported() && controller_registry_->supported() &&
      command_topic_ == "/stm32/joint_commands" && status_topic_ == "/stm32/status" &&
      joint_state_topic_ == "/stm32/joint_states";
#else
    return false;
#endif
  }

  bool gravity_table_supported() const {
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && __has_include(<microros_stm32h723_bridge/gravity_table.hpp>)
    return !runtime_mode_;
#else
    return false;
#endif
  }

  bool gravity_profiles_supported() const {
#if __has_include(<microros_stm32h723_bridge/gravity_profiles.hpp>)
    return managed_gravity_supported();
#else
    return false;
#endif
  }

  bool wide_identification_supported() const {
#ifdef EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
    return !runtime_mode_ && position_motion_->trajectory_supported() &&
           easy_debug_bridge::has_wide_identification;
#else
    return false;
#endif
  }

  static std::string gravity_rejected_json(const std::string &id, const std::string &message) {
    return "{\"op\":\"gravity_id_result\",\"command_id\":"+json_quote(id)+",\"terminal\":true,\"task_phase\":\"failed\",\"success\":false,\"message\":"+json_quote(message)+"}";
  }
  bool gravity_id_busy() {
    std::lock_guard<std::mutex> lock(gravity_id_mutex_); return gravity_task_.busy();
  }
  void gravity_id_disable() {
    std::lock_guard<std::mutex> lock(gravity_id_mutex_); gravity_task_.disable();
  }
  void gravity_id_disconnect(uint64_t owner) {
    std::lock_guard<std::mutex> lock(gravity_id_mutex_); gravity_task_.lost(owner);
  }
  void gravity_id_send_status(const std::shared_ptr<WebSocketSession> &session,
                              const boost::property_tree::ptree &request,
                              const std::string &request_id) {
    const auto op=request.get<std::string>("op","");
    const auto id=request.get<std::string>("command_id","");
    if (op!="gravity_id_status" && !easy_debug_bridge::valid_motion_command_id(id))
      throw std::runtime_error("重力辨识 command_id 无效");
    std::lock_guard<std::mutex> lock(gravity_id_mutex_);
    if (op=="gravity_id_heartbeat") {
      const bool renewed=gravity_task_.renew(session->id(),id,std::chrono::steady_clock::now());
      session->send("{\"op\":\"gravity_id_heartbeat_ack\",\"request_id\":"+json_quote(request_id)+",\"command_id\":"+json_quote(id)+",\"renewed\":"+(renewed?"true":"false")+"}");
      return;
    }
    const auto &active=gravity_task_.active();
    const bool current=active && (id.empty() || active->id==id);
    const auto phase=gravity_task_.terminal(id);
    const std::string selected=current?active->id:id;
    session->send("{\"op\":"+json_quote(op)+",\"request_id\":"+json_quote(request_id)+",\"command_id\":"+json_quote(selected)+
      ",\"known\":"+(current || phase?"true":"false")+",\"terminal\":"+(phase?"true":"false")+
      ",\"busy\":"+(current?"true":"false")+",\"status\":"+json_quote(current?active->phase:phase.value_or("unknown"))+
      ",\"result\":"+(phase?gravity_task_.retained(id):"null")+"}");
  }
  void gravity_id_cancel(const std::shared_ptr<WebSocketSession> &session,
                         const boost::property_tree::ptree &request,
                         const std::string &request_id) {
    const auto id=request.get<std::string>("command_id","");
    if (!easy_debug_bridge::valid_motion_command_id(id)) throw std::runtime_error("取消重力辨识需指定 command_id");
    std::lock_guard<std::mutex> lock(gravity_id_mutex_);
    const bool accepted=gravity_task_.cancel(id);
    session->send("{\"op\":\"gravity_id_cancel_ack\",\"request_id\":"+json_quote(request_id)+",\"command_id\":"+json_quote(id)+",\"accepted\":"+(accepted?"true":"false")+"}");
  }
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
  void gravity_id_tick() {
    if (!gravity_id_busy()) return;
    using Clock=std::chrono::steady_clock;
    const auto at=Clock::now();
    int64_t status_stamp=0,joint_stamp=0;
    uint8_t mode=0;uint32_t sequence=0;
    bool stopped=false, healthy_track=false;
    {
      std::lock_guard<std::mutex> lock(control_mutex_);
      const auto stamp=[](const auto &s){return static_cast<int64_t>(s.sec)*1000000000LL+s.nanosec;};
      status_stamp=stamp(latest_status_.header.stamp);joint_stamp=stamp(latest_joint_state_.header.stamp);
      mode=latest_status_.mode;sequence=latest_status_.last_command_sequence;
      const auto ros_now=now().nanoseconds();
      healthy_track=mode==1 && latest_status_.fault_code==0 && latest_status_.active_joint_mask==127;
      stopped=have_status_ && have_joint_state_ && (mode==0 || mode==3 || healthy_track) &&
        at-status_received_at_<std::chrono::milliseconds(500) && at-joint_received_at_<std::chrono::milliseconds(500) &&
        status_stamp>0 && joint_stamp>0 && ros_now>=status_stamp && ros_now-status_stamp<1000000000LL &&
        ros_now>=joint_stamp && ros_now-joint_stamp<1000000000LL;
      for (int joint=1;joint<=6;++joint) {
        const auto &names=latest_joint_state_.name;
        const auto name="joint"+std::to_string(joint);
        const auto found=std::find(names.begin(),names.end(),name);
        const auto index=static_cast<size_t>(std::distance(names.begin(),found));
        stopped=stopped && found!=names.end() && std::count(names.begin(),names.end(),name)==1 &&
          index<latest_joint_state_.position.size() && index<latest_joint_state_.velocity.size() &&
          std::isfinite(latest_joint_state_.position[index]) && std::isfinite(latest_joint_state_.velocity[index]) &&
          std::abs(latest_joint_state_.velocity[index])<=0.02;
      }
    }
    const auto drive = trajectory_drive_->snapshot();
    const auto controllers = controller_registry_->snapshot();
    std::shared_ptr<GoalHandleGravityId> handle;
    auto client=gravity_id_client_;
    std::optional<easy_debug_bridge::GravityTaskCore::Task> done;
    {
      std::lock_guard<std::mutex> lock(gravity_id_mutex_);
      const auto &task=gravity_task_.active();
      if (task && task->managed) client=managed_gravity_client_;
      const bool same_drive = task && task->managed && drive.identity()==task->drive_identity &&
        drive.drive.verified_gravity(drive.firmware, drive.at, drive.controllers_fresh,
                                    drive.effort_active, task->profile) &&
        easy_debug_bridge::gravity_id_group(controllers, task->profile==7 || task->profile==8);
      if (healthy_track) {
        const bool frozen = task && task->managed && drive.identity() == task->drive_identity &&
          drive.drive.verified_gravity_table_hold(drive.firmware, drive.at, drive.controllers_fresh,
                                                 drive.effort_active, task->profile) &&
          easy_debug_bridge::gravity_id_group(controllers, true);
        stopped = stopped && (same_drive || frozen);
      }
      done=gravity_task_.observe_stop(at,status_stamp,joint_stamp,stopped,mode,sequence);
      // A canceled orchestrator briefly publishes HOLD after its Action result.
      // Reassert an explicitly requested DISABLE after that interval, then
      // require firmware confirmation of the newly allocated sequence.
      if (gravity_task_.disable_due(at) && command_publisher_->get_subscription_count()>0) {
        microros_stm32h723_bridge::msg::JointCommand command;
        command.mode=3;command.position.fill(0);command.velocity.fill(0);
        command.kp.fill(0);command.kd.fill(0);command.effort.fill(0);
        std::vector<uint32_t> sequences;
        {std::lock_guard<std::mutex> control(control_mutex_);sequences=easy_debug_bridge::allocate_sequences(sequence_,3);}
        for (auto value:sequences) {command.sequence=value;command.header.stamp=now();command_publisher_->publish(command);}
        gravity_task_.disabled_sent(sequences.back(),at);
      }
      if (gravity_task_.cancel_due(at)) handle=gravity_id_goal_handle_;
      // Losing the confirmed controller, mode, boot or lease cannot authorize
      // another segment. The Action also expires its lease independently.
      if (same_drive && gravity_task_.send_managed_lease(at) && gravity_id_goal_handle_) {
        action_msgs::msg::GoalInfo lease;
        lease.goal_id.uuid=gravity_id_goal_handle_->get_goal_id();
        lease.stamp=now();
        managed_gravity_lease_->publish(lease);
      }
    }
    if (done) broadcast(done->result_json);
    if (handle) {
      try { client->async_cancel_goal(handle); }
      catch (const std::exception &error) {RCLCPP_WARN(get_logger(),"Gravity cancel pending: %s",error.what());}
    }
  }
#endif

  void gravity_id_send_goal(const std::shared_ptr<WebSocketSession> &session,
                            const boost::property_tree::ptree &request,
                            const std::string &request_id) {
    const auto drive = trajectory_drive_->snapshot();
    if (!gravity_table_supported())
      throw std::runtime_error("未核验桌面净空检查 V2，禁止自动重力辨识，请更新控制栈和 Bridge");
    const auto fields = easy_debug_bridge::parse_gravity_id_goal(
      request, wide_identification_supported(), managed_gravity_supported(), gravity_profiles_supported(),
      drive.drive.have ? drive.drive.runtime.gravity_identity() : "");
    if (position_motion_->busy() || visual_pick_->busy()) { session->send(error_message(request_id, "MoveIt 点位运动正在执行，请先取消")); return; }
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
    const auto id=request.get<std::string>("command_id","");
    const bool managed = fields.mode>=4 && fields.mode<=8;
    const bool pos_vel = fields.mode==7 || fields.mode==8;
    const auto controllers = controller_registry_->snapshot();
    if (managed) {
      if (!drive.drive.verified_gravity(drive.firmware, drive.at, drive.controllers_fresh,
                                       drive.effort_active, fields.mode) ||
          !easy_debug_bridge::gravity_id_group(controllers, pos_vel) ||
          !count_subscribers(command_topic_ + (pos_vel ? "_v2" : "_masked")) ||
          !command_publisher_->get_subscription_count()) {
        throw std::runtime_error(std::string("请先在控制模式启动重力辨识 · ") +
          (pos_vel ? "POS_VEL" : "MIT") + "，并核验七轴、驱动身份、专用控制器和命令订阅");
      }
      if (pos_vel && fields.max_velocity_rad_s > drive.drive.runtime.speed)
        throw std::runtime_error("换姿速度超过当前 POS_VEL 电机速度上限，请降低换姿速度");
    } else if (easy_debug_bridge::gravity_id_group(controllers) ||
               easy_debug_bridge::gravity_id_group(controllers, true) ||
               (drive.drive.have && drive.drive.runtime.managed && drive.drive.runtime.active)) {
      throw std::runtime_error("受管会话禁止调用旧的 /StartGravityID，请使用当前重力辨识模式");
    }
    // POS_VEL admission above uses MotorControl::snapshot(), which also
    // invalidates pending operations, manual streams and the stop barrier.
    if (!pos_vel) motor_control_->require_mit();
    const auto client=managed ? managed_gravity_client_ : gravity_id_client_;
    {
      std::lock_guard<std::mutex> lock(gravity_id_mutex_);
      gravity_task_.start(session->id(),id,std::chrono::steady_clock::now(),
                          managed ? drive.identity() : "", fields.mode);
    }
    if (!client->wait_for_action_server(std::chrono::milliseconds(500))) {
      {std::lock_guard<std::mutex> lock(gravity_id_mutex_);gravity_task_.rejected(id,gravity_rejected_json(id,"Action server unavailable"));}
      session->send(error_message(request_id, managed ?
        "重力辨识 Controller 的 Action 不可用，请核验控制模式" : "GravityIdentification action 服务器 /StartGravityID 不可用"));
      return;
    }
    using GravityIdentification = microros_stm32h723_bridge::action::GravityIdentification;
    auto goal = GravityIdentification::Goal();
    goal.joint_mask = easy_debug_bridge::gravity_id_effective_mask(fields.joint_mask);
    // Old standalone nodes ignore arbitrary selectors in mode 0. Use an
    // unknown wire mode so they reject even the ordinary small-range task.
    goal.mode = managed ? fields.mode : 9;
    goal.pose_set_id = fields.pose_set_id;
    if (!managed) {
      goal.pose_set_id.insert(goal.pose_set_id.begin(), {"TABLE_Z0_V2", std::to_string(fields.mode)});
    }
    goal.settle_time_s = static_cast<float>(fields.settle_time_s);
    goal.capture_window_s = static_cast<float>(fields.capture_window_s);
    goal.write_yaml = fields.write_yaml;
    goal.hot_reload = fields.hot_reload;
    goal.output_yaml_path = fields.output_yaml_path;
    goal.max_effort_nm = static_cast<float>(fields.max_effort_nm);
    goal.max_velocity_rad_s = static_cast<float>(fields.max_velocity_rad_s);
    goal.command_timeout_ms = static_cast<float>(fields.command_timeout_ms);
    goal.lock_gripper = fields.lock_gripper;

    auto options = rclcpp_action::Client<GravityIdentification>::SendGoalOptions();
    options.goal_response_callback =
        [this, session, request_id, id, managed](std::shared_ptr<GoalHandleGravityId> handle) {
          if (!handle) {
            const auto event=gravity_rejected_json(id,"GravityIdentification goal 被拒绝");
            {std::lock_guard<std::mutex> lock(gravity_id_mutex_);gravity_task_.rejected(id,event);}
            session->send(error_message(request_id,"GravityIdentification goal 被拒绝"));broadcast(event);return;
          }
          {
            std::lock_guard<std::mutex> lock(gravity_id_mutex_);
            if (!gravity_task_.matches(id)) {
              (managed ? managed_gravity_client_ : gravity_id_client_)->async_cancel_goal(handle);
              return;
            }
            gravity_id_goal_handle_=handle;gravity_task_.accepted(id);
            gravity_id_last_feedback_at_={};
          }
          session->send("{\"op\":\"gravity_id_send_goal_ack\",\"request_id\":"+json_quote(request_id)+",\"command_id\":"+json_quote(id)+",\"accepted\":true}");
        };
    options.feedback_callback =
        [this, id](GoalHandleGravityId::SharedPtr,
               const std::shared_ptr<const GravityIdentification::Feedback> feedback) {
          const auto now = std::chrono::steady_clock::now();
          {
            std::lock_guard<std::mutex> lock(gravity_id_mutex_);
            if (!gravity_task_.matches(id) || gravity_task_.active()->result_received) return;
            if (gravity_id_last_feedback_at_.time_since_epoch().count() != 0) {
              const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                  now - gravity_id_last_feedback_at_).count();
              if (elapsed < 100) return;  // throttle ≤10 Hz
            }
            gravity_id_last_feedback_at_ = now;
          }
          std::ostringstream out;
          out << "{\"op\":\"gravity_id_feedback\",\"command_id\":" << json_quote(id)
              << ",\"phase\":" << static_cast<int>(feedback->phase)
              << ",\"pose_index\":" << feedback->pose_index
              << ",\"pose_count\":" << feedback->pose_count
              << ",\"active_joint_mask\":" << feedback->active_joint_mask
              << ",\"residual_nm\":" << float_array_json(feedback->residual_nm)
              << ",\"measured_effort_nm\":" << float_array_json(feedback->measured_effort_nm)
              << ",\"model_effort_nm\":" << float_array_json(feedback->model_effort_nm)
              << ",\"rmse_running\":" << feedback->rmse_running
              << ",\"fault_code\":" << feedback->fault_code
              << ",\"message\":" << json_quote(feedback->message) << '}';
          broadcast(out.str());
        };
    options.result_callback =
        [this, id, profile=fields.mode](const GoalHandleGravityId::WrappedResult &result) {
          if (result.code!=rclcpp_action::ResultCode::SUCCEEDED && result.code!=rclcpp_action::ResultCode::ABORTED && result.code!=rclcpp_action::ResultCode::CANCELED) {
            std::lock_guard<std::mutex> lock(gravity_id_mutex_);gravity_task_.cancel(id);return;
          }
          int64_t status_stamp=0,joint_stamp=0;
          {
            std::lock_guard<std::mutex> lock(control_mutex_);
            status_stamp=static_cast<int64_t>(latest_status_.header.stamp.sec)*1000000000LL+latest_status_.header.stamp.nanosec;
            joint_stamp=static_cast<int64_t>(latest_joint_state_.header.stamp.sec)*1000000000LL+latest_joint_state_.header.stamp.nanosec;
          }
          const bool success = result.code == rclcpp_action::ResultCode::SUCCEEDED &&
                               result.result && result.result->success;
          std::ostringstream out;
          const std::string phase=success?"succeeded":result.code==rclcpp_action::ResultCode::CANCELED?"canceled":"failed";
          out << "{\"op\":\"gravity_id_result\",\"terminal\":true,\"command_id\":" << json_quote(id)
              << ",\"gravity_profile\":" << unsigned(profile)
              << ",\"task_phase\":" << json_quote(phase)
              << ",\"success\":" << (success ? "true" : "false")
              << ",\"code\":" << static_cast<int>(result.code);
          if (result.result) {
            out << ",\"fault_code\":" << result.result->fault_code
                << ",\"gravity_scales\":" << float_array_json(result.result->gravity_scales)
                << ",\"torque_biases_nm\":" << float_array_json(result.result->torque_biases_nm)
                << ",\"rmse_per_joint\":" << float_array_json(result.result->rmse_per_joint)
                << ",\"rmse_total\":" << result.result->rmse_total
                << ",\"yaml_path\":" << json_quote(result.result->yaml_path)
                << ",\"message\":" << json_quote(result.result->message);
          } else {
            out << ",\"fault_code\":0,\"gravity_scales\":[],\"torque_biases_nm\":[],"
                   "\"rmse_per_joint\":[],\"rmse_total\":0,\"yaml_path\":\"\","
                   "\"message\":" << json_quote("GravityIdentification 无 result 载荷");
          }
          out << '}';
          {
            std::lock_guard<std::mutex> lock(gravity_id_mutex_);
            if (!gravity_task_.matches(id)) return;
            gravity_id_goal_handle_.reset();
            const auto payload=out.str();
            gravity_task_.result(id,payload.size()>256*1024?"failed":phase,
              payload.size()>256*1024?gravity_rejected_json(id,"Action 结果过大；仅保留停止确认"):payload,
              std::chrono::steady_clock::now(),status_stamp,joint_stamp);
          }
          broadcast("{\"op\":\"gravity_id_status\",\"command_id\":"+json_quote(id)+",\"status\":\"awaiting_stop\",\"terminal\":false,\"busy\":true}");
        };
    try {client->async_send_goal(goal, options);}
    catch (const std::exception &error) {
      {std::lock_guard<std::mutex> lock(gravity_id_mutex_);gravity_task_.cancel(id);}
      // An async send exception is not proof that the ROS goal was rejected.
      session->send("{\"op\":\"gravity_id_pending\",\"request_id\":"+json_quote(request_id)+",\"command_id\":"+json_quote(id)+",\"message\":"+json_quote(std::string("Goal 发布结果未知，保持占用并请求取消：")+error.what())+"}");
    }

#else
    session->send(error_message(
        request_id,
        "GravityIdentification action 未编译进 Bridge（Jetson 需 stack PR #23 的 "
        "microros_stm32h723_bridge，并重新 colcon build easy_debug_bridge）"));
#endif
  }


  struct RgbdSource;
  struct RgbdSession {
    struct Pair {
      sensor_msgs::msg::Image::SharedPtr rgb, depth;
      sensor_msgs::msg::CameraInfo::SharedPtr info;
      std::chrono::steady_clock::time_point claimed;
#ifdef REBOTARM_RUNTIME
      easy_debug_bridge::RuntimeObjects::Array::ConstSharedPtr objects;
      uint64_t object_epoch{};
#endif
    };
    uint64_t client_id = 0;
    std::string rgb_topic;
    std::string depth_topic;
    std::string camera_info_topic;
    std::string target_frame{"base_link"};
    std::string subscription_id;
    uint32_t max_width = 320;
    uint32_t max_height = 240;
    double max_fps = 30.0;
    bool detect_objects = false;
    bool paced_preview = false;
    bool rgb_fallback = false;
    // Observation only. Never read by point cloud, tracking or pick logic.
    sensor_msgs::msg::Image::ConstSharedPtr latest_preview_rgb;
    int64_t last_preview_stamp = 0;
    std::chrono::steady_clock::time_point last_rgb_only{};
    std::chrono::steady_clock::time_point skew_wait{};
#ifdef REBOTARM_RUNTIME
    std::optional<easy_debug_bridge::RuntimeObjects> observations;
#endif
    easy_debug_bridge::ObjectConfig object_config;
    std::unique_ptr<easy_debug_bridge::ObjectWorker> detector;
    easy_debug_bridge::ClusterBackend last_backend = easy_debug_bridge::ClusterBackend::None;
    easy_debug_bridge::ObjectTracker object_tracker;
    uint64_t object_frame_seq = 0;
    easy_debug_bridge::RgbTargetTracker target_tracker;
    easy_debug_bridge::RgbTargetFrame pick_rgb_frame;
    sensor_msgs::msg::Image::SharedPtr tracking_rgb, tracking_depth;
    std::deque<sensor_msgs::msg::Image::SharedPtr> tracking_depth_history;
    // Worker-owned capture snapshot: retry this exact frame while TF catches up.
    // Replacing it with every newest RGB frame can starve exact-time lookup.
    std::optional<Pair> tracking_pending;
    std::string tracking_pending_target;
    std::string reported_uncertain_target;
    std::chrono::steady_clock::time_point tracking_sent{}, tracking_processed{}, tracking_logged{};
    std::string tracking_log_mode, tracking_wait_reason;
    double tracking_tf_wait_ms=0, tracking_depth_wait_ms=0, tracking_process_ms=0;
    int64_t tracking_consumed=0;
    std::vector<easy_debug_bridge::ObjectBox> pick_boxes;
    std::string pick_source_frame;
    easy_debug_bridge::TcpPose pick_transform;
    int64_t pick_rgb_stamp=0, pick_depth_stamp=0, pick_tf_stamp=0;
    int64_t pick_stamp=0;
    uint64_t pick_generation=0, pick_sequence=0;
    int64_t stamp_tolerance_ns = 50000000;
    // Only live/retired sessions own the source. Final ownership is released
    // by the RX thread outside spin_some after this session's worker is joined.
    std::shared_ptr<RgbdSource> source;
    std::deque<sensor_msgs::msg::Image::SharedPtr> rgb_queue, depth_queue;
    sensor_msgs::msg::CameraInfo::SharedPtr latest_info;
    std::optional<Pair> pending;
    std::condition_variable images_received;
    uint64_t rgb_revision = 0, depth_revision = 0;
    int64_t consumed_rgb{0}, consumed_depth{0};
    std::chrono::steady_clock::time_point started{std::chrono::steady_clock::now()};
    std::string last_error;
    bool last_error_immediate{false};
    std::chrono::steady_clock::time_point last_error_at{};
    uint64_t clock_generation{UINT64_MAX};
    std::atomic<bool> active{true};
    std::mutex publish_mutex;
    std::thread worker, tracking_worker;
    std::chrono::steady_clock::time_point last_claim{};
    std::chrono::steady_clock::time_point last_valid_pair{};
    std::mutex mutex;
  };

  struct RgbdSource {
#ifdef REBOTARM_RUNTIME
    rclcpp::Subscription<easy_debug_bridge::RuntimeObjects::Array>::SharedPtr object_sub;
#endif
    rclcpp::Subscription<sensor_msgs::msg::Image>::SharedPtr rgb_sub, depth_sub;
    rclcpp::Subscription<sensor_msgs::msg::CameraInfo>::SharedPtr info_sub;
    // Accessed only by the private RX executor/thread, including attach jobs.
    std::vector<std::weak_ptr<RgbdSession>> interests;
  };
  using RgbdSourceKey = std::array<std::string, 3>;

  void prune_rgbd_sources() {
    // RX-thread only. Weak map entries must never keep abandoned readers alive.
    for (auto it = rgbd_sources_.begin(); it != rgbd_sources_.end();) {
      if (it->second.expired()) it = rgbd_sources_.erase(it);
      else ++it;
    }
  }

  template<typename Callback>
  void for_rgbd_interests(const std::shared_ptr<RgbdSource> &source, Callback callback) {
    // Receive callbacks and subscription jobs share one RX thread. Each session
    // retains independent matching queues, limits, pending TF work and output.
    for (auto it = source->interests.begin(); it != source->interests.end();) {
      const auto session = it->lock();
      if (!session || !session->active.load()) it = source->interests.erase(it);
      else { callback(session); ++it; }
    }
  }

  void attach_rgbd_source(const std::shared_ptr<RgbdSession> &session,
                          const rclcpp::QoS &rgb_qos, const rclcpp::QoS &depth_qos,
                          const rclcpp::QoS &info_qos) {
    // Called exclusively from an RX job outside spin_some, so partially created
    // subscriptions also unwind on the RX thread if any creation fails.
    if (!session->active.load()) return;
    prune_rgbd_sources();
    const RgbdSourceKey key{session->rgb_topic, session->depth_topic, session->camera_info_topic};
    std::shared_ptr<RgbdSource> source;
    if (const auto found = rgbd_sources_.find(key); found != rgbd_sources_.end()) source = found->second.lock();
    if (!source) {
      source = std::make_shared<RgbdSource>();
      const std::weak_ptr<RgbdSource> weak_source = source;
      rclcpp::SubscriptionOptions options;
      options.callback_group = rgbd_receive_group_;
      source->rgb_sub = rgbd_receiver_node_->create_subscription<sensor_msgs::msg::Image>(
          key[0], rgb_qos, [this, weak_source](sensor_msgs::msg::Image::SharedPtr message) {
            if (const auto current = weak_source.lock())
              for_rgbd_interests(current, [this, &message](const auto &target) { on_rgbd_image(target, message, true); });
          }, options);
      source->depth_sub = rgbd_receiver_node_->create_subscription<sensor_msgs::msg::Image>(
          key[1], depth_qos, [this, weak_source](sensor_msgs::msg::Image::SharedPtr message) {
            if (const auto current = weak_source.lock())
              for_rgbd_interests(current, [this, &message](const auto &target) { on_rgbd_image(target, message, false); });
          }, options);
      source->info_sub = rgbd_receiver_node_->create_subscription<sensor_msgs::msg::CameraInfo>(
          key[2], info_qos, [this, weak_source](sensor_msgs::msg::CameraInfo::SharedPtr message) {
            if (const auto current = weak_source.lock())
              for_rgbd_interests(current, [&message](const auto &target) {
                std::lock_guard<std::mutex> lock(target->mutex);
                if (target->active.load()) target->latest_info = message;
#ifdef REBOTARM_RUNTIME
                if (target->observations) target->observations->camera_info(message);
#endif
              });
          }, options);
      rgbd_sources_[key] = source;
    }
#ifdef REBOTARM_RUNTIME
    if (session->observations && !source->object_sub) {
      using Array = easy_debug_bridge::RuntimeObjects::Array;
      const std::weak_ptr<RgbdSource> weak_source = source;
      rclcpp::SubscriptionOptions options;
      options.callback_group = rgbd_receive_group_;
      source->object_sub = rgbd_receiver_node_->create_subscription<Array>(
          "/rebotarm/perception/objects", rclcpp::QoS(1).reliable().durability_volatile(),
          [this, weak_source](Array::ConstSharedPtr message) {
            if (const auto current = weak_source.lock())
              for_rgbd_interests(current, [&message](const auto &target) {
                std::lock_guard<std::mutex> lock(target->mutex);
                if (!target->active.load() || !target->observations) return;
                target->observations->observe(message);
                ++target->rgb_revision;
                ++target->depth_revision;
                target->images_received.notify_one();
              });
          }, options);
    }
#endif
    for_rgbd_interests(source, [](const auto &) {}); // Prune retired interests before registration.
    session->source = source;
    source->interests.push_back(session);
  }

  void clear_rgbd_session(uint64_t client) {
    std::shared_ptr<RgbdSession> previous;
    {
      std::lock_guard<std::mutex> lock(rgbd_mutex_);
      const auto it = rgbd_sessions_.find(client);
      if (it != rgbd_sessions_.end()) { previous = it->second; rgbd_sessions_.erase(it); }
    }
    if (previous) {
      previous->active.store(false);
      previous->images_received.notify_one();
      if (previous->worker.joinable()) previous->worker.join();
      previous->detector.reset();
      if (previous->tracking_worker.joinable()) previous->tracking_worker.join();
      // Fence any in-flight frame before the unsubscribe/replacement ACK.
      { std::lock_guard<std::mutex> lock(previous->publish_mutex); }
      std::lock_guard<std::mutex> lock(rgbd_jobs_mutex_);
      retired_rgbd_.push_back(std::move(previous));
    }
  }

  void on_rgbd_receiver(std::function<void()> action) {
    auto job = std::make_shared<std::packaged_task<void()>>(std::move(action));
    auto result = job->get_future();
    { std::lock_guard<std::mutex> lock(rgbd_jobs_mutex_);
      if (rgbd_receiver_stop_.load()) throw std::runtime_error("RGBD 接收器已停止");
      rgbd_jobs_.push_back([job] { (*job)(); }); }
    if (result.wait_for(std::chrono::seconds(2)) != std::future_status::ready)
      throw std::runtime_error("RGBD 订阅创建超时，请重试");
    result.get();
  }

  std::shared_ptr<WebSocketSession> find_session(uint64_t client) {
    std::lock_guard<std::mutex> lock(session_mutex_);
    for (auto &weak : sessions_) {
      if (auto session = weak.lock()) {
        if (session->id() == client) return session;
      }
    }
    return nullptr;
  }

  void unsubscribe_rgbd(const std::shared_ptr<WebSocketSession> &session, const std::string &request_id) {
    clear_rgbd_session(session->id());
    session->send("{\"op\":\"unsubscribed_rgbd\",\"request_id\":" + json_quote(request_id) + "}");
  }

  void subscribe_rgbd(const std::shared_ptr<WebSocketSession> &session,
                      const boost::property_tree::ptree &request,
                      const std::string &request_id) {
    const std::string rgb_topic = request.get<std::string>(
        "rgb_topic", "/cameras/left_arm/wrist/color/image_raw");
    const std::string depth_topic = request.get<std::string>(
        "depth_topic", "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw");
    const std::string info_topic = request.get<std::string>(
        "camera_info_topic", "/cameras/left_arm/wrist/color/camera_info");
    const std::string target_frame = request.get<std::string>("target_frame", "base_link");
    const int max_width = request.get<int>("max_width", 320);
    const int max_height = request.get<int>("max_height", 240);
    const double max_fps = request.get<double>("max_fps", 30.0);
    const auto subscription_id = request.get<std::string>("subscription_id", "");
    if (const auto token = request.get_child_optional("subscription_id"); token && !token->empty()) {
      session->send(error_message(request_id, "RGBD subscription_id 必须为字符串")); return;
    }
    if (subscription_id.size() > 128) { session->send(error_message(request_id, "RGBD subscription_id 过长")); return; }
    // Topics must be absolute graph names; target_frame is a TF frame id (may be relative).
    for (const auto &name : {rgb_topic, depth_topic, info_topic}) {
      if (!easy_debug_bridge::is_valid_graph_name(name)) {
        session->send(error_message(request_id, "无效的 RGBD Topic 名称"));
        return;
      }
    }
    if (target_frame.empty()) {
      session->send(error_message(request_id, "target_frame 不能为空"));
      return;
    }
    if (max_width <= 0 || max_height <= 0 || !(max_fps > 0.0) || !std::isfinite(max_fps)) {
      session->send(error_message(request_id, "RGBD 预览宽高或帧率无效"));
      return;
    }

    if (const auto field = request.get_child_optional("detect_objects")) {
      if (!field->empty() || (field->data() != "true" && field->data() != "false"))
        throw std::runtime_error("detect_objects 必须为 boolean");
    }
    const bool detection = request.get<bool>("detect_objects", false);
    if (const auto field = request.get_child_optional("rgb_fallback")) {
      if (!field->empty() || (field->data() != "true" && field->data() != "false"))
        throw std::runtime_error("rgb_fallback 必须为 boolean");
    }
    const bool rgb_fallback = request.get<bool>("rgb_fallback", false);
    if (rgb_fallback && subscription_id.empty())
      throw std::runtime_error("rgb_fallback 必须带 subscription_id");
    easy_debug_bridge::ObjectConfig config;
    if (detection) {
      if (runtime_mode_) {
        if (rgb_topic != "/cameras/left_arm/wrist/color/image_raw" ||
            depth_topic != "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw" ||
            info_topic != "/cameras/left_arm/wrist/color/camera_info")
          throw std::runtime_error("Runtime 检测仅支持左臂腕部相机默认 RGBD Topic");
      } else if (!easy_debug_bridge::object_detection_supported())
        throw std::runtime_error("Bridge 未安装 PCL 物体检测组件");
      if (target_frame != "base_link") throw std::runtime_error("物体检测要求 base_link 坐标系");
      if (!runtime_mode_) {
        config = easy_debug_bridge::load_object_config(get_parameter("object_detection_config").as_string());
        config.use_cuda = get_parameter("object_cuda").as_bool();
      }
    }
    clear_rgbd_session(session->id());
    auto rgbd = std::make_shared<RgbdSession>();
    rgbd->client_id = session->id();
    rgbd->rgb_topic = rgb_topic;
    rgbd->depth_topic = depth_topic;
    rgbd->camera_info_topic = info_topic;
    rgbd->target_frame = target_frame;
    rgbd->max_width = max_width;
    rgbd->max_height = max_height;
    rgbd->max_fps = easy_debug_bridge::rgbd_preview_rate(max_fps, detection, runtime_mode_);
    rgbd->detect_objects = detection;
    rgbd->rgb_fallback = rgb_fallback;
    rgbd->paced_preview = rgbd->max_fps >= 24.;
#ifdef REBOTARM_RUNTIME
    if (runtime_mode_ && detection) rgbd->observations.emplace();
#endif
    rgbd->object_config = config;
    if (detection && !runtime_mode_) rgbd->detector = std::make_unique<easy_debug_bridge::ObjectWorker>();
    rgbd->subscription_id = subscription_id;

    // Own ROS subscriptions — never touch ImageInterests / shared image map.
    const auto rgb_qos = easy_debug_bridge::rgbd_stream_qos(compatible_qos(rgb_topic));
    const auto depth_qos = easy_debug_bridge::rgbd_stream_qos(compatible_qos(depth_topic));
    const auto info_qos = easy_debug_bridge::rgbd_stream_qos(compatible_qos(info_topic));
    const uint64_t client = session->id();
    const std::weak_ptr<RgbdSession> weak = rgbd;
    try {
      on_rgbd_receiver([this, rgbd, rgb_qos, depth_qos, info_qos] {
        attach_rgbd_source(rgbd, rgb_qos, depth_qos, info_qos);
      });
    } catch (...) {
      rgbd->active.store(false);
      std::lock_guard<std::mutex> lock(rgbd_jobs_mutex_);
      retired_rgbd_.push_back(std::move(rgbd));
      throw;
    }

    {
      std::lock_guard<std::mutex> lock(rgbd_mutex_);
      rgbd_sessions_[client] = rgbd;
    }
    rgbd->worker = std::thread([this, weak] {
      while (rclcpp::ok()) {
        const auto current = weak.lock();
        if (!current || !current->active.load()) break;
        std::unique_lock<std::mutex> lock(current->mutex);
        const auto rgb_revision = current->rgb_revision, depth_revision = current->depth_revision;
        lock.unlock();
        try_emit_rgbd(current);
        if (current->rgb_fallback) try_emit_rgb_only(current);
        lock.lock();
        // Wake early once both inputs have advanced. TF may arrive separately,
        // so retain the bounded retry for the fixed, already claimed capture.
        auto wait = easy_debug_bridge::rgbd_preview_wait(current->last_claim,
            std::chrono::steady_clock::now(), current->max_fps, current->pending.has_value());
        if (current->paced_preview) {
          // A TF retry or the second half of a capture must not cost a full
          // 10 ms poll at camera rate. Do not spin when the source is idle.
          if (current->pending || current->skew_wait.time_since_epoch().count())
            wait = std::min(wait, std::chrono::steady_clock::duration(std::chrono::milliseconds(2)));
        }
        current->images_received.wait_for(lock, wait, [&] {
          return !current->active.load() ||
                 (current->paced_preview && (current->rgb_revision != rgb_revision ||
                                             current->depth_revision != depth_revision)) ||
                 (current->rgb_revision != rgb_revision && current->depth_revision != depth_revision);
        });
      }
    });
    if (!runtime_mode_) rgbd->tracking_worker = std::thread([this, weak] {
      while (rclcpp::ok()) {
        const auto current = weak.lock();
        if (!current || !current->active.load()) break;
        try_emit_rgb_target(current);
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
    });
    session->send("{\"op\":\"subscribed_rgbd\",\"request_id\":" + json_quote(request_id) +
                  ",\"rgb_topic\":" + json_quote(rgb_topic) +
                  ",\"depth_topic\":" + json_quote(depth_topic) +
                  ",\"camera_info_topic\":" + json_quote(info_topic) +
                  (subscription_id.empty() ? "" : ",\"subscription_id\":" + json_quote(subscription_id)) +
                  ",\"target_frame\":" + json_quote(target_frame) + "}");
  }

  static int64_t image_stamp(const sensor_msgs::msg::Image &message) {
    return static_cast<int64_t>(message.header.stamp.sec) * 1000000000LL + message.header.stamp.nanosec;
  }
  void on_rgbd_image(const std::shared_ptr<RgbdSession> &session,
                     const sensor_msgs::msg::Image::SharedPtr &message, bool rgb) {
    std::lock_guard<std::mutex> lock(session->mutex);
    if (!session->active.load()) return;
    const auto stamp = image_stamp(*message);
    if (!runtime_mode_) {
      auto &tracking = rgb ? session->tracking_rgb : session->tracking_depth;
      if (!tracking || stamp > image_stamp(*tracking)) tracking = message;
      if (!rgb) {
        session->tracking_depth_history.push_back(message);
        if (session->tracking_depth_history.size() > 6)
          session->tracking_depth_history.pop_front();
      }
    }
    if (!easy_debug_bridge::usable_rgbd_stamp(stamp, now().nanoseconds(),
                                               rgb ? session->consumed_rgb : session->consumed_depth)) return;
    if (rgb && session->rgb_fallback &&
        (!session->latest_preview_rgb || stamp > image_stamp(*session->latest_preview_rgb)))
      session->latest_preview_rgb = message;
    auto &queue = rgb ? session->rgb_queue : session->depth_queue;
    const auto next = std::lower_bound(queue.begin(), queue.end(), stamp,
        [](const auto &frame, int64_t time) { return image_stamp(*frame) < time; });
    if (next != queue.end() && image_stamp(**next) == stamp) return;
    queue.insert(next, message);
    size_t history = 3;
#ifdef REBOTARM_RUNTIME
    if (session->observations) history = easy_debug_bridge::RuntimeObjects::history;
#endif
    if (queue.size() > history) queue.pop_front();
    ++(rgb ? session->rgb_revision : session->depth_revision);
    session->images_received.notify_one();
  }

  static std::string image_part_json(const easy_debug_bridge::DownsampledImage &image,
                                     const std_msgs::msg::Header &header,
                                     size_t data_offset) {
    return "{\"header\":" + header_json(header) +
           ",\"height\":" + std::to_string(image.height) +
           ",\"width\":" + std::to_string(image.width) +
           ",\"encoding\":" + json_quote(image.encoding) +
           ",\"is_bigendian\":" + std::to_string(image.is_bigendian) +
           ",\"step\":" + std::to_string(image.step) +
           ",\"data_length\":" + std::to_string(image.data.size()) +
           ",\"data_offset\":" + std::to_string(data_offset) + "}";
  }

  void send_rgbd_frame_failure(const std::shared_ptr<WebSocketSession> &ws,
                               const std::shared_ptr<RgbdSession> &session,
                               const std::string &source_frame,
                               const std::string &error,
                               bool is_tf_error, bool immediate = false) {
    const auto steady = std::chrono::steady_clock::now();
    const auto last_good = session->last_valid_pair.time_since_epoch().count() ? session->last_valid_pair : session->started;
    if (!immediate && steady - last_good < std::chrono::milliseconds(500)) return;
    if (!session->last_error.empty() && immediate == session->last_error_immediate &&
        (error == session->last_error || steady - session->last_error_at < std::chrono::seconds(1))) return;
    std::ostringstream out;
    out << "{\"op\":\"rgbd_frame\",\"tf_ok\":false";
    if (is_tf_error) {
      out << ",\"tf_error\":" << json_quote(error);
    } else {
      // Distinct field for resolution/encoding failures; keep tf_error for older Desk clients.
      out << ",\"error\":" << json_quote(error) << ",\"tf_error\":" << json_quote(error);
    }
    if (!session->subscription_id.empty()) out << ",\"subscription_id\":" << json_quote(session->subscription_id);
    const auto channel = ws->preview_channel();
    if (channel) {
      if (const auto seq = channel->preview_sequence()) out << ",\"preview_sequence\":" << seq;
    }
    out << ",\"source_frame\":" << json_quote(source_frame)
        << ",\"target_frame\":" << json_quote(session->target_frame)
        << ",\"rgb_topic\":" << json_quote(session->rgb_topic)
        << ",\"depth_topic\":" << json_quote(session->depth_topic)
        << ",\"camera_info_topic\":" << json_quote(session->camera_info_topic) << "}";
    std::lock_guard<std::mutex> publish(session->publish_mutex);
    if (session->active.load() && channel && channel->send_direct(out.str())) {
      session->last_error = error; session->last_error_at = steady;
      session->last_error_immediate = immediate;
    }
  }

  // Called by the same serial worker as try_emit_rgbd. Only observe the
  // newest colour, without claiming a pair or extending any RGBD deadline.
  void try_emit_rgb_only(const std::shared_ptr<RgbdSession> &session) {
    using Clock = std::chrono::steady_clock;
    const auto steady = Clock::now();
    const auto last_pair = session->last_valid_pair == Clock::time_point{}
        ? session->started : session->last_valid_pair;
    if (!easy_debug_bridge::rgb_only_due(steady, last_pair, session->last_rgb_only,
                                         session->max_fps, session->pending.has_value()))
      return;
    sensor_msgs::msg::Image::ConstSharedPtr rgb;
    {
      std::lock_guard<std::mutex> lock(session->mutex);
      rgb = session->latest_preview_rgb;
    }
    if (!rgb || rgb->header.frame_id.empty() || !session->active.load()) return;
    const int64_t stamp = image_stamp(*rgb);
    if (!easy_debug_bridge::usable_rgbd_stamp(stamp, now().nanoseconds(), session->last_preview_stamp))
      return;
    const auto ws = find_session(session->client_id);
    const auto channel = ws ? ws->preview_channel() : nullptr;
    if (!channel) return;
    session->last_rgb_only = steady;
    session->last_preview_stamp = stamp;
    const auto size = easy_debug_bridge::choose_preview_size(
        rgb->width, rgb->height, session->max_width, session->max_height);
    const auto image = easy_debug_bridge::downsample_image_nn(
        rgb->data.data(), rgb->data.size(), rgb->width, rgb->height, rgb->step, rgb->encoding,
        rgb->is_bigendian, size.width, size.height);
    if (!image) return;
    const auto age = now().nanoseconds() - stamp;
    if (age < -50000000LL || age >= 500000000LL) return;
    const auto deadline = Clock::now() + std::chrono::nanoseconds(500000000LL - std::max<int64_t>(0, age));
    const auto seq = channel->preview_sequence();
    std::ostringstream meta;
    meta << "{\"op\":\"rgbd_frame\",\"tf_ok\":false,\"rgb_only\":true"
         << (seq ? ",\"preview_sequence\":" + std::to_string(seq) : "")
         << ",\"subscription_id\":" << json_quote(session->subscription_id)
         << ",\"tf_error\":" << json_quote(session->last_error.empty()
              ? "仅 RGB，等待同步深度和相机位姿" : session->last_error)
         << ",\"frame_age_ms\":" << std::max(0., static_cast<double>(age) / 1000000.)
         << ",\"rgb_topic\":" << json_quote(session->rgb_topic)
         << ",\"depth_topic\":" << json_quote(session->depth_topic)
         << ",\"camera_info_topic\":" << json_quote(session->camera_info_topic)
         << ",\"target_frame\":" << json_quote(session->target_frame)
         << ",\"source_frame\":" << json_quote(rgb->header.frame_id)
         << ",\"rgb\":" << image_part_json(*image, rgb->header, 0)
         << ",\"data_length\":" << image->data.size() << "}";
    const auto frame = easy_debug_bridge::binary_rgbd_frame(meta.str(), image->data, {});
    std::lock_guard<std::mutex> publish(session->publish_mutex);
    const auto sync = clock_snapshot();
    if (!session->active.load() || !sync.healthy() || sync.generation != session->clock_generation) return;
    // QUIC carries complete, pose-verified frames only. Share its sequence
    // watermark so delayed datagrams cannot displace this newer preview.
    channel->send_binary(frame, deadline);
  }

  void try_emit_rgbd(const std::shared_ptr<RgbdSession> &session) {
    const auto steady = std::chrono::steady_clock::now();
    if (!session->active.load()) return;
    auto ws = find_session(session->client_id);
    if (!ws) return;
    const auto sync = clock_snapshot();
    if (!sync.healthy()) {
      session->object_tracker.clear();
      session->target_tracker.invalidate("视觉时钟未就绪");
      session->pending.reset();
      send_rgbd_frame_failure(ws, session, "", sync.message, true, true);
      return;
    }
    if (session->clock_generation != sync.generation) {
      session->object_tracker.clear();
      session->pending.reset();
      std::lock_guard<std::mutex> lock(session->mutex);
      session->clock_generation = sync.generation;
      session->skew_wait = {};
      session->last_claim = {};
      session->target_tracker.invalidate("视觉时钟代次改变，需重新选择");
      session->pick_rgb_frame = {};
      session->tracking_rgb.reset();session->tracking_depth.reset();
      session->tracking_depth_history.clear();
      session->rgb_queue.clear(); session->depth_queue.clear();
      session->consumed_rgb = session->consumed_depth = 0;
      session->latest_preview_rgb.reset();
      session->last_preview_stamp = 0;
      session->last_rgb_only = {};
#ifdef REBOTARM_RUNTIME
      if (session->observations) {
        session->observations.emplace();
        session->latest_info.reset();
      }
#endif
    }
    sensor_msgs::msg::Image::SharedPtr rgb;
    sensor_msgs::msg::Image::SharedPtr depth;
    sensor_msgs::msg::CameraInfo::SharedPtr info;
    if (!session->pending) {
      std::lock_guard<std::mutex> lock(session->mutex);
      info = session->latest_info;
      const auto min_interval = std::chrono::duration<double>(1.0 / session->max_fps);
      if (session->last_claim.time_since_epoch().count() != 0 &&
          (steady - session->last_claim) < min_interval) return;
      std::optional<std::pair<size_t, size_t>> pair;
      RgbdSession::Pair capture{};
#ifdef REBOTARM_RUNTIME
      if (auto &objects = session->observations) {
        pair = objects->match(session->rgb_queue, session->depth_queue, now().nanoseconds(), info, capture.objects);
        capture.object_epoch = objects->epoch;
        // Do not consume the detector's inputs before its observation arrives.
        // When absent, still send a fresh cloud with an explicit no-box error.
        const auto previous = session->last_claim.time_since_epoch().count()
            ? session->last_claim : session->started;
        if (!pair && steady - previous < easy_debug_bridge::RuntimeObjects::fallback_delay) return;
      }
#endif
      if (!pair) {
        std::vector<int64_t> rgbs, depths;
        for (const auto &frame : session->rgb_queue) rgbs.push_back(image_stamp(*frame));
        for (const auto &frame : session->depth_queue) depths.push_back(image_stamp(*frame));
        pair = easy_debug_bridge::latest_rgbd_pair(rgbs, depths, now().nanoseconds(),
            session->consumed_rgb, session->consumed_depth, session->stamp_tolerance_ns);
      }
      if (session->paced_preview && pair && info &&
          std::abs(image_stamp(*session->rgb_queue[pair->first]) -
                   image_stamp(*session->depth_queue[pair->second])) > session->stamp_tolerance_ns / 2) {
        // When one image is late, allow its partner to arrive before
        // consuming the adjacent capture. Never extend the validity window.
        if (!session->skew_wait.time_since_epoch().count()) session->skew_wait = steady;
        const auto wait_ms = session->detector ? 16 : 6;
        if (steady - session->skew_wait < std::chrono::milliseconds(wait_ms)) return;
      }
      session->skew_wait = {};
      if (pair && info) {
        rgb = session->rgb_queue[pair->first]; depth = session->depth_queue[pair->second];
        session->consumed_rgb = image_stamp(*rgb); session->consumed_depth = image_stamp(*depth);
        session->rgb_queue.erase(session->rgb_queue.begin(), session->rgb_queue.begin() + pair->first + 1);
        session->depth_queue.erase(session->depth_queue.begin(), session->depth_queue.begin() + pair->second + 1);
        capture.rgb = rgb;
        capture.depth = depth;
        capture.info = info;
        capture.claimed = steady;
        session->pending = std::move(capture);
        session->last_claim = session->paced_preview ?
            easy_debug_bridge::rgbd_preview_slot(session->last_claim, steady, session->max_fps) : steady;
      }
    }
    if (!session->pending) {
      send_rgbd_frame_failure(ws, session, "", "RGBD 图像流缺失、配对失败或已过期", true);
      return;
    }
    const auto candidate = *session->pending;
    rgb = candidate.rgb; depth = candidate.depth; info = candidate.info;
    const std::string source_frame = rgb->header.frame_id;
    const auto oldest_stamp = std::min(image_stamp(*rgb), image_stamp(*depth));
    const auto age_ns = now().nanoseconds() - oldest_stamp;
    if (rgb->header.stamp.sec <= 0 || age_ns < -50000000LL || age_ns >= 500000000LL) {
      session->pending.reset();
      send_rgbd_frame_failure(ws, session, source_frame, "RGBD 相机时间戳无效或帧已过期", true);
      return;
    }
    std::shared_ptr<TfContext> tf;
    {
      std::lock_guard<std::mutex> lock(tf_mutex_);
      // Recreate the listener to reacquire latched static transforms as well as
      // discarding dynamic transforms from the previous clock epoch.
      if (tf_context_->generation != sync.generation) tf_context_ = make_tf_context(sync.generation);
      tf = tf_context_;
    }
    geometry_msgs::msg::TransformStamped transform;
    try {
      transform = tf->buffer->lookupTransform(
          session->target_frame, source_frame, rgb->header.stamp,
          tf2::durationFromSec(0));
    } catch (const tf2::TransformException &ex) {
      if (steady - candidate.claimed < std::chrono::milliseconds(150)) return;
      session->pending.reset();
      send_rgbd_frame_failure(ws, session, source_frame, ex.what(), true);
      return;
    }
    session->pending.reset();
    const auto after_sync = clock_snapshot();
    if (!after_sync.healthy() || after_sync.generation != sync.generation) return;

    if (rgb->width != depth->width || rgb->height != depth->height) {
      send_rgbd_frame_failure(ws, session, source_frame, "RGB 与 Depth 分辨率不一致", false);
      return;
    }
    if (info->width != rgb->width || info->height != rgb->height) {
      send_rgbd_frame_failure(
          ws, session, source_frame,
          "CameraInfo 分辨率与 RGB 不一致 (" + std::to_string(info->width) + "x" +
              std::to_string(info->height) + " vs " + std::to_string(rgb->width) + "x" +
              std::to_string(rgb->height) + ")",
          false);
      return;
    }

    const auto preview = easy_debug_bridge::choose_preview_size(
        rgb->width, rgb->height, session->max_width, session->max_height);
    auto depth_preview = easy_debug_bridge::downsample_image_nn(
        depth->data.data(), depth->data.size(), depth->width, depth->height, depth->step,
        depth->encoding, depth->is_bigendian, preview.width, preview.height);
    if (!depth_preview) {
      send_rgbd_frame_failure(ws, session, source_frame, "RGBD 降采样失败或不支持的编码", false);
      return;
    }
    auto depth_ds = std::make_shared<easy_debug_bridge::DownsampledImage>(std::move(*depth_preview));

    double k_src[9];
    for (int i = 0; i < 9; ++i) k_src[i] = info->k[static_cast<size_t>(i)];
    const auto k = easy_debug_bridge::scale_intrinsics(
        k_src, rgb->width, rgb->height, preview.width, preview.height);
    auto rgb_preview = easy_debug_bridge::downsample_image_nn(
        rgb->data.data(), rgb->data.size(), rgb->width, rgb->height, rgb->step, rgb->encoding,
        rgb->is_bigendian, preview.width, preview.height);
    if (!rgb_preview) {
      send_rgbd_frame_failure(ws, session, source_frame, "RGBD 降采样失败或不支持的编码", false);
      return;
    }
    auto rgb_ds = std::make_shared<const easy_debug_bridge::DownsampledImage>(std::move(*rgb_preview));
    // A late detector can retain the matching pair past this frame's deadline.
    // Never wait while holding a ROS receive, target tracking or publication lock.
    std::future<easy_debug_bridge::ObjectResult> detection;
    std::chrono::steady_clock::time_point detection_deadline;
    if (session->detector) {
      // The output interval is not a compute timeout. Leave room for brief
      // scheduling stalls, without queuing frames or extending source TTL.
      const auto budget = std::chrono::duration<double>(std::clamp(1. / session->max_fps, .1, .25));
      detection_deadline = std::chrono::steady_clock::now() +
          std::chrono::ceil<std::chrono::steady_clock::duration>(budget);
      detection = session->detector->submit(
          [depth_ds, rgb_ds, k, extrinsics = transform.transform, config = session->object_config] {
            const auto &t = extrinsics.translation;
            const auto &q = extrinsics.rotation;
            easy_debug_bridge::ObjectGrid grid;
            const auto points = easy_debug_bridge::object_points(*depth_ds, k, {t.x,t.y,t.z},
                                                                 {q.x,q.y,q.z,q.w}, config, &grid, rgb_ds.get());
            return easy_debug_bridge::detect_objects(points, config, &grid, rgb_ds.get());
          });
    }
    const int64_t diff_ns = easy_debug_bridge::stamp_diff_ns(
        rgb->header.stamp.sec, rgb->header.stamp.nanosec,
        depth->header.stamp.sec, depth->header.stamp.nanosec);

    const size_t depth_offset = rgb_ds->data.size();
    const size_t payload_size = depth_offset + depth_ds->data.size();

    std::string object_metadata;
    std::vector<easy_debug_bridge::ObjectBox> pick_boxes;
#ifdef REBOTARM_RUNTIME
    if (session->observations) {
      object_metadata = ",\"objects\":" + easy_debug_bridge::RuntimeObjects::metadata(
          candidate.objects, transform.transform, ++session->object_frame_seq);
    } else
#endif
    if (session->detect_objects) {
      easy_debug_bridge::ObjectResult result;
      try {
        result = easy_debug_bridge::frame_objects(detection, detection_deadline);
        if (result.backend != easy_debug_bridge::ClusterBackend::None && result.backend != session->last_backend) {
          session->last_backend = result.backend;
          if (result.backend == easy_debug_bridge::ClusterBackend::FastSam)
            RCLCPP_INFO(get_logger(), "[RGBD] FastSAM TensorRT + aligned depth");
          else
            RCLCPP_INFO(get_logger(), "[RGBD] tabletop clustering backend: %s",
                        result.backend == easy_debug_bridge::ClusterBackend::Cuda ? "CUDA" : "PCL");
        }
        session->object_tracker.assign(result.items, oldest_stamp);
        if (result.status == "ok" && result.items.empty()) {
          result.status = "empty";
          result.message = "候选物体确认中（连续 3 帧）";
        }
      } catch (const std::exception &error) {
        session->object_tracker.clear();
        result = {"error", error.what(), {}};
      }
      pick_boxes=result.items;
      object_metadata = ",\"objects\":" + easy_debug_bridge::object_result_json(result, ++session->object_frame_seq);
    }
    const auto channel = ws->preview_channel();
    const auto seq = channel ? channel->preview_sequence() : 0;
    std::ostringstream meta;
    meta << "{\"op\":\"rgbd_frame\",\"tf_ok\":true"
         << (seq ? ",\"preview_sequence\":" + std::to_string(seq) : "")
         << (session->subscription_id.empty() ? "" : ",\"subscription_id\":" + json_quote(session->subscription_id))
         << ",\"frame_age_ms\":" << std::max(0., static_cast<double>(now().nanoseconds() - oldest_stamp) / 1000000.)
         << ",\"rgb_topic\":" << json_quote(session->rgb_topic)
         << ",\"depth_topic\":" << json_quote(session->depth_topic)
         << ",\"camera_info_topic\":" << json_quote(session->camera_info_topic)
         << ",\"target_frame\":" << json_quote(session->target_frame)
         << ",\"source_frame\":" << json_quote(source_frame)
         << ",\"stamp_diff_ns\":" << diff_ns
         << ",\"rgb\":" << image_part_json(*rgb_ds, rgb->header, 0)
         << ",\"depth\":" << image_part_json(*depth_ds, depth->header, depth_offset)
         << ",\"camera_info\":{\"header\":" << header_json(info->header)
         << ",\"width\":" << preview.width
         << ",\"height\":" << preview.height
         << ",\"distortion_model\":" << json_quote(info->distortion_model)
         << ",\"d\":" << number_array(info->d)
         << ",\"k\":[" << k[0] << "," << k[1] << "," << k[2] << "," << k[3] << "," << k[4]
         << "," << k[5] << "," << k[6] << "," << k[7] << "," << k[8] << "]}"
         << ",\"pose\":{\"translation\":{\"x\":" << transform.transform.translation.x
         << ",\"y\":" << transform.transform.translation.y
         << ",\"z\":" << transform.transform.translation.z
         << "},\"rotation\":{\"x\":" << transform.transform.rotation.x
         << ",\"y\":" << transform.transform.rotation.y
         << ",\"z\":" << transform.transform.rotation.z
         << ",\"w\":" << transform.transform.rotation.w << "}}"
         << object_metadata << ",\"data_length\":" << payload_size << "}";

    const auto left_ns = 500000000LL - (now().nanoseconds() - oldest_stamp);
    if (left_ns <= 0) return;
    const auto send_deadline = std::chrono::steady_clock::now() + std::chrono::nanoseconds(left_ns);
    auto frame = easy_debug_bridge::binary_rgbd_frame(meta.str(), rgb_ds->data, depth_ds->data);
    std::lock_guard<std::mutex> publish(session->publish_mutex);
    if (!session->active.load()) return;
    const auto send_sync = clock_snapshot();
    if (!send_sync.healthy() || send_sync.generation != sync.generation) return;
#ifdef REBOTARM_RUNTIME
    if (candidate.objects) {
      std::lock_guard<std::mutex> lock(session->mutex);
      if (candidate.object_epoch != session->observations->epoch) return;
    }
#endif
    // A slow reader does not invalidate the camera pair. Only successful
    // delivery below is allowed to replace the selectable pick snapshot.
    session->last_valid_pair = std::chrono::steady_clock::now();
    session->last_preview_stamp = std::max(session->last_preview_stamp, image_stamp(*rgb));
    session->last_error.clear();
    // Queuing a datagram is never evidence of delivery. Keep selectable
    // observations and the target-tracking seed on the verified WS path.
    if (channel && !session->detect_objects && !session->subscription_id.empty() &&
        channel->handled_datagram(seq, frame, send_deadline)) return;
    if (!channel || !channel->send_binary(frame, send_deadline)) return;
    if (runtime_mode_) return;  // Gateway never seeds a legacy target or pick.
    {std::lock_guard<std::mutex> lock(session->mutex);
      session->pick_boxes=std::move(pick_boxes);session->pick_stamp=oldest_stamp;session->pick_generation=sync.generation;session->pick_sequence=session->object_frame_seq;
      session->pick_source_frame=source_frame;session->pick_rgb_stamp=image_stamp(*rgb);session->pick_depth_stamp=image_stamp(*depth);
      session->pick_tf_stamp=int64_t(transform.header.stamp.sec)*1000000000LL+transform.header.stamp.nanosec;
      const auto &translation=transform.transform.translation;const auto &rotation=transform.transform.rotation;
      session->pick_transform.position={translation.x,translation.y,translation.z};session->pick_transform.orientation={rotation.x,rotation.y,rotation.z,rotation.w};
      auto &seed=session->pick_rgb_frame;
      seed.rgb=rgb_ds;
      seed.depth=depth->header.frame_id==source_frame ? depth_ds : nullptr;
      seed.k=k;seed.distortion=info->d;seed.distortion_model=info->distortion_model;
      seed.source_frame=source_frame;seed.target_frame=session->target_frame;seed.subscription=session->subscription_id;
      seed.camera_to_base=session->pick_transform;seed.stamp_ns=session->pick_rgb_stamp;seed.depth_stamp_ns=session->pick_depth_stamp;seed.generation=sync.generation;
    }
  }

  void try_emit_rgb_target(const std::shared_ptr<RgbdSession> &s) {
    if (!s->active || !s->detect_objects)
      return;
    auto state = s->target_tracker.snapshot();
    if (state.target_id.empty()) {
      s->tracking_pending.reset();
      return;
    }
    const auto steady = std::chrono::steady_clock::now();
    if (steady - s->tracking_processed < std::chrono::microseconds(33333))
      return;
    const auto ws = find_session(s->client_id);
    if (!ws)
      return;
    // Identity loss is latched until a new selection. Do not keep decoding
    // images for a tracker that cannot accept them. Repeat the invalid status
    // at low rate so a reconnect or a late binding still gets the reason.
    if (state.mode == "uncertain") {
      s->tracking_pending.reset();
      if (state.target_id == s->reported_uncertain_target &&
          steady - s->tracking_sent < std::chrono::seconds(1)) return;
      send_target_preview(ws, s, state, steady);
      return;
    }
    sensor_msgs::msg::Image::SharedPtr rgb, depth;
    sensor_msgs::msg::CameraInfo::SharedPtr info;
    if (s->tracking_pending_target != state.target_id) {
      s->tracking_pending.reset();
      s->tracking_pending_target = state.target_id;
      s->tracking_consumed = 0;
    }
    if (!s->tracking_pending) {
      std::lock_guard<std::mutex> lock(s->mutex);
      if (s->tracking_rgb && s->latest_info &&
          image_stamp(*s->tracking_rgb) > std::max(state.stamp_ns, s->tracking_consumed))
        s->tracking_pending = RgbdSession::Pair{
            s->tracking_rgb, s->tracking_depth, s->latest_info, steady};
    }
    if (s->tracking_pending) {
      // Depth payloads can arrive after RGB and after the preview queue has
      // consumed another pair. Match against a separate bounded history and
      // let the pending capture acquire its depth before declaring depth loss.
      std::lock_guard<std::mutex> lock(s->mutex);
      auto &pending = *s->tracking_pending;
      auto difference = [&](const sensor_msgs::msg::Image::SharedPtr &d) {
        return d ? std::llabs(image_stamp(*d) - image_stamp(*pending.rgb)) : INT64_MAX;
      };
      for (const auto &candidate : s->tracking_depth_history)
        if (difference(candidate) < difference(pending.depth)) pending.depth = candidate;
      if (state.mode != "rgb" && difference(pending.depth) > 50000000LL &&
          steady - pending.claimed < std::chrono::milliseconds(150)) {
        s->tracking_depth_wait_ms = std::chrono::duration<double,std::milli>(steady-pending.claimed).count();
        s->tracking_wait_reason = "waiting_depth";
        return;
      }
      rgb = s->tracking_pending->rgb;
      depth = s->tracking_pending->depth;
      info = s->tracking_pending->info;
    }
    const auto sync = clock_snapshot();
    if (!sync.healthy() || sync.generation != state.generation)
      s->target_tracker.invalidate("视觉时钟失效，需重新选择", state.target_id);
    else if (rgb && info && image_stamp(*rgb) > state.stamp_ns) {
      const auto age = now().nanoseconds() - image_stamp(*rgb);
      if (age < -50000000LL)
        s->target_tracker.invalidate("RGB 帧时间无效", state.target_id);
      else if (age >= 500000000LL)
        s->tracking_wait_reason = "discard_stale_source";
      else
        try {
          if (info->width != rgb->width || info->height != rgb->height ||
              (!info->header.frame_id.empty() && info->header.frame_id != rgb->header.frame_id))
            throw std::runtime_error("RGB CameraInfo 不匹配");
          std::shared_ptr<TfContext> tf;
          {
            std::lock_guard<std::mutex> lock(tf_mutex_);
            tf = tf_context_;
          }
          if (tf->generation != sync.generation)
            throw std::runtime_error("RGB TF 代次不匹配");
          const auto transform = tf->buffer->lookupTransform(s->target_frame, rgb->header.frame_id,
                                                             rgb->header.stamp, tf2::durationFromSec(0));
          const auto preview =
              easy_debug_bridge::choose_preview_size(rgb->width, rgb->height, s->max_width, s->max_height);
          auto down = easy_debug_bridge::downsample_image_nn(
              rgb->data.data(), rgb->data.size(), rgb->width, rgb->height, rgb->step, rgb->encoding,
              rgb->is_bigendian, preview.width, preview.height);
          if (!down)
            throw std::runtime_error("RGB 降采样失败");
          easy_debug_bridge::RgbTargetFrame f;
          f.rgb = std::make_shared<easy_debug_bridge::DownsampledImage>(std::move(*down));
          double k[9];
          for (int i = 0; i < 9; ++i)
            k[i] = info->k[i];
          f.k =
              easy_debug_bridge::scale_intrinsics(k, rgb->width, rgb->height, preview.width, preview.height);
          f.distortion = info->d;
          f.distortion_model = info->distortion_model;
          f.source_frame = rgb->header.frame_id;
          f.target_frame = s->target_frame;
          f.subscription = s->subscription_id;
          f.generation = sync.generation;
          f.stamp_ns = image_stamp(*rgb);
          const auto &t = transform.transform.translation;
          const auto &q = transform.transform.rotation;
          f.camera_to_base.position = {t.x, t.y, t.z};
          f.camera_to_base.orientation = {q.x, q.y, q.z, q.w};
          if (depth && depth->header.frame_id == rgb->header.frame_id && depth->width == rgb->width &&
              depth->height == rgb->height && std::llabs(image_stamp(*depth) - f.stamp_ns) <= 50000000LL) {
            auto d = easy_debug_bridge::downsample_image_nn(
                depth->data.data(), depth->data.size(), depth->width, depth->height, depth->step,
                depth->encoding, depth->is_bigendian, preview.width, preview.height);
            if (d) {
              f.depth = std::make_shared<easy_debug_bridge::DownsampledImage>(std::move(*d));
              f.depth_stamp_ns = image_stamp(*depth);
            }
          }
          const auto after = clock_snapshot();
          if (!after.healthy() || after.generation != sync.generation)
            throw std::runtime_error("RGB 处理期间时钟改变");
          f.source_age_ms = std::max(0., double(now().nanoseconds() - f.stamp_ns) / 1000000.);
          const auto processing = std::chrono::steady_clock::now();
          s->target_tracker.update(f, !visual_pick_->busy() && position_motion_->rgb_recovery_ready(), state.target_id);
          s->tracking_process_ms = std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-processing).count();
          s->tracking_wait_reason = "processed";
        } catch (const tf2::TransformException &) {
          // Keep the same timestamp and retry on the worker's next iteration,
          // without consuming the 10 Hz send slot or replacing the image.
          s->tracking_tf_wait_ms = std::chrono::duration<double,std::milli>(steady-s->tracking_pending->claimed).count();
          s->tracking_wait_reason = "waiting_tf";
          if (steady - s->tracking_pending->claimed < std::chrono::milliseconds(150))
            return;
        } catch (const std::exception &e) {
          s->target_tracker.invalidate(e.what(), state.target_id);
        }
    }
    if (rgb) s->tracking_consumed = image_stamp(*rgb);
    s->tracking_pending.reset();
    if (rgb) s->tracking_processed = steady;
    state = s->target_tracker.snapshot();
    if (state.mode != s->tracking_log_mode || steady-s->tracking_logged >= std::chrono::seconds(1)) {
      s->tracking_log_mode=state.mode; s->tracking_logged=steady;
      position_motion_->diagnostic(s->client_id, state.target_id, "rgb_tracking",
        "mode="+state.mode+" age_ms="+std::to_string(state.age_ms)+
        " stamp_ns="+std::to_string(state.stamp_ns)+
        " source_age_ms="+std::to_string(state.frame.source_age_ms)+
        " sequence="+std::to_string(state.sequence)+" stage="+s->tracking_wait_reason+
        " tf_wait_ms="+std::to_string(s->tracking_tf_wait_ms)+
        " depth_wait_ms="+std::to_string(s->tracking_depth_wait_ms)+
        " cv_ms="+std::to_string(s->tracking_process_ms)+" reason="+state.message);
    }
    send_target_preview(ws, s, state, steady);
  }

  void send_target_preview(const std::shared_ptr<WebSocketSession> &ws,
                           const std::shared_ptr<RgbdSession> &s,
                           const easy_debug_bridge::RgbTargetState &state,
                           std::chrono::steady_clock::time_point steady) {
    if (steady-s->tracking_sent < std::chrono::milliseconds(100)) return;
    s->tracking_sent = steady;
    if (!state.frame.rgb)
      return;
    const auto &r = *state.frame.rgb;
    const auto metadata =
        "{\"op\":\"visual_target_frame\",\"subscription_id\":" + json_quote(s->subscription_id) +
        ",\"tracking\":" + easy_debug_bridge::rgb_target_json(state) +
        ",\"rgb\":{\"width\":" + std::to_string(r.width) + ",\"height\":" + std::to_string(r.height) +
        ",\"step\":" + std::to_string(r.step) + ",\"encoding\":" + json_quote(r.encoding) +
        ",\"data_length\":" + std::to_string(r.data.size()) +
        "},\"data_length\":" + std::to_string(r.data.size()) + "}";
    std::lock_guard<std::mutex> publish(s->publish_mutex);
    const auto channel = ws->preview_channel();
    if (s->active && channel &&
        channel->send_binary(easy_debug_bridge::binary_payload_frame(metadata, r.data, 'T'),
                             steady + std::chrono::milliseconds(100)) &&
        state.mode == "uncertain")
      s->reported_uncertain_target = state.target_id;
  }



  easy_debug_bridge::PickObservation pick_observation(uint64_t owner, const std::string &token, uint64_t id) {
    const auto sync = clock_snapshot();
    if (!sync.healthy())
      throw std::runtime_error("视觉时钟未就绪");
    std::shared_ptr<RgbdSession> s;
    {
      std::lock_guard<std::mutex> lock(rgbd_mutex_);
      auto it = rgbd_sessions_.find(owner);
      if (it == rgbd_sessions_.end())
        throw std::runtime_error("没有当前 RGBD 订阅");
      s = it->second;
    }
    easy_debug_bridge::RgbTargetFrame seed;
    easy_debug_bridge::ObjectBox selected;
    const auto tracking_config =
        easy_debug_bridge::load_rgb_target_config(get_parameter("visual_pick_config").as_string());
    auto tracked = s->target_tracker.snapshot();
    if (!tracked.target_id.empty() &&
        !s->target_tracker.matches_config(tracking_config)) {
      s->target_tracker.invalidate("RGB 跟踪配置改变，请清除并重新选择");
      tracked = s->target_tracker.snapshot();
    }
    {
      std::lock_guard<std::mutex> lock(s->mutex);
      if (!s->active || !s->detect_objects || s->subscription_id != token || s->target_frame != "base_link")
        throw std::runtime_error("视觉选择已失效，请重新选择");
      if (tracked.target_id.empty() || tracked.object_id != id) {
        if (visual_pick_->busy())
          throw std::runtime_error("抓取中禁止切换目标");
        const auto age = now().nanoseconds() - s->pick_stamp;
        if (age < -50000000LL || age >= 500000000LL || s->pick_generation != sync.generation)
          throw std::runtime_error("目标观测已过期");
        auto found = std::find_if(s->pick_boxes.begin(), s->pick_boxes.end(),
                                  [id](const auto &b) { return b.id == id; });
        if (found == s->pick_boxes.end())
          throw std::runtime_error("所选目标当前不可见");
        selected = *found;
        seed = s->pick_rgb_frame;
      }
    }
    // CV work never runs under the image receiver's mutex.
    if (seed.rgb) {
      seed.source_age_ms = std::max(0., double(now().nanoseconds() - seed.stamp_ns) / 1000000.);
      tracked = s->target_tracker.select(seed, selected, tracking_config);
    }
    if (tracked.target_id.empty() || tracked.object_id != id || tracked.generation != sync.generation)
      throw std::runtime_error("目标身份已失效");
    easy_debug_bridge::PickObservation result{tracked.box, token, tracked.sequence, tracked.generation};
    result.source_frame = tracked.frame.source_frame;
    result.target_frame = tracked.frame.target_frame;
    result.rgb_stamp_ns = tracked.stamp_ns;
    result.depth_stamp_ns = tracked.frame.depth ? tracked.frame.depth_stamp_ns : 0;
    result.tf_stamp_ns = tracked.stamp_ns;
    result.source_to_target = tracked.frame.camera_to_base;
    result.age_ms = tracked.age_ms;
    result.target_id = tracked.target_id;
    result.tracking_mode = tracked.mode;
    result.identity_valid = tracked.identity_valid;
    result.metric_ready = tracked.metric_ready;
    result.tracking_message = tracked.message;
    result.tracking_json = easy_debug_bridge::rgb_target_json(tracked);
    result.locked_yaw = tracked.locked_yaw;
    return result;
  }

  std::unique_ptr<easy_debug_bridge::MotorControl> motor_control_;
  std::shared_ptr<easy_debug_bridge::ControllerRegistry> controller_registry_;
  std::shared_ptr<easy_debug_bridge::TrajectoryDriveRegistry> trajectory_drive_;
  std::unique_ptr<easy_debug_bridge::PositionMotion> position_motion_;
  bool runtime_mode_{false};
#ifdef REBOTARM_RUNTIME
  std::unique_ptr<rebotarm_interfaces::Authority> legacy_;
  std::unique_ptr<rebotarm_gateway::Client> runtime_;
#endif
  std::unique_ptr<easy_debug_bridge::Joint4Calibration> joint4_calibration_;
  std::unique_ptr<easy_debug_bridge::VisualPick> visual_pick_;
  int port_;
  std::string command_topic_;
  std::string status_topic_;
  std::string joint_state_topic_;
  std::mutex session_mutex_;
  std::vector<std::weak_ptr<WebSocketSession>> sessions_;
  std::mutex subscription_mutex_;
  rclcpp::TimerBase::SharedPtr image_cleanup_timer_;
  easy_debug_bridge::ImageInterests image_interests_;
  std::unordered_map<std::string, Readers> topic_readers_;
  std::unordered_map<std::string, rclcpp::SubscriptionBase::SharedPtr> subscriptions_;
  std::unordered_map<std::string, std::string> subscription_types_;
  std::mutex rgbd_mutex_;
  rclcpp::Context::SharedPtr rgbd_receiver_context_;
  rclcpp::Node::SharedPtr rgbd_receiver_node_;
  rclcpp::CallbackGroup::SharedPtr rgbd_receive_group_;
  std::unique_ptr<rclcpp::executors::SingleThreadedExecutor> rgbd_receiver_executor_;
  std::thread rgbd_receiver_;
  std::atomic<bool> rgbd_receiver_stop_{false};
  std::mutex rgbd_jobs_mutex_;
  std::deque<std::function<void()>> rgbd_jobs_;
  std::vector<std::shared_ptr<RgbdSession>> retired_rgbd_;
  std::unordered_map<uint64_t, std::shared_ptr<RgbdSession>> rgbd_sessions_;
  // RX-thread only; never owns the readers beyond the last interested session.
  std::map<RgbdSourceKey, std::weak_ptr<RgbdSource>> rgbd_sources_;
  std::mutex tf_mutex_;
  std::shared_ptr<TfContext> tf_context_;
  rclcpp::CallbackGroup::SharedPtr clock_callback_group_;
  std::mutex clock_mutex_;
  easy_debug_bridge::ClockSyncMonitor clock_monitor_;
  easy_debug_bridge::FirmwareClockMonitor firmware_clock_;
  rclcpp::Subscription<std_msgs::msg::UInt32MultiArray>::SharedPtr clock_diagnostics_subscription_;
  rclcpp::Publisher<microros_stm32h723_bridge::msg::JointCommand>::SharedPtr command_publisher_;
#ifdef EASY_DEBUG_HAS_MASKED_MIT
  rclcpp::Publisher<microros_stm32h723_bridge::msg::JointCommandMasked>::SharedPtr masked_command_publisher_;
#endif
  std::mutex actuation_ingress_mutex_;
  rclcpp::Subscription<microros_stm32h723_bridge::msg::HardwareStatus>::SharedPtr
      safety_status_subscription_;
  rclcpp::Subscription<sensor_msgs::msg::JointState>::SharedPtr safety_joint_subscription_;
  std::mutex control_mutex_;
  microros_stm32h723_bridge::msg::HardwareStatus latest_status_;
  sensor_msgs::msg::JointState latest_joint_state_;
  bool have_status_{false};
  bool have_joint_state_{false};
  uint32_t sequence_{0};
  bool have_remote_sequence_{false};
  bool motor_sequence_v2_{false};
  std::atomic<uint64_t> motor_stop_generation_{0};
  std::chrono::steady_clock::time_point status_received_at_{};
  std::chrono::steady_clock::time_point joint_received_at_{};
#if defined(EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID) && EASY_DEBUG_BRIDGE_HAS_GRAVITY_ID
  rclcpp_action::Client<microros_stm32h723_bridge::action::GravityIdentification>::SharedPtr
      gravity_id_client_, managed_gravity_client_;
  rclcpp::Publisher<action_msgs::msg::GoalInfo>::SharedPtr managed_gravity_lease_;
  std::shared_ptr<rclcpp_action::ClientGoalHandle<
      microros_stm32h723_bridge::action::GravityIdentification>> gravity_id_goal_handle_;
#endif
  std::mutex gravity_id_mutex_;
  easy_debug_bridge::GravityTaskCore gravity_task_;
  rclcpp::TimerBase::SharedPtr gravity_id_timer_;
  std::chrono::steady_clock::time_point gravity_id_last_feedback_at_{};
};

void WebSocketSession::run() {
  beast::error_code error;
  socket_.set_option(websocket::stream_base::timeout::suggested(beast::role_type::server));
  beast::flat_buffer handshake;
  beast::http::request<beast::http::empty_body> request;
  beast::http::read(socket_.next_layer(), handshake, request, error);
  if (error || !websocket::is_upgrade(request)) return;
  preview_only_ = request.target().starts_with("/preview/");
  resource_only_ = request.target().starts_with("/resources/");
  socket_.next_layer().set_option(tcp::no_delay(true), error);
  if (error) return;
  socket_.accept(request, error);
  if (error) return;
  // Synchronous Beast writes must not pin an executor worker indefinitely when
  // one preview client stops reading. Other RGBD clients have separate workers.
  const int send_buffer = 262144;
  if (::setsockopt(socket_.next_layer().native_handle(), SOL_SOCKET, SO_SNDBUF, &send_buffer, sizeof(send_buffer)) != 0) return;
  open_.store(true);
  watchdog_ = std::thread([this] {
    std::unique_lock<std::mutex> lock(deadline_mutex_);
    while (!watchdog_stop_) {
      if (!deadline_armed_) {
        deadline_cv_.wait(lock, [this] { return watchdog_stop_ || deadline_armed_; });
        continue;
      }
      const auto generation = deadline_generation_;
      const auto at = deadline_;
      if (!deadline_cv_.wait_until(lock, at, [this, generation] {
            return watchdog_stop_ || !deadline_armed_ || deadline_generation_ != generation;
          })) {
        deadline_armed_ = false;
        // shutdown wakes a blocked write or a stalled direct handshake.
        // Both descriptors stay owned until after the watchdog has joined.
        interrupt();
      }
    }
  });
  if (resource_only_) {
    // One reader per owner, one request at a time. No subscription callbacks or
    // session-list membership; stalled bulk writes consume only this thread.
    const auto key = std::string(request.target().substr(11));
    if (key.size() != 36 || !bridge_->bind_resource(key, shared_from_this()) ||
        !send_direct(R"({"op":"resource_attached"})")) {
      open_.store(false);
      return;
    }
    socket_.read_message_max(1024 * 1024);
    while (open_ && rclcpp::ok()) {
      beast::flat_buffer buffer;
      socket_.read(buffer, error);
      if (error || !open_ || !socket_.got_text()) break;
      bridge_->handle(shared_from_this(), beast::buffers_to_string(buffer.data()));
    }
    open_.store(false);
    return;
  }
  if (preview_only_) {
    // No motor callbacks, topic broadcast membership or command dispatch.
    // Serialise the ACK ahead of the first preview without taking the owner write lock.
    std::unique_lock<std::mutex> lock(write_mutex_);
    const auto key = std::string(request.target().substr(9));
    if (key.size() != 36 || !bridge_->bind_preview(key, shared_from_this())) {
      open_.store(false);
      return;
    }
    WriteDeadline lease(*this, std::chrono::steady_clock::now() + std::chrono::seconds(2));
    socket_.text(true);
    std::string ack = R"({"op":"preview_attached")";
    if (request["X-Rebotarm-Preview"] == "qd1") {
      quic_preview_ = easy_debug_bridge::QuicPreview::listen();
      if (quic_preview_) {
        ack += ",\"quic\":" + quic_preview_->offer_json();
        quic_offered_.store(true);
      }
    }
    lan_ = request["X-Rebotarm-LAN"] == "ws2"
        ? easy_debug_bridge::LanPreview::offer(socket_.next_layer()) : nullptr;
    if (lan_) ack += ",\"lan\":" + lan_->json();
    ack += "}";
    socket_.write(asio::buffer(ack), error);
    if (error) { interrupt(); return; }
    if (lan_) {
      lan_socket_ = std::make_unique<easy_debug_bridge::LanPreview::Stream>(socket_.get_executor());
      if (!lan_->accept(*lan_socket_, lan_descriptor_, open_)) { interrupt(); return; }
      // Only the trusted tunnel carries QUIC credentials and the reusable
      // preview key. Its short-lived negotiation socket is no longer needed.
      ::shutdown(socket_.next_layer().native_handle(), SHUT_RDWR);
    }
    data_socket().read_message_max(1024);
    preview_attached_.store(true);
  } else {
    bridge_->add_session(shared_from_this());
  }
  std::thread writer([this] { drain(); });
  while (open_.load() && rclcpp::ok()) {
    if (lan_) {
      // No incoming application frames. Do not let a concurrent Beast read
      // auto-write a pong or close in the middle of an outgoing image.
      pollfd fd{lan_descriptor_.load(), POLLIN, 0};
      const int result = ::poll(&fd, 1, 500);
      if (result == 0 || (result < 0 && errno == EINTR)) continue;
      break;
    }
    beast::flat_buffer buffer;
    socket_.read(buffer, error);
    if (error || preview_only_ || !open_) break;
    bridge_->handle(shared_from_this(), beast::buffers_to_string(buffer.data()));
  }
  {
    std::lock_guard<std::mutex> lock(outbox_mutex_);
    open_.store(false);
  }
  {
    std::lock_guard<std::mutex> lock(resource_mutex_);
    if (auto channel = resource_.lock()) channel->interrupt();
  }
  ::shutdown(data_socket().next_layer().native_handle(), SHUT_RDWR);
  outbox_cv_.notify_one();
  writer.join();
  if (preview_only_) return;
  {
    std::lock_guard<std::mutex> lock(preview_mutex_);
    if (auto channel = preview_.lock()) {
      channel->interrupt();
    }
  }
  bridge_->remove_session(id());
}

class WebSocketServer {
 public:
  explicit WebSocketServer(std::shared_ptr<BridgeNode> bridge)
      : bridge_(std::move(bridge)), context_(1),
        acceptor_(context_, tcp::endpoint(asio::ip::make_address("127.0.0.1"), bridge_->port())) {
    acceptor_.non_blocking(true);
  }

  void start() {
    thread_ = std::thread([this] {
      RCLCPP_INFO(bridge_->get_logger(), "WebSocket listening on 127.0.0.1:%d", bridge_->port());
      while (rclcpp::ok()) {
        beast::error_code error;
        tcp::socket socket(context_);
        acceptor_.accept(socket, error);
        if (error == asio::error::would_block || error == asio::error::try_again) {
          std::this_thread::sleep_for(std::chrono::milliseconds(50));
          continue;
        }
        if (error) continue;
        auto session = std::make_shared<WebSocketSession>(std::move(socket), bridge_);
        std::thread([session] { session->run(); }).detach();
      }
    });
  }

  ~WebSocketServer() {
    beast::error_code error;
    acceptor_.close(error);
    if (thread_.joinable()) thread_.join();
  }

 private:
  std::shared_ptr<BridgeNode> bridge_;
  asio::io_context context_;
  tcp::acceptor acceptor_;
  std::thread thread_;
};

int main(int argc, char **argv) {
  rclcpp::init(argc, argv);
  auto node = std::make_shared<BridgeNode>();
  WebSocketServer server(node);
  server.start();
  rclcpp::executors::MultiThreadedExecutor executor;
  executor.add_node(node);
  executor.spin();
  rclcpp::shutdown();
  return 0;
}

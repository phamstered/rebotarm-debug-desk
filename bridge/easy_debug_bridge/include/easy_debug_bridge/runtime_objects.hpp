#pragma once
#include "easy_debug_bridge/object_detection.hpp"
#include <rebotarm_interfaces/msg/object_array.hpp>
#include <sensor_msgs/msg/camera_info.hpp>
#include <sensor_msgs/msg/image.hpp>
#include <deque>
#include <set>

namespace easy_debug_bridge {

// The detector chooses its own capture time. Join its observations to the
// original shared image buffers before the preview worker consumes a pair.
struct RuntimeObjects {
  using Array = rebotarm_interfaces::msg::ObjectArray;
  using Info = sensor_msgs::msg::CameraInfo::SharedPtr;
  using Images = std::deque<sensor_msgs::msg::Image::SharedPtr>;
  using Pair = std::optional<std::pair<size_t, size_t>>;
  static constexpr size_t history = 8;
  static constexpr auto fallback_delay = std::chrono::milliseconds(220);

  static int64_t ns(const builtin_interfaces::msg::Time &t) {
    if (t.sec <= 0 || t.nanosec >= 1000000000u) return 0;
    return int64_t(t.sec) * 1000000000LL + t.nanosec;
  }

  // Caller holds the owning session's receive mutex.
  void observe(const Array::ConstSharedPtr &msg) {
    if (generation == msg->generation && msg->sequence <= sequence) return;
    if (generation != msg->generation) ++epoch;
    generation = msg->generation;
    sequence = msg->sequence;
    latest.reset();
    if (!generation || !sequence || msg->header.frame_id != "base_link" ||
        msg->source_frame.empty() || msg->source_frame == "base_link" ||
        msg->header.stamp != msg->rgb_stamp || !ns(msg->rgb_stamp) || !ns(msg->depth_stamp) ||
        std::abs(ns(msg->rgb_stamp) - ns(msg->depth_stamp)) > 50000000 ||
        (msg->status != "ok" && msg->status != "empty" && msg->status != "no_table") ||
        (msg->status == "ok") != !msg->boxes.empty() || msg->boxes.size() > 20 ||
        msg->message.size() > 1024) {
      ++epoch;
      return;
    }
    latest = msg;
  }

  void camera_info(const Info &info) {
    infos.push_back(info);
    if (infos.size() > history) infos.pop_front();
  }

  Pair match(const Images &rgb, const Images &depth, int64_t now, Info &info,
             Array::ConstSharedPtr &result) const {
    if (!latest) return {};
    const auto color_ns = ns(latest->rgb_stamp);
    if (!usable_rgbd_stamp(color_ns, now, 0) || !usable_rgbd_stamp(ns(latest->depth_stamp), now, 0))
      return {};
    auto find = [&](const Images &queue, const auto &stamp) {
      return std::find_if(queue.begin(), queue.end(), [&](const auto &image) {
        return image->header.frame_id == latest->source_frame && image->header.stamp == stamp;
      });
    };
    const auto color = find(rgb, latest->rgb_stamp), range = find(depth, latest->depth_stamp);
    if (color == rgb.end() || range == depth.end()) return {};
    Info nearest;
    int64_t best = 50000000;
    for (const auto &candidate : infos) {
      const auto t = ns(candidate->header.stamp);
      const auto diff = std::abs(t - color_ns);
      if (candidate->header.frame_id == latest->source_frame && usable_rgbd_stamp(t, now, 0) &&
          diff <= best && candidate->width == (*color)->width && candidate->height == (*color)->height) {
        nearest = candidate;
        best = diff;
      }
    }
    if (!nearest) return {};
    info = nearest;
    result = latest;
    return std::make_pair(size_t(color-rgb.begin()), size_t(range-depth.begin()));
  }

  static bool same_pose(const geometry_msgs::msg::Transform &a, const geometry_msgs::msg::Transform &b) {
    const auto &u = a.translation, &v = b.translation;
    const auto &q = a.rotation, &r = b.rotation;
    const auto sign = q.x*r.x + q.y*r.y + q.z*r.z + q.w*r.w < 0 ? -1. : 1.;
    const auto close = [](double x, double y) { return std::abs(x-y) <= 1e-6; };
    return close(u.x,v.x) && close(u.y,v.y) && close(u.z,v.z) &&
        close(q.x,sign*r.x) && close(q.y,sign*r.y) && close(q.z,sign*r.z) && close(q.w,sign*r.w);
  }

  static std::string metadata(const Array::ConstSharedPtr &source,
                              const geometry_msgs::msg::Transform &tf, uint64_t frame) {
    auto error = [frame](const std::string &message) {
      return object_result_json({"error",message,{}},frame);
    };
    if (!source) return error("等待对应当前 RGBD 帧的 Runtime 检测结果");
    if (!same_pose(source->source_to_target, tf)) return error("Runtime 检测与相机采集时刻 TF 不一致");
    std::ostringstream out;
    out << "{\"status\":" << position_json_quote(source->status)
        << ",\"message\":" << position_json_quote(source->message) << ",\"frame_seq\":" << frame
        << ",\"runtime\":{\"generation\":\"" << source->generation << "\",\"sequence\":\""
        << source->sequence << "\"},\"items\":[";
    std::set<uint64_t> ids;
    for (const auto &box : source->boxes) {
      const auto &c = box.center;
      const auto &s = box.size;
      if (!box.id || box.id > 9007199254740991ULL || !ids.insert(box.id).second ||
          !box.point_count || box.point_count > 30000 ||
          !(std::abs(c.x) <= 3 && std::abs(c.y) <= 3 && std::abs(c.z) <= 3 &&
            s.x > 0 && s.x <= .5 && s.y > 0 && s.y <= .5 && s.z > 0 && s.z <= .5))
        return error("Runtime 检测数据无效");
      if (ids.size() > 1) out << ',';
      out << "{\"id\":" << box.id << ",\"object_id\":\"" << box.id << "\",\"center\":["
          << c.x << ',' << c.y << ',' << c.z << "],\"size\":[" << s.x << ',' << s.y << ',' << s.z
          << "],\"point_count\":" << box.point_count << '}';
    }
    return out.str() + "]}";
  }

  std::deque<Info> infos;
  Array::ConstSharedPtr latest;
  uint64_t generation{}, sequence{}, epoch{};
};
}  // namespace easy_debug_bridge

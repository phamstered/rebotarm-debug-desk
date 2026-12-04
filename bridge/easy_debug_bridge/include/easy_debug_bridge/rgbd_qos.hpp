#pragma once

#include <rclcpp/qos.hpp>

namespace easy_debug_bridge {

// Keep the publisher-compatible reliability selected from discovery. Forcing
// best-effort drops fragmented megapixel UDP frames even when the camera offers
// reliable delivery. Bound history and never replay retained images; downstream
// timestamp/TF freshness checks still reject obsolete frames.
inline rclcpp::QoS rgbd_stream_qos(rclcpp::QoS qos) {
  qos.keep_last(3).durability_volatile();
  return qos;
}

}  // namespace easy_debug_bridge

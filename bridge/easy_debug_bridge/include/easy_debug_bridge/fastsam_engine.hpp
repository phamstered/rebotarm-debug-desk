#pragma once

#include <memory>

#include "easy_debug_bridge/fastsam_masks.hpp"
#include "easy_debug_bridge/rgbd_core.hpp"

namespace easy_debug_bridge {

bool fastsam_supported();

// Keep alive in the subscription and in any outstanding detection job.
struct FastSamSession;
std::shared_ptr<FastSamSession> fastsam_session();

// Trusted local TensorRT plan. Returns masks for this exact image or throws.
std::vector<FastSamMask> fastsam_infer(FastSamSession& session, const std::string& path,
                                       const DownsampledImage& rgb, float confidence);

}  // namespace easy_debug_bridge

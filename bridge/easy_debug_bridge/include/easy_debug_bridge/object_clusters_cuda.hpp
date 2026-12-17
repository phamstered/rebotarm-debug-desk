#pragma once

#include <cstddef>

namespace easy_debug_bridge {
// Input is the four-float stride of PCL PointXYZ (w ignored). On success each
// point's label is the lowest original index in its Euclidean component.
// On failure discard the entire result and use PCL on the same cloud.
bool cuda_cluster_labels(const float *xyzw, std::size_t count, float tolerance, int *labels) noexcept;
}  // namespace easy_debug_bridge

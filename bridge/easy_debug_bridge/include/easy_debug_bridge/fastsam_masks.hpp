#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <numeric>
#include <stdexcept>
#include <utility>
#include <vector>

namespace easy_debug_bridge {
struct FastSamMask {
  float score;
  int x, y, width, height;      // Half-open rectangle in the original RGB image.
  std::vector<uint8_t> pixels;  // Cropped, row-major binary mask.
};

struct FastSamRect {
  int x, y, width, height;
};

// The resize and its inverse must agree on which side gets an odd pad pixel.
inline FastSamRect fastsam_letterbox(int side, int width, int height) {
  if (side < 32 || side > 2048 || side % 32 || width < 1 || height < 1 || width > 4096 || height > 4096)
    throw std::invalid_argument("Invalid FastSAM image or model dimensions");
  const double scale = double(side) / std::max(width, height);
  const int w = std::max(1, int(std::lround(width * scale)));
  const int h = std::max(1, int(std::lround(height * scale)));
  return {(side - w) / 2, (side - h) / 2, w, h};
}

namespace fastsam_detail {
struct Box {
  int index;
  float score, left, top, right, bottom;

  float area() const { return (right - left) * (bottom - top); }
  bool overlaps(const Box& other, float iou) const {
    const float w = std::min(right, other.right) - std::max(left, other.left);
    const float h = std::min(bottom, other.bottom) - std::max(top, other.top);
    return w > 0 && h > 0 && w * h > iou * (area() + other.area() - w * h);
  }
};

// Map pixel centres directly into the stride-4 prototypes, with
// align_corners=false. Clamp at the edge as in bilinear upsampling.
struct Sample {
  int lo, hi;
  float weight;
};

inline std::vector<Sample> samples(int start, int length, int size, int offset, int scaled, int dim) {
  std::vector<Sample> axis;
  axis.reserve(length);
  // Crop padding before resizing: use the coarsest 1-, 2- or 4-pixel
  // sampling grid on which both edges fall exactly between samples.
  const float inset = .5f * std::gcd(4, std::gcd(offset, scaled));
  for (int i = start; i < start + length; ++i) {
    const float u = std::clamp((i + .5f) * scaled / size, inset, scaled - inset);
    const float p = std::clamp((offset + u) * .25f - .5f, 0.f, float(dim - 1));
    axis.push_back({int(p), std::min(int(p) + 1, dim - 1), p - int(p)});
  }
  return axis;
}

inline bool decode_roi(FastSamMask& mask, const float* coeff, int stride, const float* proto, int dim, int width,
                       int height, const FastSamRect& pad) {
  const auto xs = samples(mask.x, mask.width, width, pad.x, pad.width, dim);
  const auto ys = samples(mask.y, mask.height, height, pad.y, pad.height, dim);
  const int left = xs.front().lo, top = ys.front().lo;
  const int w = xs.back().hi - left + 1, h = ys.back().hi - top + 1;
  // Only combine prototype cells sampled in this box. Each channel is
  // contiguous, so the innermost loop can be vectorized even on the CPU.
  std::vector<float> logits(w * h, 0);
  for (int c = 0; c < 32; ++c) {
    const float weight = coeff[c * stride];
    if (weight == 0) continue;
    for (int y = 0; y < h; ++y) {
      const float* row = proto + (c * dim + top + y) * dim + left;
      for (int x = 0; x < w; ++x) logits[y * w + x] += weight * row[x];
    }
  }
  mask.pixels.reserve(mask.width * mask.height);
  bool nonempty = false;
  for (const auto& y : ys) {
    const float* a = logits.data() + (y.lo - top) * w;
    const float* b = logits.data() + (y.hi - top) * w;
    for (const auto& x : xs) {
      const int i = x.lo - left, j = x.hi - left;
      const float upper = a[i] + x.weight * (a[j] - a[i]);
      const float lower = b[i] + x.weight * (b[j] - b[i]);
      const float value = upper + y.weight * (lower - upper);
      if (!std::isfinite(value)) throw std::runtime_error("Non-finite FastSAM mask logit");
      mask.pixels.push_back(value > 0);  // sigmoid(logit) > 0.5
      nonempty |= value > 0;
    }
  }
  return nonempty;
}
}  // namespace fastsam_detail

// Static FP32 output bindings [1,37,N] (cx,cy,w,h,score,32 coefficients)
// and [1,32,side/4,side/4]. The engine checks tensor types and sizes.
inline std::vector<FastSamMask> decode_fastsam(const float* detections, const float* prototypes, int side,
                                               int width, int height, float confidence = .35f, float iou = .7f) {
  using fastsam_detail::Box;
  const auto pad = fastsam_letterbox(side, width, height);
  if (!detections || !prototypes || !(confidence >= 0 && confidence <= 1) || !(iou >= 0 && iou <= 1))
    throw std::invalid_argument("Invalid FastSAM outputs or thresholds");
  const int n = 21 * (side / 32) * (side / 32);  // strides 8, 16, 32
  std::vector<Box> boxes;
  for (int i = 0; i < n; ++i) {
    const float score = detections[4 * n + i];
    if (!(score > confidence && score <= 1)) continue;
    const float cx = detections[i], cy = detections[n + i];
    const float w = detections[2 * n + i], h = detections[3 * n + i];
    if (!std::isfinite(cx) || !std::isfinite(cy) || !std::isfinite(w) || !std::isfinite(h)) continue;
    Box b{i,
          score,
          std::max(float(pad.x), cx - .5f * w),
          std::max(float(pad.y), cy - .5f * h),
          std::min(float(pad.x + pad.width), cx + .5f * w),
          std::min(float(pad.y + pad.height), cy + .5f * h)};
    if (b.left < b.right && b.top < b.bottom) boxes.push_back(b);
  }

  // Bound NMS comparisons, reconstruction time and cumulative output size.
  constexpr std::size_t max_candidates = 1024, max_instances = 64;
  int budget = 4096 * 4096;
  const std::size_t count = std::min(boxes.size(), max_candidates);
  std::partial_sort(boxes.begin(), boxes.begin() + count, boxes.end(), [](const Box& a, const Box& b) {
    return a.score == b.score ? a.index < b.index : a.score > b.score;
  });
  std::vector<Box> kept;
  std::vector<FastSamMask> masks;
  for (std::size_t i = 0; i < count && kept.size() < max_instances; ++i) {
    const auto& b = boxes[i];
    if (std::any_of(kept.begin(), kept.end(), [&](const Box& other) { return b.overlaps(other, iou); })) continue;
    const int x = int(std::floor((double(b.left) - pad.x) * width / pad.width));
    const int y = int(std::floor((double(b.top) - pad.y) * height / pad.height));
    const int right = int(std::ceil((double(b.right) - pad.x) * width / pad.width));
    const int bottom = int(std::ceil((double(b.bottom) - pad.y) * height / pad.height));
    FastSamMask mask{b.score, x, y, right - x, bottom - y, {}};
    const int pixels = mask.width * mask.height;
    if (pixels > budget) break;
    budget -= pixels;
    if (fastsam_detail::decode_roi(mask, detections + 5 * n + b.index, n, prototypes, side / 4, width, height,
                                   pad)) {
      kept.push_back(b);
      masks.push_back(std::move(mask));
    }
  }
  return masks;
}
}  // namespace easy_debug_bridge

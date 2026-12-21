#pragma once

#include <limits>

#include "object_detection.hpp"

namespace easy_debug_bridge {
// Work on camera neighbours before Euclidean clustering. Otherwise a thin
// chain of flying pixels can join distant objects through the background.
inline std::vector<int> tabletop_surfaces(const ObjectGrid &grid, const std::vector<ObjectPoint> &points,
                                         const std::array<double, 4> &plane, const ObjectConfig &config) {
  const auto count = grid.indices.size();
  if (!grid.width || !grid.height || count > std::numeric_limits<int>::max() ||
      grid.width > count || grid.height > count || count != grid.width * grid.height ||
      (!grid.colors.empty() && grid.colors.size() != count))
    throw std::runtime_error("Invalid sampled object grid");
  const int w = static_cast<int>(grid.width), h = static_cast<int>(grid.height);
  auto color_edge = [&](int i, int j) {
    if (grid.colors.empty()) return false;
    const auto &a = grid.colors[i], &b = grid.colors[j];
    // Subtract the common brightness change. A chromatic step larger than
    // a fifth of the channel range is evidence of a material boundary.
    const int r = a[0] - b[0], g = a[1] - b[1], blue = a[2] - b[2];
    return std::max({r, g, blue}) - std::min({r, g, blue}) > 255 / 5;
  };

  std::vector<double> height(count, -std::numeric_limits<double>::infinity());
  for (size_t i = 0; i < count; ++i) {
    if (grid.indices[i] < 0) continue;
    const auto &p = points.at(grid.indices[i]);
    height[i] = p[0] * plane[0] + p[1] * plane[1] + p[2] * plane[2] + plane[3];
  }

  // Keep corners (four compatible samples including the centre), remove
  // isolated returns and one-pixel bridges. Measure local flatness separately.
  enum : uint8_t { background, candidate, visited };
  std::vector<uint8_t> mask(count), flat(count), keep(count);
  const double step = std::min(config.cluster_tolerance_m, 2 * config.plane_distance_m);
  for (int y = 1; y < h - 1; ++y)
    for (int x = 1; x < w - 1; ++x) {
      const int i = y * w + x;
      if (height[i] < config.min_height_m || height[i] > config.max_height_m) continue;
      int support = 0, consistent = 0;
      for (int row : {-w, 0, w})
        for (int col : {-1, 0, 1}) {
          const int j = i + row + col;
          const double delta = std::abs(height[j] - height[i]);
          if (height[j] >= config.min_height_m && height[j] <= config.max_height_m && delta <= step)
            ++support;
          if (delta <= config.plane_distance_m && !color_edge(i, j)) ++consistent;
        }
      if (support >= 4) mask[i] = candidate;
      flat[i] = consistent >= 8;
    }

  std::vector<int> region;
  const double table_band = std::max(config.min_height_m, 2 * config.plane_distance_m);
  for (int seed = 0; seed < static_cast<int>(count); ++seed) {
    if (mask[seed] != candidate) continue;
    mask[seed] = visited;
    region.clear();
    region.push_back(seed);
    int left = w, right = 0, top = h, bottom = 0;
    int edges = 0, supported = 0, strong = 0, interior = 0;
    for (size_t j = 0; j < region.size(); ++j) {
      const int i = region[j], x = i % w, y = i / w;
      left = std::min(left, x);
      right = std::max(right, x);
      top = std::min(top, y);
      bottom = std::max(bottom, y);
      interior += flat[i];
      for (int d : {-w, -1, 1, w}) {
        const int next = i + d;
        if (mask[next] != background && std::abs(height[next] - height[i]) <= config.cluster_tolerance_m &&
            !color_edge(i, next)) {
          if (mask[next] == candidate) {
            mask[next] = visited;
            region.push_back(next);
          }
          continue;
        }
        ++edges;
        // Look past a narrow depth transition for an actual return near the
        // table. Missing depth and out-of-ROI pixels cannot support an edge.
        const int room = d == -w ? y : d == w ? h - 1 - y : d == -1 ? x : w - 1 - x;
        for (int n = 1; n <= std::min(3, room); ++n) {
          const int outside = i + n * d;
          const double drop = height[i] - height[outside];
          if (std::abs(height[outside]) > table_band || drop < config.min_height_m) continue;
          ++supported;
          if (drop >= config.min_height_m + 4 * config.plane_distance_m || color_edge(i, outside)) ++strong;
          break;
        }
      }
    }
    if (left == 1 || right == w - 2 || top == 1 || bottom == h - 2) continue;
    // Normalize by the enclosing perimeter so small holes do not inflate
    // the required support. Low, uniform objects need a clean depth step.
    const int width = right - left + 1, height_px = bottom - top + 1;
    const int perimeter = 2 * (width + height_px);
    const double fill = double(region.size()) / (width * height_px);
    const double flat_fraction = double(interior) / region.size();
    if (fill < .4 || supported < .6 * perimeter) continue;
    if (strong < .5 * perimeter &&
        (supported < .9 * perimeter || flat_fraction < .5 || edges > 1.5 * perimeter)) continue;
    if (flat_fraction < .4 && !(flat_fraction >= .25 && strong >= .8 * perimeter)) continue;

    // Restore one observed side sample next to a supported face. Never grow
    // recursively, cross a colour edge, fill a hole or invent a bottom plane.
    for (int i : region) {
      keep[i] = 1;
      for (int d : {-w, -1, 1, w}) {
        const int other = i + d;
        if (mask[other] == background && height[other] >= config.min_height_m && height[other] <= height[i] &&
            height[i] - height[other] <= config.cluster_tolerance_m && !color_edge(i, other))
          keep[other] = 1;
      }
    }
  }

  std::vector<int> accepted;
  for (size_t i = 0; i < count; ++i)
    if (keep[i]) accepted.push_back(grid.indices[i]);
  return accepted;
}
}  // namespace easy_debug_bridge

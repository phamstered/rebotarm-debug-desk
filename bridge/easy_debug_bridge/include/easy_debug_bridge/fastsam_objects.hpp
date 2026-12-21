#pragma once

#include <set>

#include "fastsam_masks.hpp"
#include "object_detection.hpp"

namespace easy_debug_bridge {
// FastSAM can propose a whole assembly as well as individual faces. Work in
// score order and never reuse a measured point for a second object.
inline ObjectResult fastsam_objects(const std::vector<FastSamMask>& masks, uint32_t width, uint32_t height,
                                    const ObjectGrid& grid, const std::vector<ObjectPoint>& points,
                                    const std::array<double, 4>& plane, const ObjectConfig& c) {
  ObjectResult out{"empty", "FastSAM 未找到有足够深度支持的独立物体", {}, ClusterBackend::FastSam};
  const int stride = object_stride(width, height);
  if (!width || !height || width > 4096 || height > 4096 || (width + stride - 1) / stride != grid.width ||
      (height + stride - 1) / stride != grid.height || grid.indices.size() != grid.width * grid.height)
    throw std::runtime_error("FastSAM RGB 与深度网格不匹配");
  const int w = grid.width, h = grid.height;
  const auto count = grid.indices.size();
  std::vector<double> elevation(count, -INFINITY);
  for (size_t i = 0; i < count; ++i) {
    if (grid.indices[i] < 0) continue;
    const auto& p = points.at(grid.indices[i]);
    elevation[i] = p[0] * plane[0] + p[1] * plane[1] + p[2] * plane[2] + plane[3];
  }
  std::vector<uint8_t> used(count), inside(count), visited(count);
  const double table_band = std::max(c.min_height_m, 3 * c.plane_distance_m);
  const double radius2 = c.cluster_tolerance_m * c.cluster_tolerance_m;
  const auto point = [&](int i) -> const ObjectPoint& { return points[grid.indices[i]]; };
  const auto distance2 = [&](int i, int j) {
    const auto &a = point(i), &b = point(j);
    const double dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
    return dx * dx + dy * dy + dz * dz;
  };
  const std::array<int, 8> neighbours8{-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1};
  for (const auto& mask : masks) {
    if (mask.x < 0 || mask.y < 0 || mask.width <= 0 || mask.height <= 0 || mask.x > int(width) - mask.width ||
        mask.y > int(height) - mask.height || mask.pixels.size() != size_t(mask.width) * mask.height)
      throw std::runtime_error("FastSAM 掩膜尺寸无效");
    // A clipped object has an unknown centre. Ignore it and large background masks.
    const int margin = std::max(stride, std::max(mask.width, mask.height) / 10);
    if (mask.x < margin || mask.y < margin || mask.x + mask.width > int(width) - margin ||
        mask.y + mask.height > int(height) - margin)
      continue;
    std::fill(inside.begin(), inside.end(), 0);
    std::fill(visited.begin(), visited.end(), 0);
    std::vector<int> seeds;
    int area = 0, overlap = 0;
    for (int y = (mask.y + stride - 1) / stride; y * stride < mask.y + mask.height; ++y) {
      for (int x = (mask.x + stride - 1) / stride; x * stride < mask.x + mask.width; ++x) {
        if (!mask.pixels[(y * stride - mask.y) * mask.width + x * stride - mask.x]) continue;
        int i = y * w + x;
        inside[i] = 1;
        ++area;
        overlap += used[i];
        if (!used[i] && elevation[i] >= c.min_height_m && elevation[i] <= c.max_height_m) seeds.push_back(i);
      }
    }
    if (overlap * 5 > area || int(seeds.size()) < c.min_cluster_points || int(seeds.size()) * 2 < area) continue;

    // Retain one coherent depth surface. Never join separated returns across a
    // hole, including when the model groups two objects into one mask.
    std::vector<int> region, best;
    for (int seed : seeds) {
      if (visited[seed]) continue;
      visited[seed] = 1;
      region.assign(1, seed);
      for (size_t j = 0; j < region.size(); ++j) {
        const int i = region[j];
        for (int offset : neighbours8) {
          const int n = i + offset;
          if (!inside[n] || used[n] || visited[n] || elevation[n] < c.min_height_m ||
              elevation[n] > c.max_height_m)
            continue;
          // Allow a noisy transition between faces, then require local
          // support at the tighter clustering radius for each output point.
          if (distance2(i, n) > 4 * radius2) continue;
          visited[n] = 1;
          region.push_back(n);
        }
      }
      if (region.size() > best.size()) best.swap(region);
    }
    // The dominant component must cover 40% of the mask and 70% of
    // raised samples. Reject a split where either part could be the target.
    if (int(best.size()) < c.min_cluster_points || int(best.size()) * 5 < 2 * area ||
        best.size() * 10 < seeds.size() * 7)
      continue;

    // Require measured table returns outside the silhouette. Stop at a raised
    // neighbour so a face inside a larger raised surface cannot see through it.
    int supports = 0;
    for (int i : seeds) {
      const int x = i % w, y = i / w;
      for (int d : {-w, -1, 1, w}) {
        if (inside[i + d]) continue;
        const int room = d == -w ? y : d == w ? h - 1 - y : d == -1 ? x : w - 1 - x;
        for (int n = 1; n <= std::min(5, room); ++n) {
          const int other = i + d * n;
          if (inside[other] || elevation[other] > table_band) break;
          if (std::abs(elevation[other]) <= table_band && elevation[i] - elevation[other] >= c.min_height_m) {
            ++supports;
            break;
          }
        }
      }
    }
    if (supports < std::max(5, (mask.width + mask.height) / (8 * stride))) continue;
    std::set<std::array<int, 3>> voxels;
    std::array<std::vector<double>, 3> coords;
    for (int i : best) {
      const auto& p = point(i);
      int neighbours = 0;
      for (int d : neighbours8) {
        if (visited[i + d] && distance2(i, i + d) <= radius2) ++neighbours;
      }
      if (neighbours < 3) continue;
      std::array<int, 3> key;
      for (int a = 0; a < 3; ++a) key[a] = int(std::floor(p[a] / c.voxel_m));
      voxels.insert(key);
      for (int a = 0; a < 3; ++a) coords[a].push_back(p[a]);
    }
    if (int(voxels.size()) < c.min_cluster_points || int(coords[0].size()) * 4 < area) continue;
    // Voxel count gates density. Use the entire supported XY outline to
    // avoid shrinking rotated corners. Trim isolated spikes in Z only.
    ObjectBox box;
    box.point_count = voxels.size();
    for (int a = 0; a < 3; ++a) {
      auto& axis = coords[a];
      std::sort(axis.begin(), axis.end());
      const auto trim = a == 2 ? axis.size() / 50 : 0;
      const double lo = axis.front(), hi = axis[axis.size() - 1 - trim];
      box.center[a] = (lo + hi) / 2;
      box.size[a] = std::max(c.voxel_m, hi - lo);
    }
    if (*std::max_element(box.size.begin(), box.size.end()) > c.max_extent_m) continue;
    for (int i : seeds) used[i] = 1;
    out.items.push_back(box);
    if (out.items.size() == 20) break;
  }
  if (!out.items.empty()) {
    out.status = "ok";
    out.message = "FastSAM 同帧深度包围盒";
  }
  return out;
}
}  // namespace easy_debug_bridge

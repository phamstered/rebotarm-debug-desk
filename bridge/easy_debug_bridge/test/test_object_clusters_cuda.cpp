#include "easy_debug_bridge/object_clusters_cuda.hpp"
#include "easy_debug_bridge/object_detection.hpp"

#include <cuda_runtime_api.h>

#include <algorithm>
#include <array>
#include <cassert>
#include <cmath>
#include <iostream>
#include <limits>
#include <random>
#include <vector>

namespace {
using Point = std::array<float, 4>;
using easy_debug_bridge::cuda_cluster_labels;

// Independent all-pairs breadth-first reference. The first seed in each
// component must be the CUDA label even when input order changes.
std::vector<int> reference(const std::vector<Point> &points, float tolerance) {
  std::vector<int> labels(points.size(), -1);
  for (int seed = 0; seed < static_cast<int>(points.size()); ++seed) {
    if (labels[seed] != -1) continue;
    std::vector<int> queue{seed};
    labels[seed] = seed;
    for (size_t head = 0; head < queue.size(); ++head) {
      const auto &p = points[queue[head]];
      for (int j = 0; j < static_cast<int>(points.size()); ++j) {
        if (labels[j] != -1) continue;
        const auto &q = points[j];
        const float x = p[0] - q[0], y = p[1] - q[1], z = p[2] - q[2];
        if (x * x + y * y + z * z < tolerance * tolerance) {
          labels[j] = seed;
          queue.push_back(j);
        }
      }
    }
  }
  return labels;
}

void check(const std::vector<Point> &points, float tolerance) {
  std::vector<int> labels(points.size(), -1);
  assert(cuda_cluster_labels(points.front().data(), points.size(), tolerance, labels.data()));
  assert(labels == reference(points, tolerance));
}
}  // namespace

int main() {
  int devices = 0;
  const auto result = cudaGetDeviceCount(&devices);
  if (result == cudaErrorNoDevice || result == cudaErrorInsufficientDriver ||
      (result == cudaSuccess && devices == 0)) {
    std::cout << "SKIP: no usable CUDA device\n";
    return 77;
  }
  assert(result == cudaSuccess);
  // A CUDA-capable build must use the accelerator through the actual PCL
  // integration as well as through direct calls to the kernel wrapper.
  std::vector<easy_debug_bridge::ObjectPoint> scene;
  for (int x = -30; x <= 30; ++x)
    for (int y = -30; y <= 30; ++y) scene.push_back({x * .006, y * .006, -.15});
  for (int x = 0; x < 10; ++x)
    for (int y = 0; y < 10; ++y) scene.push_back({x * .006, y * .006, -.08});
  auto boxes = easy_debug_bridge::detect_objects(scene, {});
  assert(boxes.backend == easy_debug_bridge::ClusterBackend::Cuda && boxes.items.size() == 1);
  const float r = .015f;
  const float nan = std::numeric_limits<float>::quiet_NaN();
  const Point origin{0, 0, 0, nan};
  check({origin}, r);
  check({origin, {r, 0, 0, 1}}, r);
  check({origin, {0, std::nextafter(r, 0.f), 0, 1}}, r);
  check({origin, {0, 0, -std::nextafter(r, 1.f), 1}}, r);
  check({origin, origin, {-.008f, -.008f, -.008f, 0}, {.008f, .008f, .008f, 0}}, r);
  // Two distant cells with the same hash (opposite signs in two axes).
  check({{.018f, .018f, 0, 1}, {-.009f, -.009f, 0, 1}}, r);

  std::mt19937 random(442);
  for (float tolerance : {.005f, .015f, .05f}) {
    std::vector<Point> points;
    std::uniform_real_distribution<float> value(-6 * tolerance, 6 * tolerance);
    for (int i = 0; i < 720; ++i) points.push_back({value(random), value(random), value(random), 1});
    for (int i = 0; i < 5; ++i) {
      std::shuffle(points.begin(), points.end(), random);
      check(points, tolerance);
    }
  }

  // One large component spanning blocks, with many possible concurrent joins.
  std::vector<Point> grid;
  for (int i = 0; i < 30000; ++i) grid.push_back({(i % 300) * .004f, (i / 300) * .004f, 0, 1});
  std::vector<int> labels(grid.size());
  for (int run = 0; run < 4; ++run) {
    std::shuffle(grid.begin(), grid.end(), random);
    std::fill(labels.begin(), labels.end(), -1);
    assert(cuda_cluster_labels(grid.front().data(), grid.size(), .005f, labels.data()));
    assert(std::all_of(labels.begin(), labels.end(), [](int label) { return label == 0; }));
  }

  assert(!cuda_cluster_labels(nullptr, 1, r, labels.data()));
  assert(!cuda_cluster_labels(origin.data(), 1, r, nullptr));
  assert(!cuda_cluster_labels(origin.data(), 30001, r, labels.data()));
  assert(!cuda_cluster_labels(origin.data(), 1, nan, labels.data()));
  const Point bad{nan, 0, 0, 1};
  assert(!cuda_cluster_labels(bad.data(), 1, r, labels.data()));
  std::fill(grid.begin(), grid.end(), origin);
  assert(!cuda_cluster_labels(grid.front().data(), grid.size(), r, labels.data()));
  check({origin, {1, 0, 0, 1}}, r);
  std::cout << "PASS: CUDA Euclidean labels, boundaries, overflow and recovery\n";
}

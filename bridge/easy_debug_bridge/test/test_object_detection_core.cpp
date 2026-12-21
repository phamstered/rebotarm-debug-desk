#include <cassert>
#include <iostream>

#include "easy_debug_bridge/fastsam_objects.hpp"
#include "easy_debug_bridge/object_worker.hpp"
#include "easy_debug_bridge/object_surface.hpp"
using namespace easy_debug_bridge;
static void test_surfaces() {
  constexpr int w = 64, h = 40;
  DownsampledImage depth{w, h, w * 2, "16UC1", 0, {}}, color{w, h, w * 3, "bgr8", 0, {}};
  depth.data.resize(w * h * 2);
  color.data.assign(w * h * 3, 200);
  auto patch = [&](int x0, int y0, int width, int height, int mm, uint8_t blue = 200) {
    for (int y = y0; y < y0 + height; ++y)
      for (int x = x0; x < x0 + width; ++x) {
        int i = y * w + x;
        depth.data[i * 2] = mm & 255;
        depth.data[i * 2 + 1] = mm >> 8;
        color.data[i * 3] = blue;
      }
  };
  ObjectConfig config;
  ObjectGrid grid;
  auto observe = [&] {
    auto points = object_points(depth, {100, 0, 32, 0, 100, 20, 0, 0, 1}, {0, 0, .5},
                                {1, 0, 0, 0}, config, &grid, &color);
    return tabletop_surfaces(grid, points, {0, 0, 1, 0}, config);
  };
  patch(0, 0, w, h, 500);
  patch(0, 8, 14, 12, 250);        // A clipped near-camera finger.
  patch(20, 5, 1, 1, 420);         // Isolated flying pixel.
  patch(26, 3, 20, 1, 453);        // A narrow raised streak.
  assert(observe().empty());
  patch(22, 12, 10, 12, 450, 25);
  patch(45, 12, 10, 12, 450, 25);
  patch(32, 17, 13, 1, 449);       // A bridge within the Euclidean tolerance.
  patch(25, 15, 1, 1, 0);          // Missing data cannot be synthesized.
  auto kept = observe();
  assert(grid.indices[15 * w + 25] == -1 && grid.colors[12 * w + 22][0] == 25);
  assert(kept.size() == 239 && std::is_sorted(kept.begin(), kept.end()));
  assert(std::find(kept.begin(), kept.end(), grid.indices[17 * w + 38]) == kept.end());

  // A colour transition may separate a coherent step from a clipped
  // neighbour even when the two have indistinguishable depth.
  patch(0, 0, w, h, 500);
  patch(0, 12, 35, 10, 450);
  assert(observe().empty());
  patch(25, 12, 10, 10, 450, 25);
  assert(observe().size() == 100);
  // Small but well-defined steps on an untextured surface still qualify.
  patch(0, 0, w, h, 500);
  patch(20, 10, 12, 12, 485);
  color.encoding = "mono8";
  assert(observe().size() == 144 && grid.colors.empty());
  patch(16, 6, 20, 20, 0);
  patch(20, 10, 12, 12, 445);
  assert(observe().empty());  // No evidence of the surrounding table.
}

static void test_fastsam_objects() {
  // Two adjacent raised patches have no depth step between them. Only
  // the instance masks separate them. A duplicate proposal must not add a box.
  const int w = 48, h = 36;
  ObjectGrid grid{w, h, {}, {}};
  std::vector<ObjectPoint> points;
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      grid.indices.push_back(int(points.size()));
      points.push_back({x * .006, y * .006, x >= 12 && x < 32 && y >= 10 && y < 20 ? .05 : 0.});
    }
  }
  FastSamMask a{.95f, 12, 10, 10, 10, std::vector<uint8_t>(100, 1)};
  auto b = a;
  b.x += 10;
  const ObjectConfig cfg;
  auto observe = [&](std::vector<FastSamMask> masks) {
    return fastsam_objects(masks, w, h, grid, points, {0, 0, 1, 0}, cfg);
  };
  auto result = observe({a, b, a});
  assert(result.backend == ClusterBackend::FastSam && result.status == "ok" && result.items.size() == 2);
  assert(result.items[0].point_count == 100 && result.items[1].point_count == 100);
  assert(std::abs(result.items[1].center[0] - result.items[0].center[0] - .06) < 1e-6);
  assert(observe({}).items.empty());
  auto table = a;
  table.y = 21;
  assert(observe({table}).items.empty());
  auto clipped = a;
  clipped.y = 0;
  clipped.height = 20;
  clipped.pixels.assign(200, 1);
  assert(observe({clipped}).items.empty());
  auto bad = a;
  bad.pixels.pop_back();
  bool rejected = false;
  try { observe({bad}); } catch (const std::runtime_error &) { rejected = true; }
  assert(rejected);
  // A stray return cannot move the box. Two disjoint equal halves cannot
  // determine one reliable centre. A mask without depth never emits a box.
  const int outlier = 14*w + 16;
  points[outlier][2] = .2;
  result = observe({a});
  assert(result.items.size() == 1 && result.items[0].point_count == 99);
  assert(std::abs(result.items[0].center[2] - .05) < 1e-6);
  points[outlier][2] = .05;
  for (int y = 10; y < 20; ++y)
    grid.indices[y*w + 17] = -1;
  assert(observe({a}).items.empty());  // 50 vs 40 points is ambiguous.
  for (int y = 10; y < 20; ++y) grid.indices[y*w + 16] = -1;
  assert(observe({a}).items.empty());
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      grid.indices[y*w+x] = y*w+x;
      points[y*w+x][2] = std::abs(x-24)+std::abs(y-18) <= 10 ? .05 : 0.;
    }
  }
  FastSamMask diamond{.95f,14,8,21,21,{}};
  for (int y = -10; y <= 10; ++y)
    for (int x = -10; x <= 10; ++x)
      diamond.pixels.push_back(std::abs(x)+std::abs(y) <= 10);
  result = observe({diamond});
  assert(result.items.size() == 1);
  for (int i : {0,1}) assert(std::abs(result.items.front().size[i] - .12) < 1e-6);
  for (auto &v : points) v[2] = .05;
  assert(observe({diamond}).items.empty());  // Surrounded by raised material.
  for (auto &i : grid.indices) i = -1;
  assert(observe({a, b}).items.empty());
}

int main() {
  test_fastsam_objects();
  test_surfaces();
  {
    using Clock = std::chrono::steady_clock;
    ObjectWorker detector;
    std::promise<void> gate;
    auto delayed = detector.submit(ObjectWorker::Job([&] {
      gate.get_future().wait();
      return ObjectResult{"ok", "", {ObjectBox{44}}};
    }));
    auto missed = frame_objects(delayed, Clock::now());
    assert(missed.status == "error" && missed.items.empty());
    auto busy = detector.submit(ObjectWorker::Job([] { return ObjectResult{}; }));
    assert(!busy.valid() && frame_objects(busy, Clock::now()).items.empty());
    gate.set_value();
    // A discarded, late frame must not populate the next request.
    delayed.wait();
    auto next = detector.submit([] { return ObjectResult{"ok", "", {ObjectBox{45}}}; });
    const auto end = Clock::now() + std::chrono::seconds(2);
    auto result = frame_objects(next, end);
    assert(result.status == "ok" && result.items.size() == 1 && result.items[0].id == 45);
    auto expired = detector.submit([] { return ObjectResult{"ok", "", {ObjectBox{46}}}; });
    expired.wait();
    assert(frame_objects(expired, Clock::time_point{}).status == "error");
    auto error = detector.submit([]() -> ObjectResult { throw std::runtime_error("detector failed"); });
    bool propagated = false;
    try { error.get(); } catch (const std::runtime_error &) { propagated = true; }
    assert(propagated);
  }
  ObjectConfig config;
  config.roi_min = {-2, -2, -2};
  config.roi_max = {2, 2, 2};
  DownsampledImage image{2, 1, 4, "16UC1", 0, {0xe8, 0x03, 0, 0}};
  std::array<double, 9> k{100, 0, .5, 0, 100, .5, 0, 0, 1};
  auto points = object_points(image, k, {.1, .2, 1}, {1, 0, 0, 0}, config);
  assert(points.size() == 1 && std::abs(points[0][0] - .1) < 1e-6 && std::abs(points[0][2]) < 1e-6);
  image.is_bigendian = 1;
  image.data = {3, 232, 0, 0};
  assert(object_points(image, k, {0, 0, 0}, {0, 0, 0, 1}, config)[0][2] == 1);
  image.encoding = "32FC1";
  image.width = 1;
  image.data = {0x3f, 0x80, 0, 0};
  assert(object_points(image, k, {0, 0, 0}, {0, 0, 0, 1}, config)[0][2] == 1);
  image.data = {0x7f, 0xc0, 0, 0};
  assert(object_points(image, k, {0, 0, 0}, {0, 0, 0, 1}, config).empty());
  bool rejected = false;
  try {
    k[0] = 0;
    object_points(image, k, {0, 0, 0}, {0, 0, 0, 1}, config);
  } catch (...) {
    rejected = true;
  }
  assert(rejected);
  const std::vector<ObjectBox> scene{{0, {0, 0, 0}, {.05, .05, .05}, 50},
                                     {0, {.2, 0, 0}, {.05, .05, .05}, 50}};
  ObjectTracker tracker;
  int64_t stamp = 1000000000;
  auto frame = [&](std::vector<ObjectBox> input, int64_t advance = 100000000) {
    stamp += advance;
    tracker.assign(input, stamp);
    return input;
  };
  assert(frame(scene).empty());
  assert(frame(scene).empty());
  auto boxes = frame(scene);
  assert(boxes.size() == 2);
  const auto first = boxes[0].id, second = boxes[1].id;
  auto reversed = scene;
  std::reverse(reversed.begin(), reversed.end());
  reversed[1].center[0] = .015;
  boxes = frame(reversed);
  assert(boxes[0].id == second && boxes[1].id == first);
  assert(std::abs(boxes[1].center[0] - .015) < 1e-12);  // Output remains measured, not smoothed.
  assert(frame({}).empty());
  assert(frame({}).empty());
  boxes = frame(scene, 600000000);
  assert(boxes[0].id == first && boxes[1].id == second);
  assert(frame(scene, 1600000000).empty());
  assert(frame(scene).empty());
  boxes = frame(scene);
  assert(boxes[0].id != first);
  tracker.clear();
  assert(frame(scene).empty());
  // One-frame flicker never allocates a public ID; confirmation requires consecutive hits.
  ObjectTracker noise;
  std::vector<ObjectBox> one{scene[0]}, none;
  for (int i = 0; i < 10; ++i) {
    auto input = one;
    noise.assign(input, stamp += 100000000);
    assert(input.empty());
    noise.assign(none, stamp += 100000000);
  }
  for (int i = 0; i < 3; ++i) {
    boxes = one;
    noise.assign(boxes, stamp += 100000000);
  }
  assert(boxes.size() == 1 && boxes[0].id == 1);
  // A backwards timestamp starts a fresh track and cannot resurrect the old ID.
  auto old = boxes[0].id;
  boxes = one;
  noise.assign(boxes, 1);
  assert(boxes.empty());
  boxes = one;
  noise.assign(boxes, 2);
  boxes = one;
  noise.assign(boxes, 3);
  assert(boxes[0].id != old);
  // Global association preserves both IDs where greedy nearest-first would steal a match.
  ObjectTracker global;
  auto pair = scene;
  pair[1].center[0] = .09;
  for (int i = 0; i < 3; ++i) {
    boxes = pair;
    global.assign(boxes, 1000000000 + i * 100000000LL);
  }
  auto id0 = boxes[0].id, id1 = boxes[1].id;
  auto ambiguous = pair;
  ambiguous[0].center[0] = .04;
  ambiguous[1].center[0] = -.07;
  boxes = ambiguous;
  global.assign(boxes, 1400000000);
  assert(boxes.size() == 2 && boxes[0].id == id1 && boxes[1].id == id0);
  // Churn is bounded and eventually expires; new stationary observations can recover.
  for (int i = 0; i < 100; ++i) {
    boxes = scene;
    boxes[0].center[0] = i % 2 ? 1. : -1.;
    global.assign(boxes, 2000000000LL + i * 100000000LL);
  }
  for (int i = 0; i < 3; ++i) {
    boxes = scene;
    global.assign(boxes, 20000000000LL + i * 100000000LL);
  }
  assert(boxes.size() == 2);
  std::cout << "Object projection/tracking tests passed\n";
}

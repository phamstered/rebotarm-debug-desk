#include "easy_debug_bridge/fastsam_masks.hpp"

#include <cassert>
#include <limits>

using namespace easy_debug_bridge;

namespace {
struct Model {
  int side, n, plane;
  std::vector<float> detections, proto;
  explicit Model(int size = 32)
      : side(size),
        n(21 * (size / 32) * (size / 32)),
        plane(size * size / 16),
        detections(37 * n),
        proto(32 * plane) {
    std::fill_n(proto.begin(), plane, 1.f);
  }

  void anchor(int i, float cx, float cy, float w, float h, float score) {
    detections[i] = cx;
    detections[n + i] = cy;
    detections[2 * n + i] = w;
    detections[3 * n + i] = h;
    detections[4 * n + i] = score;
    detections[5 * n + i] = 1;
  }

  std::vector<FastSamMask> decode(int width = 32, int height = 32) const {
    return decode_fastsam(detections.data(), proto.data(), side, width, height);
  }
};

template <typename E, typename F>
void expect_error(F call) {
  try {
    call();
  } catch (const E&) {
    return;
  }
  assert(false);
}

void letterbox() {
  Model m;
  auto pad = fastsam_letterbox(32, 20, 13);
  assert(pad.width == 32 && pad.height == 21 && pad.x == 0 && pad.y == 5);
  m.anchor(0, 12, 2, 12, 6, .95f);  // entirely in the top padding
  m.anchor(1, 16, 16, 16, 28, .8f);
  const auto masks = m.decode(20, 13);
  assert(masks.size() == 1);
  const auto& r = masks.front();
  assert(r.x == 5 && r.width == 10 && r.y == 0 && r.height == 13);
  assert(r.pixels == std::vector<uint8_t>(130, 1));

  // Padding logits must not leak into the top or bottom image row.
  Model padded;
  padded.anchor(0, 16, 16, 32, 32, .9f);
  std::fill_n(padded.proto.begin(), 8, -100.f);
  std::fill_n(padded.proto.begin() + 56, 8, -100.f);
  const auto full = padded.decode(32, 24);
  assert(full.size() == 1 && full[0].pixels == std::vector<uint8_t>(32 * 24, 1));

  Model portrait;
  portrait.anchor(0, 5, 16, 4, 16, .8f);
  const auto vertical = portrait.decode(13, 20);
  assert(vertical.size() == 1);
  const auto& v = vertical.front();
  assert(v.x == 0 && v.width == 2 && v.y == 5 && v.height == 10);
}

void interpolation() {
  Model m;
  // Exercise the final coefficient of the final anchor. Combine channels
  // into a 1 to -3 logit step: interpolation moves the cutoff one pixel.
  m.anchor(m.n - 1, 16, 6.5f, 10, 3, .8f);
  m.detections.back() = -2;
  for (int i = 0; i < m.plane; ++i) m.proto[31 * m.plane + i] = i % 8 < 4 ? 0 : 2;
  auto masks = m.decode();
  assert(masks.size() == 1);
  const auto& r = masks.front();
  assert(r.x == 11 && r.y == 5 && r.width == 10 && r.height == 3);
  for (int i = 0; i < 30; ++i) assert(r.pixels.at(i) == (i % 10 < 4));
  std::fill(m.proto.begin(), m.proto.end(), 0);
  assert(m.decode().empty());
}

void suppression() {
  Model m;
  m.anchor(0, 5, 5, 8, 8, .7f);
  m.anchor(1, 6, 5, 8, 8, .9f);  // IoU 7/9 with the first
  m.anchor(2, 22, 5, 4, 6, .35f);
  m.anchor(3, 11, 5, 8, 8, .6f);
  auto masks = m.decode();
  assert(masks.size() == 2 && masks[0].score == .9f && masks[1].score == .6f);
  masks = decode_fastsam(m.detections.data(), m.proto.data(), 32, 32, 32, .3f, .8f);
  assert(masks.size() == 4 && masks.back().score == .35f);

  Model empty;
  empty.anchor(0, 8, 8, 8, 8, .95f);
  empty.anchor(1, 8, 8, 8, 8, .9f);
  empty.detections[5 * empty.n] = 0;
  masks = empty.decode();
  assert(masks.size() == 1 && masks[0].score == .9f);

  Model many(320);
  for (int i = 0; i < 1025; ++i) many.anchor(i, 4 + i % 40 * 8, 4 + i / 40 * 8, 8, 8, .7f);
  many.anchor(many.n - 1, 319, 319, 4, 4, .95f);
  masks = many.decode(320, 320);
  assert(masks.size() == 64 && masks[0].score == .95f && masks[1].x == 0);
  assert(masks[0].x == 317 && masks[0].width == 3 && masks[0].pixels.size() == 9);
}

void malformed() {
  const float nan = std::numeric_limits<float>::quiet_NaN();
  const float inf = std::numeric_limits<float>::infinity();
  Model m;
  m.anchor(0, nan, 16, 8, 8, .95f);
  m.anchor(1, 16, 16, 8, inf, .95f);
  m.anchor(2, 16, 16, 8, 8, nan);
  m.anchor(3, 16, 16, -1, 8, .95f);
  m.anchor(4, 16, 16, 8, 8, 2);
  assert(m.decode().empty());
  expect_error<std::invalid_argument>([&] { m.decode(0, 5); });
  expect_error<std::invalid_argument>([&] { m.decode(3, 4097); });
  expect_error<std::invalid_argument>([] { fastsam_letterbox(33, 2, 2); });
  expect_error<std::invalid_argument>([&] { decode_fastsam(nullptr, m.proto.data(), 32, 1, 1); });
  expect_error<std::invalid_argument>(
      [&] { decode_fastsam(m.detections.data(), m.proto.data(), 32, 1, 1, nan); });
  m.anchor(5, 16, 16, 32, 32, .9f);
  m.proto[0] = nan;
  expect_error<std::runtime_error>([&] { m.decode(); });
}
}  // namespace

int main() {
  letterbox();
  interpolation();
  suppression();
  malformed();
}

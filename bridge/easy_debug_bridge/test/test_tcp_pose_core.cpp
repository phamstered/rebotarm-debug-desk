#include "easy_debug_bridge/tcp_pose_core.hpp"
#include "easy_debug_bridge/jog_core.hpp"
#include <cassert>
#include <limits>
using namespace easy_debug_bridge;
namespace {
template<class F> bool rejects(F f) { try { f(); } catch (const std::exception &) { return true; } return false; }
void near(double a, double b, double epsilon = 1e-12) { assert(std::abs(a-b) < epsilon); }
}
int main() {
  near(tcp_planning_position_radius(.02),.003);
  near(tcp_planning_position_radius(.003),.00075);
  near(tcp_planning_position_radius(0),.003);
  assert(tcp_planning_position_radius(.003)<.003);
  assert(rejects([]{tcp_planning_position_radius(std::numeric_limits<double>::quiet_NaN());}));
  assert(rejects([]{tcp_planning_position_radius(-.1);}));
  const double pi = std::acos(-1.), s = std::sqrt(.5);
  const TcpPose z90{{1., 2., 3.}, {0., 0., s, s}};
  const TcpPose x90{{1., 0., 0.}, {s, 0., 0., s}};
  JogStep step{"x","tool",.001,5,z90,0};
  step.validate();
  auto end = step.expected();
  near(end.position[0],1); near(end.position[1],2.001);
  near(step.measure(end,0).actual,.001);
  assert(step.measure(end,0).passed() && !step.measure(z90,0).passed());
  assert(rejects([&]{step.check_start(end,0);}));
  end.position[0] += .00026;
  assert(!step.measure(end,0).passed());
  for (const auto frame : {"base","tool"}) for (const auto axis : {"roll","pitch","yaw"}) {
    JogStep spin{axis,frame,-.03,3,z90,0};
    auto turned = spin.expected();
    for (auto &v : turned.orientation) v = -v;
    near(tcp_pose_position_error(turned,z90),0);
    near(spin.measure(turned,0).actual,-.03);
    assert(spin.measure(turned,0).passed() && !spin.measure(z90,0).passed());
    spin.delta=pi; assert(rejects([&]{spin.validate();}));
  }
  JogStep finger{"gripper","base",-.001,5,{},.02};
  assert(finger.measure({},.019).passed() && !finger.measure({},.02).passed());
  for (double seconds : {0.,-1.,121.,std::numeric_limits<double>::infinity()}) {
    step.planning_s=seconds; assert(rejects([&]{step.validate();}));
  }
  const auto composed = tcp_pose_compose(z90, x90);
  near(composed.position[0], 1.); near(composed.position[1], 3.); near(composed.position[2], 3.);
  for (const auto q : composed.orientation) near(q, .5);
  const auto identity = tcp_pose_compose(composed, tcp_pose_inverse(composed));
  near(tcp_pose_position_error(identity, TcpPose{}), 0.);
  near(tcp_pose_orientation_error(identity, TcpPose{}), 0.);
  const auto opposite_sign = TcpPose{composed.position, {-.5, -.5, -.5, -.5}};
  near(tcp_pose_orientation_error(composed, opposite_sign), 0.);
  near(tcp_pose_orientation_error(TcpPose{}, {{0., 0., 0.}, {1., 0., 0., 0.}}), pi);
  const double epsilon = 1e-7;
  const TcpPose near_pi{{}, {0., 0., std::sin((pi-epsilon)/2), std::cos((pi-epsilon)/2)}};
  const TcpPose across_pi{{}, {0., 0., std::sin((-pi+epsilon)/2), std::cos((-pi+epsilon)/2)}};
  near(tcp_pose_orientation_error(near_pi, across_pi), 2*epsilon, 1e-14);
  near(tcp_pose_orientation_error(TcpPose{}, {{0., 0., 0.}, {5e-10, 0., 0., 1.}}), 1e-9, 1e-15);
  near(tcp_pose_position_error({{1., 2., 3.}}, {{4., 6., 3.}}), 5.);
  const auto sample = tcp_arrival_error({{.014, 0., 0.}, {0., std::sin(.0095), 0., std::cos(.0095)}}, TcpPose{});
  near(sample.position_error_m, .014);
  near(sample.orientation_error_rad, .019);
  assert(sample.valid() && !sample.reached());
  assert((TcpArrival{.005, .02}.reached()));
  assert((!TcpArrival{std::nextafter(.005, 1.), 0.}.reached()));
  assert((!TcpArrival{0., std::nextafter(.02, 1.)}.reached()));
  const auto overflow = tcp_arrival_error({{1e308, 0., 0.}}, {{-1e308, 0., 0.}});
  assert(!overflow.valid() && !overflow.reached());
  const auto normalized = validate_tcp_pose({{0., 0., 0.}, {0., 0., 0., 1.0005}});
  near(normalized.orientation[3], 1.);
  const auto negative = validate_tcp_pose({{0., 0., 0.}, {0., 0., 0., -1.0005}});
  near(negative.orientation[3], -1.);
  assert(rejects([] { validate_tcp_pose({{}, {0., 0., 0., 0.}}); }));
  assert(rejects([] { validate_tcp_pose({{}, {0., 0., 0., 1.002}}); }));
  for (const double bad : {std::numeric_limits<double>::quiet_NaN(), std::numeric_limits<double>::infinity()}) {
    assert(rejects([&] { validate_tcp_pose({{bad, 0., 0.}}); }));
    assert(rejects([&] { validate_tcp_pose({{}, {0., bad, 0., 1.}}); }));
  }
  assert(rejects([] { validate_tcp_pose({{}, {1e308, 1e308, 1e308, 1e308}}); }));
  assert(rejects([] { tcp_pose_compose({{1e308, 0., 0.}}, {{1e308, 0., 0.}}); }));
}

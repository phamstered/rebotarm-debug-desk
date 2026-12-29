#include "easy_debug_bridge/friction_identification.hpp"
#include "easy_debug_bridge/direct_trajectory_validation.hpp"
#include <boost/property_tree/json_parser.hpp>
#include <cassert>
#include <iostream>
#include <sstream>
using namespace easy_debug_bridge;
using Tree=boost::property_tree::ptree;
Tree json(const std::string &text) {
  Tree tree;std::istringstream stream(text);boost::property_tree::read_json(stream,tree);return tree;
}
template<class F> void rejects(F operation) {
  bool failed=false;try {operation();} catch (const std::exception &) {failed=true;}assert(failed);
}

void three_speed_friction() {
  auto base = json(R"({"result_protocol":"jtc_action_v1","friction_joint":"joint2","confirmation":"ARMED","friction_profile":"triple_negative_offset","friction_start_urad":-70000})");
  for (auto key : {"friction_start_urad", "friction_profile", "friction_joint", "confirmation", "result_protocol"}) {
    auto missing = base;
    missing.erase(key);
    rejects([&]{ parse_friction_request(missing); });
    auto duplicate = base;
    duplicate.add_child(key, base.get_child(key));
    rejects([&]{ parse_friction_request(duplicate); });
  }
  for (auto key : {"friction_direction", "range_preview", "range_confirmation", "trajectory_points", "speeds"}) {
    auto mixed = base;
    mixed.put(key, "negative");
    rejects([&]{ parse_friction_request(mixed); });
  }
  for (auto value : {"", "other", "triple", "triple_both_offset", "0.20", "TRIPLE_BOTH"}) {
    auto bad = base;
    bad.put("friction_profile", value);
    rejects([&]{ parse_friction_request(bad); });
  }
  for (auto value : {"", "3.1", "-0", "01", "1e6", "9007199254740992"}) {
    auto bad = base;
    bad.put("friction_start_urad", value);
    rejects([&]{ parse_friction_request(bad); });
  }
  if (!has_triple_friction) {
    rejects([&]{ parse_friction_request(base); });
    return;
  }
  PositionMotionModel model;
  model.lower.assign(6,-1.);
  model.upper.assign(6,1.);
  model.upper[1] = 0;
  std::vector<double> zeros(6), positions(6,0.1);
  auto path = [&](const std::string &profile, double preview, double actual) {
    auto fields = base;
    fields.put("friction_profile", profile);
    fields.put("friction_start_urad", std::llround(preview*1e6));
    positions[1] = actual;
    return friction_trajectory(parse_friction_request(fields),model,positions,zeros);
  };
  auto offset = path("triple_negative_offset", -.07, -.073);
  assert(offset.points.size()==57 && std::abs(offset.points[4].positions[1]+.033)<1e-10);
  assert(offset.points.back().positions==positions);
  for (const auto &p: offset.points) {
    assert(std::abs(p.velocities[1])<=.16);
    for(size_t i=0;i<6;i++)if(i!=1)assert(p.positions[i]==positions[i]&&p.velocities[i]==0.);
  }
  rejects([&]{ path("triple_negative_offset", -.07, -.07301); });
  rejects([&]{ path("triple_negative_offset", -.051, -.049); });
  rejects([&]{ path("triple_negative", -.051, -.049); });
  rejects([&]{ path("triple_both", -.13, -.129); });
  rejects([&]{ path("triple_negative", -.01, -.009); });
  assert(path("triple_negative",-.01,-.01).points.size()==49);
  assert(path("triple_positive",-.99,-.99).points.size()==49);
  assert(path("triple_positive_offset",-.935,-.935).points.size()==57);
  const auto both = path("triple_both",-.5,-.5);
  assert(both.points.size()==33 && both.points[21].velocities[1]==.20);
  validate_direct_trajectory(both,model,positions,zeros,std::vector<double>(6,2.),std::vector<double>(6,2.));
  rejects([&]{ friction_trajectory(parse_friction_request(base),model,positions,std::vector<double>(6,.03)); });
}

void directional_friction() {
  const auto home = json(R"({"result_protocol":"jtc_action_v1","friction_joint":"joint2","confirmation":"ARMED","friction_direction":"negative","friction_start_urad":-10000})");
  for (const auto *key : {"result_protocol", "friction_joint", "confirmation", "friction_direction", "friction_start_urad"}) {
    auto bad = home;
    bad.erase(key);
    rejects([&]{ parse_friction_request(bad); });
    bad = home;
    bad.add(key, bad.get<std::string>(key));
    rejects([&]{ parse_friction_request(bad); });
  }
  for (const auto *key : {"friction_direction", "friction_start_urad"}) {
    auto gravity = json(R"({"confirmation":"ARMED","gravity_table_version":2})");
    gravity.put(key, home.get<std::string>(key));
    rejects([&]{ parse_gravity_id_goal(gravity, true); });
    auto nested = home;
    nested.put_child(key, json("[1]"));
    rejects([&]{ parse_friction_request(nested); });
  }
  for (const auto *value : {"", "0", "Negative", "symmetric", "positive "}) {
    auto bad = home;
    bad.put("friction_direction", value);
    rejects([&]{ parse_friction_request(bad); });
  }
  for (const auto *value : {"", "+1", "-0", "-01", "-10000.0", "-1e4", "1000 ", "nan", "null",
                            "9007199254740992", "-9007199254740992", "99999999999999999999"}) {
    auto bad = home;
    bad.put("friction_start_urad", value);
    rejects([&]{ parse_friction_request(bad); });
  }
  auto mixed = home;
  mixed.put("range_confirmation", "URDF_90");
  mixed.put("range_preview", "-2983000:-157000");
  rejects([&]{ parse_friction_request(mixed); });
  const std::vector<double> zeros(6, 0.);
  PositionMotionModel model{std::vector<double>(6, -1.), std::vector<double>(6, 1.), zeros};
  model.lower[1] = -3.14;
  model.upper[1] = 0.;
  auto start = zeros;
  start[1] = -.01;
  // The original request never opts into an unconfirmed asymmetric motion.
  rejects([&]{ friction_trajectory({1, {}}, model, start, zeros); });
  if (!has_directional_friction) {
    rejects([&]{ parse_friction_request(home); });
    rejects([&]{ friction_trajectory({1, {}, FrictionDirection{-1, -300000}}, model,
                                    std::vector<double>(6, -.3), zeros); });
    return;
  }
  assert(has_friction_sweep);
  const auto request = parse_friction_request(home);
  assert(request.directional && request.directional->sign == -1 && request.directional->start_urad == -10000);
  const auto vmax = std::vector<double>(6, .16), amax = std::vector<double>(6, .4);
  for (double actual : {-.01, -.013}) {
    start[1] = actual;
    const auto path = friction_trajectory(request, model, start, zeros);
    assert(path.points.size() == 33 && path.points.front().positions == start && path.points.back().positions == start);
    assert(direct_trajectory_time_ns(path.points.back().time_from_start) == 15100000000LL);
    for (size_t i = 0; i < 4; ++i) {
      assert(path.points[8*i+1].velocities[1] == (i < 2 ? -.08 : -.16));
      assert(path.points[8*i+3].positions[1] == actual - .12);
      assert(path.points[8*i+5].velocities[1] == (i < 2 ? .08 : .16));
      assert(path.points[8*i+8].positions == start);
    }
    validate_direct_trajectory(path, model, start, zeros, vmax, amax);
  }
  for (double invalid : {-.013001, -.009999, .001, std::numeric_limits<double>::quiet_NaN()}) {
    start[1] = invalid;
    rejects([&]{ friction_trajectory(request, model, start, zeros); });
  }
  // Crossing the symmetric threshold invalidates the preview even within 3 mrad.
  for (const auto &[actual, preview] : std::vector<std::pair<double, int>>{
       {-.131, -129000}, {-.129, -131000}, {-.01, -9999}}) {
    auto fields = home;
    fields.put("friction_start_urad", preview);
    start[1] = actual;
    rejects([&]{ friction_trajectory(parse_friction_request(fields), model, start, zeros); });
  }
  auto lower = home;
  lower.put("friction_start_urad", -3120000);
  start[1] = -3.12;
  rejects([&]{ friction_trajectory(parse_friction_request(lower), model, start, zeros); });
  lower.put("friction_direction", "positive");
  const auto positive = parse_friction_request(lower);
  const auto path = friction_trajectory(positive, model, start, zeros);
  assert(path.points[3].positions[1] == start[1] + .12 && path.points.back().positions == start);
  validate_direct_trajectory(path, model, start, zeros, vmax, amax);
  rejects([&]{ friction_trajectory(positive, model, start, std::vector<double>(6, .021)); });
  rejects([&]{ validate_direct_trajectory(path, model, start, zeros, std::vector<double>(6, .15), amax); });
}

void identification_ranges() {
  const std::string gravity_preview =
      "-1200000:1200000,-1600000:-157000,-1800000:-157000,-1000000:1000000,-1000000:1000000,-1500000:1500000";
  assert(valid_range_preview(gravity_preview, 6));
  assert(valid_range_preview("-9007199254740991:9007199254740991", 1));
  for (const auto &invalid : {"", "1", "1:2,", "1:2:3", "1:2,3:4", "01:2", "-0:1", "+1:2",
       "1: 2", "1:2\n", "1:2.5", "-3:-3", "2:1", "-9007199254740992:0", "0:9007199254740992",
       "0:11111111111111111111111", "0:NaN"})
    assert(!valid_range_preview(invalid, 1));
  rejects([&]{ parse_gravity_id_goal(json(R"({"confirmation":"ARMED"})"), false); });
  rejects([&]{ parse_gravity_id_goal(json(R"({"confirmation":"ARMED","gravity_table_version":1})"), true); });
  const auto legacy = parse_gravity_id_goal(json(R"({"confirmation":"ARMED","gravity_table_version":2})"), false);
  assert(legacy.mode == 0 && legacy.pose_set_id.empty() && legacy.joint_mask == 63);
  assert(legacy.write_yaml && legacy.hot_reload && legacy.max_velocity_rad_s == .15);
  assert(legacy.max_effort_nm == 1.);
  auto managed = json(R"({"mode":0,"confirmation":"ARMED","gravity_table_version":2,"joint_mask":30,"max_effort_nm":10,"max_velocity_rad_s":0.15,"write_yaml":false,"hot_reload":false,"lock_gripper":true,"gravity_route":"managed_mit_v1","managed_start_urad":"0,-12,-12345,0,0,4"})");
  rejects([&]{ parse_gravity_id_goal(managed, true); });
  for (bool pos : {false,true}) {
    auto request=managed;
    request.put("gravity_route",pos ? "managed_pos_vel_v1" : "managed_mit_measured_v1");
    const std::string key=pos ? "11:1:7532951597935636478:23" : "11:1:42:0";
    rejects([&]{parse_gravity_id_goal(request,true,true,true,key);});
    request.put("gravity_drive_identity",key);
    rejects([&]{parse_gravity_id_goal(request,true,true,false,key);});
    rejects([&]{parse_gravity_id_goal(request,true,false,true,key);});
    rejects([&]{parse_gravity_id_goal(request,true,true,true,"wrong");});
    const auto g=parse_gravity_id_goal(request,true,true,true,key);
    assert(g.mode==(pos?7:6) && g.pose_set_id[0]==(pos?"STANDARD_12_V2":"STANDARD_12_J13_V2"));
    auto accidental=request; accidental.put("gravity_route","managed_mit_v1");
    rejects([&]{parse_gravity_id_goal(accidental,true,true,true,key);});
    if (has_wide_identification) {
      request.put("range_confirmation","URDF_90");request.put("range_preview",gravity_preview);
      if (pos) {
        const auto wide=parse_gravity_id_goal(request,true,true,true,key);
        assert(wide.mode==8 && wide.pose_set_id[0]==gravity_preview);
      } else rejects([&]{parse_gravity_id_goal(request,true,true,true,key);});
    }
  }
  const auto routed = parse_gravity_id_goal(managed, true, true);
  assert(routed.mode==4 && routed.pose_set_id==std::vector<std::string>({"STANDARD_12_V2","0,-12,-12345,0,0,4","TABLE_Z0_V2"}));
  for (auto key : {"gravity_table_version","joint_mask","mode","lock_gripper","write_yaml","hot_reload","gravity_route","managed_start_urad","max_effort_nm","max_velocity_rad_s"}) {
    auto bad = managed; bad.erase(key);
    rejects([&]{ parse_gravity_id_goal(bad, true, true); });
  }
  for (auto key : {"settle_time_s","command_timeout_ms"}) {
    auto bad = managed; bad.put(key,"1e-100");
    rejects([&]{ parse_gravity_id_goal(bad,true,true); });
  }
  for (auto key : {"write_yaml", "hot_reload", "lock_gripper"}) {
    auto bad = managed; bad.put(key,!managed.get<bool>(key));
    rejects([&]{ parse_gravity_id_goal(bad,true,true); });
  }
  for (auto start : {"", "1,2,3", "0,0,0,0,0,1,", "0,0,0,0,0,+2", "0,0,0,0,0,-0", "0,0,0,0,0,1.2"}) {
    auto bad = managed; bad.put("managed_start_urad",start);
    rejects([&]{ parse_gravity_id_goal(bad,true,true); });
  }
  if (has_wide_identification) {
    auto wide = managed; wide.put("range_confirmation", "URDF_90"); wide.put("range_preview",gravity_preview);
    auto converted = parse_gravity_id_goal(wide, true, true);
    assert(converted.mode==5 && converted.pose_set_id[0]==gravity_preview);
  }
  auto narrow = json(R"({"confirmation":"ARMED","gravity_table_version":2,"max_effort_nm":28})");
  rejects([&]{ parse_gravity_id_goal(narrow, false); });
  if (has_wide_identification) {
    const auto high = parse_gravity_id_goal(narrow, true);
    assert(high.max_effort_nm == 28. && high.mode == 3 && high.pose_set_id.empty());
  } else {
    rejects([&]{ parse_gravity_id_goal(narrow, true); });
  }
  for (const auto &cap : {"28.01", "10.0000001", "1e-60", "1e-500"}) {
    narrow.put("max_effort_nm", cap);
    rejects([&]{ parse_gravity_id_goal(narrow, true); });
    rejects([&]{ parse_gravity_id_goal(narrow, false); });
  }
  narrow.put("max_effort_nm", 10.);
  for (bool supported : {false, true}) {
    const auto normal = parse_gravity_id_goal(narrow, supported);
    assert(normal.max_effort_nm == 10. && normal.mode == 0 && normal.pose_set_id.empty());
  }
  for (const auto &zero : {"0", "0.0", "0e-10"}) {
    narrow.put("max_effort_nm", zero);
    assert(parse_gravity_id_goal(narrow, false).max_effort_nm == 0.);
  }
  auto gravity = json(R"({"mode":0,"confirmation":"ARMED","gravity_table_version":2,"joint_mask":30,"pose_set_id":[],"max_velocity_rad_s":0.15,"write_yaml":false,"hot_reload":false})");
  gravity.put("max_effort_nm", 28.);
  gravity.put("range_confirmation", "URDF_90");
  gravity.put("range_preview", gravity_preview);
  auto friction = json(R"({"result_protocol":"jtc_action_v1","friction_joint":"joint6","confirmation":"ARMED","range_confirmation":"URDF_90","range_preview":"-2826000:2826000"})");
  for (const auto &key : {"range_confirmation", "range_preview", "confirmation"}) {
    auto g = gravity, f = friction;
    g.erase(key); f.erase(key);
    rejects([&]{ parse_gravity_id_goal(g, true); });
    rejects([&]{ parse_friction_request(f); });
    g = gravity; f = friction;
    g.add(key, "duplicate"); f.add(key, "duplicate");
    rejects([&]{ parse_gravity_id_goal(g, true); });
    rejects([&]{ parse_friction_request(f); });
  }
  for (const auto &text : {R"({"mode":2,"confirmation":"ARMED","gravity_table_version":2})", R"({"mode":3,"confirmation":"ARMED","gravity_table_version":2})",
         R"({"mode":256,"confirmation":"ARMED","gravity_table_version":2})",
         R"({"mode":0,"mode":2,"confirmation":"ARMED","gravity_table_version":2})", R"({"mode":"invalid","confirmation":"ARMED","gravity_table_version":2})",
         R"({"pose_set_id":"URDF_90","confirmation":"ARMED","gravity_table_version":2})",
         R"({"pose_set_id":["URDF_90","x"],"confirmation":"ARMED","gravity_table_version":2})",
         R"({"confirmation":"ARMED","gravity_table_version":2,"targets":[1]})"})
    rejects([&]{ parse_gravity_id_goal(json(text), true); });
  for (const auto &key : {"mode", "joint_mask", "max_velocity_rad_s", "write_yaml", "hot_reload"}) {
    auto g = gravity;
    g.erase(key);
    rejects([&]{ parse_gravity_id_goal(g, true); });
  }
  for (const auto &[key, value] : std::vector<std::pair<std::string,std::string>>{
       {"mode","2"}, {"mode","3"}, {"hot_reload","1"}, {"write_yaml","null"}, {"joint_mask","0"}, {"joint_mask","64"}, {"joint_mask","-4294967295"},
       {"max_velocity_rad_s","0.00099"}, {"max_velocity_rad_s","0.150001"}, {"max_velocity_rad_s","nan"},
       {"settle_time_s","60.1"}, {"capture_window_s","0"}, {"max_effort_nm","28.000001"},
       {"command_timeout_ms","1e-60"}, {"command_timeout_ms","1e50"},
       {"range_confirmation","ARMED"}, {"range_preview","-900000:900000"}}) {
    auto g = gravity;
    g.put(key, value);
    rejects([&]{ parse_gravity_id_goal(g, true); });
  }
  for (const auto &key : {"topic", "points", "positions", "max_velocity_rad_s", "pose_set_id", "mode"}) {
    auto f = friction;
    f.put(key, "external");
    rejects([&]{ parse_friction_request(f); });
  }
  rejects([&]{ parse_gravity_id_goal(gravity, false); });
  const std::vector<double> zeros(6, 0.);
  PositionMotionModel model{std::vector<double>(6, -1.), std::vector<double>(6, 1.), zeros};
  model.lower[5] = -3.14; model.upper[5] = 3.14;
  if (!has_wide_identification) {
    rejects([&]{ parse_gravity_id_goal(gravity, true); });
    rejects([&]{ parse_friction_request(friction); });
    rejects([&]{ friction_trajectory({5, "-2826000:2826000"}, model, zeros, zeros); });
    return;
  }
  const auto converted = parse_gravity_id_goal(gravity, true);
  assert(converted.mode == 2 && converted.joint_mask == 30 && converted.max_effort_nm == 28.);
  assert(converted.pose_set_id == std::vector<std::string>({"URDF_90", gravity_preview}));
  assert(!converted.write_yaml && !converted.hot_reload && converted.max_velocity_rad_s == .15);
  gravity.put("max_velocity_rad_s", .001);
  assert(parse_gravity_id_goal(gravity, true).max_velocity_rad_s == .001);
  auto start = zeros;
  start[5] = 2.825;
  const auto request = parse_friction_request(friction);
  const auto centered = friction_trajectory(request, model, zeros, zeros);
  assert(direct_trajectory_time_ns(centered.points.back().time_from_start) == 287300000000LL);
  auto path = friction_trajectory(request, model, start, zeros);
  assert(path.points.size() == 25 && path.points.back().positions == start);
  assert(std::abs(path.points.back().time_from_start - 357.925) < 1e-9);
  assert(std::abs(path.points[3].positions[5] + 2.826) < 1e-12);
  assert(std::abs(path.points[7].positions[5] - 2.826) < 1e-12);
  const auto vmax = std::vector<double>(6, .16), amax = std::vector<double>(6, .4);
  validate_direct_trajectory(path, model, start, zeros, vmax, amax);
  rejects([&]{ validate_direct_trajectory(path, model, start, zeros, std::vector<double>(6, .15), amax); });
  rejects([&]{ validate_direct_trajectory(path, model, start, zeros, vmax, std::vector<double>(6, .39)); });
  start[5] = 2.827;
  rejects([&]{ friction_trajectory(request, model, start, zeros); });
  model.lower[5] = -3.139;
  rejects([&]{ friction_trajectory(request, model, zeros, zeros); });
}

int main() {
  identification_ranges();
  directional_friction();
  three_speed_friction();
  assert(parse_friction_request(json(R"({"result_protocol":"jtc_action_v1","friction_joint":"joint6","confirmation":"ARMED"})")).axis == 5);
  for (const auto &request : {R"({"result_protocol":"jtc_action_v1","friction_joint":"joint1"})",
        R"({"result_protocol":"jtc_action_v1","friction_joint":"joint7","confirmation":"ARMED"})",
        R"({"result_protocol":"jtc_action_v1","friction_joint":"joint1","friction_joint":"joint2","confirmation":"ARMED"})",
        R"({"result_protocol":"jtc_action_v1","friction_joint":"joint2","confirmation":"ARMED","trajectory_points":[]})",
        R"({"result_protocol":"jtc_action_v1","friction_joint":"joint2","confirmation":"ARMED","topic":"/another"})"})
    rejects([&]{ parse_friction_request(json(request)); });
  const std::vector<double> zeros(6, 0.);
  const PositionMotionModel model{std::vector<double>(6, -1.), std::vector<double>(6, 1.), zeros};
  rejects([&]{ friction_trajectory({0, {}}, model, zeros, std::vector<double>(6, .03)); });
  rejects([&]{ friction_trajectory({0, {}}, model, {}, zeros); });
  if (has_friction_sweep) {
    const auto sweep = friction_trajectory({0, {}}, model, zeros, zeros);
    assert(sweep.points.size() == 25 && sweep.points.back().positions == zeros);
    assert(std::abs(sweep.points.back().time_from_start - 16.7) < 1e-9);
    auto raw = zeros;
    raw[2] = 1.005;
    const auto bounded = friction_trajectory({0, {}}, model, raw, zeros);
    for (const auto &point : bounded.points) assert(point.positions[2] == 1.);
    raw[2] = 1.011;
    rejects([&]{ friction_trajectory({0, {}}, model, raw, zeros); });
    auto near_limit = zeros;
    near_limit[0] = .88;
    rejects([&]{ friction_trajectory({0, {}}, model, near_limit, zeros); });
  } else {
    rejects([&]{ friction_trajectory({0, {}}, model, zeros, zeros); });
  }
  const std::string valid=R"({"result_protocol":"jtc_action_v1","op":"trajectory_command","request_id":"r","command_id":"t-1","topic":"/arm_trajectory_controller/joint_trajectory","joint_names":["joint1"],"trajectory_points":[{"positions":[0],"velocities":[0],"time_from_start":1}]})";
  const auto parsed=parse_task_trajectory(json(valid));assert(parsed.points.size()==1);assert(parsed.joint_names.front()=="joint1");
  auto legacy=json(valid);
  legacy.erase("result_protocol");
  rejects([&]{parse_task_trajectory(legacy);});
  legacy.put("result_protocol","unknown");
  rejects([&]{parse_task_trajectory(legacy);});
  legacy.put_child("result_protocol",json("[1]"));
  rejects([&]{parse_task_trajectory(legacy);});
  for (const auto &extra:{R"(,"unknown":0)",R"(,"topic":"/other/joint_trajectory")",R"(,"command_id":"duplicate")"})
    rejects([&]{parse_task_trajectory(json(valid.substr(0,valid.size()-1)+extra+"}"));});
  for (const auto &point:{R"({"positions":[0],"time_from_start":1,"unknown":0})",
       R"({"positions":[0],"positions":[1],"time_from_start":1})",
       R"({"positions":{"bad":0},"time_from_start":1})",
       R"({"positions":[[0]],"time_from_start":1})",
       R"({"positions":[0],"time_from_start":{"seconds":1}})",
       R"({"positions":[0],"time_from_start":0})",
       R"({"positions":[0],"velocities":[0,0],"time_from_start":1})"}) {
    auto tree=json(valid);tree.put_child("trajectory_points",json("["+std::string(point)+"]"));
    rejects([&]{parse_task_trajectory(tree);});
  }
  auto long_path=json(valid);Tree points;
  for (int i=0;i<65;++i) {auto point=json(R"({"positions":[0],"time_from_start":1})");point.put("time_from_start",i+1);points.push_back({"",point});}
  long_path.put_child("trajectory_points",points);rejects([&]{parse_task_trajectory(long_path);});
  assert(trajectory_control_id(json(R"({"op":"trajectory_cancel","request_id":"r","command_id":"t-1"})"))=="t-1");
  for (const auto &request:{R"({"op":"trajectory_cancel","command_id":"t-1","extra":0})",
       R"({"op":"trajectory_cancel","command_id":"t-1","command_id":"t-2"})",
       R"({"op":"trajectory_cancel","command_id":{"value":"t-1"}})",
       R"({"op":"trajectory_cancel","command_id":"bad id"})"})
    rejects([&]{trajectory_control_id(json(request));});
  const auto event=json(trajectory_task_event("t-1","failed",true,"not_published","quote\"\nline"));
  assert(event.get<bool>("terminal"));assert(event.get<std::string>("message")=="quote\"\nline");
  std::cout<<"Direct trajectory protocol boundary tests passed\n";
}

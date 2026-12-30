#include "easy_debug_bridge/identification_protocol.hpp"
#include "easy_debug_bridge/trajectory_task_protocol.hpp"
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

void identification_tasks() {
  const auto start=json(R"({"start_tolerance_rad":0.03,"start_quiet_ms":300,"start_check":{
    "ready":false,"reason":"speed","axis":6,"value":0.021978,"quiet_ms":0,"revision":4,"invalidated":""}})");
  id_wire::verify_preview_start(start);
  for (auto key:{"start_check","start_tolerance_rad","start_quiet_ms"}) {
    auto missing=start;missing.erase(key);rejects([&]{id_wire::verify_preview_start(missing);});
  }
  for (auto key:{"axis","ready","value","quiet_ms","revision","reason","invalidated"}) {
    auto missing=start;missing.get_child("start_check").erase(key);
    rejects([&]{id_wire::verify_preview_start(missing);});
  }
  auto invalid=start;invalid.put("start_tolerance_rad",.031);
  rejects([&]{id_wire::verify_preview_start(invalid);});
  invalid=start;invalid.put("start_check.ready",true);
  rejects([&]{id_wire::verify_preview_start(invalid);});
  invalid=start;invalid.put("start_check.invalidated","lost");
  rejects([&]{id_wire::verify_preview_start(invalid);});
  invalid=start;invalid.put("start_check.axis",0);invalid.put("start_check.reason","history");
  invalid.put("start_check.quiet_ms",300);invalid.put("start_check.value",300.);
  id_wire::verify_preview_start(invalid);
  const auto trace=id_wire::trace_id({0,10,255});
  assert(trace=="000aff00000000000000000000000000");
  auto report=id_wire::object(R"({"kind":"gravity","command_id":"id","outcome":"canceled","stop_verified":true})");
  report.put("trace_id",trace);
  assert(id_wire::outcome(report,"id","gravity",trace,false,true,1)=="canceled");
  assert(id_wire::outcome(report,"id","gravity",trace,false,true,2)=="failed");
  report.put("outcome","succeeded");
  report.put("schema","rebotarm.identification.v2");
  report.put("source","live");
  report.put("trace_complete",true);
  assert(id_wire::outcome(report,"id","gravity",trace,true,true,0)=="succeeded");
  for (const auto *key:{"kind","command_id","trace_id","stop_verified","outcome","source","trace_complete","schema"}) {
    auto bad=report;bad.erase(key);
    try {id_wire::outcome(bad,"id","gravity",trace,true,true,0);assert(false);}
    catch (const std::exception &) {}
  }
  const auto gravity=json(R"({"op":"identification_server","operation":"preview","kind":"gravity","settings":{
    "drive":"MIT","profile":"standard","pose_count":12,"speed":0.15,"max_effort_nm":10,"timeout_ms":250,
    "window_s":1,"settle_s":1.5,"joint_mask":30,"relax_j13":true}})");
  auto cfg=json(id_wire::control(gravity));
  assert(cfg.get<bool>("relax_j13") && cfg.get<unsigned>("pose_count")==12);
  for(const auto &key:{"speed","pose_count","joint_mask","window_s","settle_s","timeout_ms","max_effort_nm","profile","drive"}) {
    auto missing=gravity;
    missing.get_child("settings").erase(key);
    rejects([&]{id_wire::control(missing);});
    auto dup=gravity;
    dup.get_child("settings").push_back({key,Tree("0")});
    rejects([&]{id_wire::control(dup);});
  }
  for (auto bad:{R"({"speed":2.001})",R"({"max_effort_nm":29})",R"({"timeout_ms":500})",
                 R"({"drive":"POS_VEL"})",R"({"profile":"wide"})",R"({"joint_mask":31})",
                 R"({"window_s":0.01})",R"({"speed":"nan"})",R"({"pose_count":13})",
                 R"({"pose_count":12.1})", R"({"mode":3})",R"({"output_yaml_path":"x"})",
                 R"({"axis":1})",R"({"settle_s":-1})",R"({"hot_reload":true})"}) {
    auto req=gravity;
    for (const auto &entry:json(bad)) req.get_child("settings").put_child(entry.first,entry.second);
    rejects([&]{id_wire::control(req);});
  }
  auto measured=gravity;
  measured.put("settings.sampling_policy","measured_j123");
  rejects([&]{id_wire::control(measured);});
  measured.put("settings.relax_j13","false");
  assert(json(id_wire::control(measured)).get<std::string>("sampling_policy")=="measured_j123");
  for (auto bad:{R"({"sampling_policy":null})",R"({"sampling_policy":"auto"})",
                 R"({"profile":"wide"})",R"({"drive":"POS_VEL"})",
                 R"({"tolerance_by_joint_rad":[0.08]})"}) {
    auto req=measured;
    for (const auto &entry:json(bad)) req.get_child("settings").put_child(entry.first,entry.second);
    rejects([&]{id_wire::control(req);});
  }
  measured.get_child("settings").push_back({"sampling_policy",Tree("measured_j123")});
  rejects([&]{id_wire::control(measured);});
  auto wide=gravity;
  wide.put("settings.pose_count",24);
  wide.put("settings.drive","POS_VEL");
  wide.put("settings.relax_j13","false");
  wide.put("settings.profile","wide");
  assert(json(id_wire::control(wide)).get<int>("pose_count")==24);
  auto fast=gravity;
  for (const auto speed:{.16,.5,1.,2.}) {
    fast.put("settings.speed",speed);
    assert(json(id_wire::control(fast)).get<double>("speed")==speed);
  }
  auto plateau=wide;
  plateau.put("settings.sampling_policy","pos_vel_plateau");
  plateau.put("settings.speed",1.);
  plateau.put("settings.settle_s",.30);
  plateau.put("settings.window_s",.20);
  assert(json(id_wire::control(plateau)).get<std::string>("sampling_policy")=="pos_vel_plateau");
  for (auto bad:{R"({"speed":1.001})",R"({"drive":"MIT"})",R"({"relax_j13":true})",
                 R"({"window_s":0.19})",R"({"settle_s":0.29})"}) {
    auto req=plateau;
    for (const auto &entry:json(bad)) req.get_child("settings").put_child(entry.first,entry.second);
    rejects([&]{id_wire::control(req);});
  }
  auto friction=json(R"({"operation":"preview","kind":"friction","settings":{
    "drive":"MIT","axis":3,"profile":"triple","timeout_ms":250,"max_effort_nm":10}})");
  for (const auto &profile:{"standard","triple","wide"}) {
    friction.put("settings.profile",profile);
    assert(json(id_wire::control(friction)).get<unsigned>("axis")==3);
  }
  auto mixed=friction;
  mixed.put("settings.sampling_policy","measured_j123");
  rejects([&]{id_wire::control(mixed);});
  for(const auto &value:{"-1","0","7","3.2"}) {
    auto bad=friction;bad.put("settings.axis",value);rejects([&]{id_wire::control(bad);});
  }
  for (const auto &value:{"POS_VEL","unknown"}) {
    auto bad=friction;bad.put("settings.drive",value);rejects([&]{id_wire::control(bad);});
  }
  for (const auto &field:{"friction_joint","friction_direction","friction_profile","friction_start_urad","range_preview","trajectory_points"}) {
    auto bad=friction;bad.put(field,1);rejects([&]{id_wire::control(bad);});
    bad.put("result_protocol","jtc_action_v1");rejects([&]{parse_task_trajectory(bad);});
  }
  for (const auto &operation:{"start_server","stop_server","get_status"}) {
    auto service=gravity;
    service.put("operation",operation);rejects([&]{id_wire::control(service);});
    service.erase("settings");
    assert(id_wire::control(service).empty());
  }
  const auto goal=json(R"({"op":"identification_send_goal","kind":"gravity","command_id":"id-1",
    "preview_id":"abcdef1234567890abcdef1234567890","confirmation":"ARMED"})");
  id_wire::verify_goal(goal);
  for (auto key:{"kind","command_id","preview_id","confirmation"}) {
    auto missing=goal;missing.erase(key);rejects([&]{id_wire::verify_goal(missing);});
    auto bad=goal;bad.put(key,"!");rejects([&]{id_wire::verify_goal(bad);});
    auto dup=goal;dup.push_back({key,Tree("0")});rejects([&]{id_wire::verify_goal(dup);});
  }
  for (const auto &key:{"pose_set_id","settings","mode","joint_mask","hot_reload","output_yaml_path"}) {
    auto bad=goal;bad.put(key,1);rejects([&]{id_wire::verify_goal(bad);});
  }
  for (const auto &bad:{"[]","1","{oops}","{}{}"}) rejects([&]{id_wire::object(bad);});
}

int main() {
  identification_tasks();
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

#pragma once

#include "easy_debug_bridge/task_observation_core.hpp"
#include <boost/property_tree/json_parser.hpp>
#include <array>
#include <cstdint>
#include <cmath>
#include <iomanip>
#include <set>
#include <sstream>
#include <stdexcept>

namespace easy_debug_bridge {
namespace id_wire {
using Tree = boost::property_tree::ptree;

inline void fields(const Tree &req, const std::set<std::string> &allowed) {
  std::set<std::string> seen;
  if (!req.data().empty()) throw std::runtime_error("辨识请求必须是对象");
  for (const auto &item:req) {
    if (!allowed.count(item.first) || !seen.insert(item.first).second ||
        (item.first!="settings" && !item.second.empty()))
      throw std::runtime_error("辨识请求含未知、重复或嵌套字段");
  }
}

inline std::string kind(const Tree &req) {
  const auto value=req.get<std::string>("kind","");
  if (value!="gravity" && value!="friction") throw std::runtime_error("请选择重力或摩擦力辨识");
  return value;
}

// Serialize only a small allowlist. No trajectory, path, gain, ROS name,
// model, compensation write, or caller-supplied sample can cross this boundary.
inline std::string settings(const Tree &req) {
  const bool gravity=kind(req)=="gravity";
  const auto &cfg=req.get_child("settings");
  fields(cfg,gravity ? std::set<std::string>{"drive","profile","max_effort_nm","timeout_ms",
    "speed","pose_count","joint_mask","settle_s","window_s","relax_j13","sampling_policy"} :
    std::set<std::string>{"drive","profile","max_effort_nm","timeout_ms","axis"});
  const auto drive=cfg.get<std::string>("drive","");
  const auto profile=cfg.get<std::string>("profile","");
  if ((drive!="MIT" && (drive!="POS_VEL" || !gravity)) ||
      (profile!="standard" && profile!="wide" && (gravity || profile!="triple")))
    throw std::runtime_error("控制方式或辨识路径无效");
  std::ostringstream out;
  out.imbue(std::locale::classic());
  out << std::setprecision(17) << "{\"drive\":\"" << drive << "\",\"profile\":\"" << profile << '"';
  auto number=[&](const char *key,double low,double high,bool integer=false) {
    const double value=cfg.get<double>(key);
    if (!std::isfinite(value) || value<low || value>high || (integer && std::floor(value)!=value))
      throw std::runtime_error(std::string("无效的辨识参数 ")+key);
    out << ",\"" << key << "\":" << value;
    return value;
  };
  if (gravity) {
    if (number("pose_count",12,24,true)!=12 && cfg.get<double>("pose_count")!=24)
      throw std::runtime_error("重力辨识只支持 12 或 24 姿");
    if (static_cast<unsigned>(number("joint_mask",2,62,true))&1u)
      throw std::runtime_error("J1 不参与重力回归");
    const auto relax=cfg.get<std::string>("relax_j13","false");
    if (relax!="false" && (relax!="true" || drive!="MIT" || profile!="standard"))
      throw std::runtime_error("仅 MIT 标准行程可放宽 J1、J3");
    out << ",\"relax_j13\":" << relax;
    // Static B601 bounds only. The Action server also checks its live lease.
    number("speed",.001,drive=="MIT" ? 2. : 1.);
    const auto settle=number("settle_s",.01,60);
    const auto window=number("window_s",.1,60);
    if (cfg.count("sampling_policy")) {
      const auto policy=cfg.get<std::string>("sampling_policy");
      const bool measured=policy=="measured_j123" && drive=="MIT" && profile=="standard";
      const bool plateau=policy=="pos_vel_plateau" && drive=="POS_VEL" && settle==.30 && window==.20;
      if (relax!="false" || !(measured || plateau))
        throw std::runtime_error("采样策略与驱动、行程或采样时长不匹配");
      out << ",\"sampling_policy\":\"" << policy << '"';
    }
  } else number("axis",1,6,true);
  number("max_effort_nm",.001,28);
  number("timeout_ms",1,250);
  return out.str()+"}";
}

inline bool token(const std::string &value) {
  return value.size()==32 && value.find_first_not_of("0123456789abcdef")==std::string::npos;
}

inline std::string trace_id(const std::array<uint8_t,16> &uuid) {
  std::ostringstream out;
  out << std::hex << std::setfill('0');
  for (auto byte:uuid) out << std::setw(2) << static_cast<unsigned>(byte);
  return out.str();
}

// An orderly stop_server ends the ROS goal with ABORTED if the user did
// not send CancelGoal. Only the matching manager can identify that case.
// An unverified stop or a lock always wins over a cancellation request.
inline std::string outcome(const Tree &report, const std::string &id, const std::string &kind,
                           const std::string &trace, bool success, bool stopped, uint16_t fault) {
  if (report.get<std::string>("command_id","")!=id || report.get<std::string>("kind","")!=kind ||
      report.get<std::string>("trace_id","")!=trace || report.get<bool>("stop_verified")!=stopped)
    throw std::runtime_error("辨识报告与任务或停稳回执不匹配");
  const auto state=report.get<std::string>("outcome","");
  if (success) {
    if (!stopped || fault || state!="succeeded" || !report.get<bool>("trace_complete",false) ||
        report.get<std::string>("source","")!="live" ||
        report.get<std::string>("schema","")!="rebotarm.identification.v2")
      throw std::runtime_error("缺少本次任务的完整原始记录或有效回执");
    return "succeeded";
  }
  return stopped && fault==1 && state=="canceled" ? "canceled" : "failed";
}

inline void verify_goal(const Tree &req) {
  fields(req,{"op","request_id","command_id","kind","preview_id","confirmation"});
  kind(req);
  const auto id=req.get<std::string>("command_id","");
  if (!valid_motion_command_id(id) ||
      !token(req.get<std::string>("preview_id","")) ||
      req.get<std::string>("confirmation","")!="ARMED")
    throw std::runtime_error("执行辨识需有效的任务编号、预览及现场安全确认");
}

inline std::string control(const Tree &req) {
  fields(req,{"op","request_id","kind","operation","settings"});
  kind(req);
  const auto operation=req.get<std::string>("operation","");
  if (operation=="preview") return settings(req);
  if (req.count("settings") || (operation!="start_server" && operation!="stop_server" && operation!="get_status"))
    throw std::runtime_error("无效的辨识服务操作或多余参数");
  return "";
}

// A mixed installation may query status or stop, but never cache an old
// preview token. A quiet check in progress still permits read-only preview.
inline void verify_preview_start(const Tree &state) {
  const auto check=state.get_child_optional("start_check");
  if (state.count("start_check")!=1 || !check || state.count("start_tolerance_rad")!=1 ||
      state.count("start_quiet_ms")!=1 || state.get<double>("start_tolerance_rad",0.)!=.030 ||
      state.get<int>("start_quiet_ms",0)!=300)
    throw std::runtime_error("预览缺少连续静稳检查，请更新配套控制栈");
  fields(*check,{"ready","reason","axis","quiet_ms","value","revision","invalidated"});
  const auto reason=check->get<std::string>("reason","");
  const auto ready=check->get<std::string>("ready","");
  const auto ms=check->get<int>("quiet_ms",-1);
  const auto axis=check->get<int>("axis",-1);
  const auto value=check->get<double>("value",-1.);
  const std::set<std::string> reasons{
    "ready","feedback","speed","gap","span","observing","oscillation","warming","history"};
  const bool joint=reason=="speed" || reason=="span" || reason=="observing" || reason=="oscillation";
  if (!reasons.count(reason) || (ready!="true" && ready!="false") || (ready=="true")!=(reason=="ready") ||
      ms<0 || ms>300 || (ms==300)!=(reason=="ready" || reason=="history") ||
      axis<0 || axis>6 || (axis>0)!=joint || !std::isfinite(value) || value<0 ||
      check->get<int64_t>("revision",-1)<0 || !check->get<std::string>("invalidated","missing").empty())
    throw std::runtime_error("预览的静稳状态无效或已失效，请重新预览");
}

inline Tree object(const std::string &data) {
  if (data.empty() || data.size()>192*1024 || data.front()!='{' || data.back()!='}')
    throw std::runtime_error("辨识响应格式或大小无效");
  Tree tree;
  std::istringstream stream(data);
  boost::property_tree::read_json(stream,tree);
  return tree;
}
}  // namespace id_wire
}  // namespace easy_debug_bridge

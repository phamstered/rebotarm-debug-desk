#include "easy_debug_bridge/position_motion_model.hpp"
#include <cassert>
#include <limits>
using namespace easy_debug_bridge;
int main() {
  std::string urdf="<robot name='real'>", srdf="<robot name='real'><group name='arm'>";
  const std::string table = "<link name='base_link'/><link name='worktable'><collision>"
    "<origin xyz='0 0 -0.75' rpy='0 0 0'/><geometry><box size='3 3 1.5'/></geometry></collision></link>"
    "<joint name='worktable_fixed' type='fixed'><origin xyz='0 0 0' rpy='0 0 0'/>"
    "<parent link='base_link'/><child link='worktable'/></joint>";
  const std::string mount = "<disable_collisions link1='base_link' link2='worktable' reason='Adjacent'/>";
  urdf+=table;
  for (int i=1;i<=6;++i) {
    const auto name="joint"+std::to_string(i);
    urdf+="<joint name='"+name+"' type='revolute'><limit lower='-1' upper='1'/></joint>";
    srdf+="<joint name='"+name+"'/>";
  }
  urdf+="</robot>"; srdf+="</group><group_state name='home' group='arm'>";
  for(int i=6;i>=1;--i) srdf+="<joint name='joint"+std::to_string(i)+"' value='"+std::to_string(i*.1)+"'/>";
  srdf+="</group_state>"+mount+"</robot>";
  const auto model=position_motion_model(urdf,srdf);
  const GripperCalibration calibration{-.008612826752, .004282757541, 0, .05};
  auto gripper_urdf = urdf;
  gripper_urdf.insert(gripper_urdf.find("</robot>"),
      "<joint name='gripper_finger_left_joint' type='prismatic'><limit lower='0' upper='0.0715'/></joint>");
  auto gripper_srdf = srdf;
  std::string groups = "<group name='gripper'><joint name='gripper_finger_left_joint'/></group><group name='arm_with_gripper'>";
  for (const auto &name : arm_motion_joints()) groups += "<joint name='" + name + "'/>";
  groups += "<joint name='gripper_finger_left_joint'/></group>";
  gripper_srdf.insert(gripper_srdf.find("</robot>"), groups);
  validate_gripper_motion_model(gripper_urdf, gripper_srdf, calibration);
  const auto rejects_gripper = [&](std::string u, std::string s) {
    try { validate_gripper_motion_model(u, s, calibration); } catch (...) { return true; } return false;
  };
  assert(rejects_gripper(urdf, gripper_srdf));
  assert(rejects_gripper(gripper_urdf, srdf));
  auto malformed = gripper_urdf;
  malformed.replace(malformed.find("type='prismatic'"), 16, "type='revolute'");
  assert(rejects_gripper(malformed, gripper_srdf));
  malformed = gripper_urdf;
  malformed.replace(malformed.find("upper='0.0715'"), 14, "upper='0.01'");
  assert(rejects_gripper(malformed, gripper_srdf));
  malformed = gripper_urdf;
  malformed.insert(malformed.find("<limit lower='0'"), "<mimic joint='joint1'/>");
  assert(rejects_gripper(malformed, gripper_srdf));
  malformed = gripper_srdf;
  malformed.insert(malformed.find("<group name='gripper'>"), groups);
  assert(rejects_gripper(gripper_urdf, malformed));
  for(size_t i=0;i<6;++i) assert(std::abs(model.home[i]-(i+1)*.1)<1e-8);
  const auto rejects=[&](std::string u,std::string s) { try { position_motion_model(u,s); } catch (...) { return true; } return false; };
  assert(rejects(urdf,"<robot/>"));
  const auto replace = [](std::string xml, std::string from, std::string to) {
    return xml.replace(xml.find(from), from.size(), to);
  };
  assert(rejects(replace(urdf,table,""),srdf));
  assert(rejects(replace(urdf,table,table+table),srdf));
  assert(rejects(replace(urdf,"-0.75","-0.751"),srdf));
  assert(rejects(replace(urdf,"3 3 1.5","1 1 1.5"),srdf));
  assert(rejects(replace(urdf,"rpy='0 0 0'","rpy='0 0.2 0'"),srdf));
  assert(rejects(replace(urdf,"type='fixed'","type='revolute'"),srdf));
  assert(rejects(replace(urdf,"parent link='base_link'","parent link='link6'"),srdf));
  assert(rejects(urdf,replace(srdf,mount,"")));
  assert(rejects(urdf,replace(srdf,mount,mount+"<disable_default_collisions link='worktable'/>")));
  assert(rejects(urdf,replace(srdf,mount,mount+
    "<disable_collisions link1='worktable' link2='gripper_finger_right'/>")));
  auto invalid=srdf; invalid.replace(invalid.find("value='0.600000'"),16,"value='9.000000'");
  assert(rejects(urdf,invalid));
  assert(rejects("<robot/>",srdf));
  const std::vector<double> measured{.1,.2,.3,.4,.5,.6};
  const auto rotated = joint_rotation_target(measured, "joint3", -.25, model);
  assert((rotated == std::vector<double>{.1,.2,-.25,.4,.5,.6}));
  for (const auto &name : {"", "joint0", "joint7", "gripper"}) {
    bool rejected = false;
    try { joint_rotation_target(measured, name, 0, model); } catch (...) { rejected = true; }
    assert(rejected);
  }
  for (double value : {2., std::numeric_limits<double>::quiet_NaN(), std::numeric_limits<double>::infinity()}) {
    bool rejected = false;
    try { joint_rotation_target(measured, "joint1", value, model); } catch (...) { rejected = true; }
    assert(rejected);
  }
  bool incomplete = false;
  try { joint_rotation_target({0}, "joint1", 0, model); } catch (...) { incomplete = true; }
  assert(incomplete);
}

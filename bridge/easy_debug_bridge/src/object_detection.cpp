#include <boost/property_tree/json_parser.hpp>
#include <boost/property_tree/ptree.hpp>

#include <cstdlib>
#include <filesystem>
#include "easy_debug_bridge/fastsam_engine.hpp"
#include "easy_debug_bridge/fastsam_objects.hpp"
#include "easy_debug_bridge/object_surface.hpp"
#ifdef EASY_DEBUG_HAS_OBJECT_CUDA
#include "easy_debug_bridge/object_clusters_cuda.hpp"
#endif
#ifdef EASY_DEBUG_HAS_PCL
#include <pcl/common/common.h>
#include <pcl/filters/voxel_grid.h>
#include <pcl/segmentation/extract_clusters.h>
#include <pcl/segmentation/sac_segmentation.h>
#endif
namespace easy_debug_bridge {
ObjectConfig load_object_config(const std::string &path) {
  ObjectConfig c;
  boost::property_tree::ptree tree;
  boost::property_tree::read_json(path, tree);
  auto scalar = [&](const char *key, double &value, double lo, double hi) {
    value = tree.get<double>(key, value);
    if (!std::isfinite(value) || value < lo || value > hi)
      throw std::runtime_error(std::string("Invalid object config: ") + key);
  };
  auto vector = [&](const char *key, ObjectPoint &value) {
    const auto &array = tree.get_child(key);
    size_t i = 0;
    for (const auto &entry : array) {
      if (i == 3 || !entry.first.empty()) throw std::runtime_error("Invalid ROI array");
      value[i] = entry.second.get_value<double>();
      if (!std::isfinite(value[i]) || std::abs(value[i]) > 3) throw std::runtime_error("Invalid ROI bounds");
      ++i;
    }
    if (i != 3) throw std::runtime_error("ROI requires 3 coordinates");
  };
  vector("roi_min", c.roi_min);
  vector("roi_max", c.roi_max);
  for (int a = 0; a < 3; ++a)
    if (c.roi_min[a] >= c.roi_max[a]) throw std::runtime_error("ROI min must be below max");
  scalar("voxel_m", c.voxel_m, .003, .02);
  scalar("plane_distance_m", c.plane_distance_m, .002, .02);
  scalar("plane_angle_deg", c.plane_angle_deg, 1, 20);
  scalar("table_min_z", c.table_min_z, -2, 2);
  scalar("table_max_z", c.table_max_z, -2, 2);
  scalar("min_height_m", c.min_height_m, .005, .1);
  scalar("max_height_m", c.max_height_m, .02, .5);
  scalar("cluster_tolerance_m", c.cluster_tolerance_m, .005, .05);
  scalar("max_extent_m", c.max_extent_m, .03, .5);
  c.min_cluster_points = tree.get<int>("min_cluster_points", c.min_cluster_points);
  if (c.min_cluster_points < 5 || c.min_cluster_points > 1000 || c.table_min_z >= c.table_max_z ||
      c.min_height_m >= c.max_height_m)
    throw std::runtime_error("Invalid object config ranges");
  // Only a locally installed, trusted TensorRT plan can opt in. No model or
  // path is accepted over the WebSocket.
  scalar("fastsam_confidence", c.fastsam_confidence, 0., 1.);
  if (const auto field = tree.get_child_optional("fastsam_engine"); field && !field->empty())
    throw std::runtime_error("Invalid FastSAM engine path");
  c.fastsam_engine = tree.get<std::string>("fastsam_engine", "");
  if (c.fastsam_engine == "auto") {
    const auto *home = std::getenv("HOME");
    c.fastsam_engine.clear();
    if (home && std::filesystem::path(home).is_absolute()) {
      const auto model = std::filesystem::path(home) / ".local/share/easy_debug_bridge/fastsam-s.engine";
      if (std::filesystem::exists(model)) c.fastsam_engine = model.string();
    }
  }
  if (!c.fastsam_engine.empty()) {
    if (!std::filesystem::path(c.fastsam_engine).is_absolute() ||
        !std::filesystem::is_regular_file(c.fastsam_engine))
      throw std::runtime_error("FastSAM 引擎须为本机已安装的绝对路径");
    if (!fastsam_supported()) throw std::runtime_error("此 Bridge 未编译 TensorRT FastSAM 支持");
    c.fastsam = fastsam_session();
  }
  return c;
}
bool object_detection_supported() {
#ifdef EASY_DEBUG_HAS_PCL
  return true;
#else
  return false;
#endif
}
#ifdef EASY_DEBUG_HAS_OBJECT_CUDA
// Keep voxel filtering, table fitting, box extraction and tracking identical.
// PCL emits components by first input index, then sorts them largest first.
static bool cuda_groups(const pcl::PointCloud<pcl::PointXYZ> &above, const ObjectConfig &config,
                        std::vector<pcl::PointIndices> &groups) {
  static_assert(sizeof(pcl::PointXYZ) == sizeof(float) * 4);
  if (!config.use_cuda || above.size() > 30000) return false;
  std::vector<int> labels(above.size());
  if (!cuda_cluster_labels(above[0].data, above.size(), static_cast<float>(config.cluster_tolerance_m),
                           labels.data())) return false;
  std::vector<int> counts(above.size(), 0);
  for (size_t i = 0; i < labels.size(); ++i) {
    const int root = labels[i];
    if (root < 0 || static_cast<size_t>(root) > i || labels[root] != root) return false;
    ++counts[root];
  }
  for (auto &count : counts) {
    if (count < config.min_cluster_points) {
      count = -1;
    } else {
      groups.emplace_back();
      groups.back().indices.reserve(count);
      count = static_cast<int>(groups.size() - 1);
    }
  }
  for (size_t i = 0; i < labels.size(); ++i) {
    const int group = counts[labels[i]];
    if (group >= 0) groups[group].indices.push_back(static_cast<int>(i));
  }
  std::sort(groups.rbegin(), groups.rend(), pcl::comparePointClusters);
  return true;
}
#endif
ObjectResult detect_objects(const std::vector<ObjectPoint> &points, const ObjectConfig &c,
                            const ObjectGrid *grid, const DownsampledImage *rgb) {
#ifndef EASY_DEBUG_HAS_PCL
  (void)rgb;
  (void)grid;
  (void)points;
  (void)c;
  return {"error", "Bridge built without PCL", {}};
#else
  using Cloud = pcl::PointCloud<pcl::PointXYZ>;
  auto input = Cloud::Ptr(new Cloud);
  input->reserve(points.size());
  for (const auto &p : points) input->push_back(pcl::PointXYZ(p[0], p[1], p[2]));
  auto cloud = Cloud::Ptr(new Cloud);
  pcl::VoxelGrid<pcl::PointXYZ> voxel;
  voxel.setInputCloud(input);
  voxel.setLeafSize(c.voxel_m, c.voxel_m, c.voxel_m);
  voxel.filter(*cloud);
  if (cloud->size() < 100) return {"no_table", "ROI 内有效点不足", {}};
  // Restrict table candidates by base-frame height; dominant surfaces inside this band still require scene tuning.
  auto candidates = Cloud::Ptr(new Cloud);
  candidates->reserve(cloud->size());
  for (const auto &p : *cloud)
    if (p.z >= c.table_min_z && p.z <= c.table_max_z) candidates->push_back(p);
  if (candidates->size() < 100) return {"no_table", "桌面高度范围内点不足", {}};
  pcl::SACSegmentation<pcl::PointXYZ> plane;
  plane.setOptimizeCoefficients(true);
  plane.setModelType(pcl::SACMODEL_PERPENDICULAR_PLANE);
  plane.setMethodType(pcl::SAC_RANSAC);
  plane.setAxis(Eigen::Vector3f::UnitZ());
  plane.setEpsAngle(c.plane_angle_deg * 3.141592653589793 / 180.);
  plane.setDistanceThreshold(c.plane_distance_m);
  plane.setMaxIterations(150);
  plane.setInputCloud(candidates);
  pcl::PointIndices inliers;
  pcl::ModelCoefficients coefficients;
  plane.segment(inliers, coefficients);
  if (inliers.indices.size() < 100 || inliers.indices.size() < candidates->size() * .2 ||
      coefficients.values.size() != 4)
    return {"no_table", "未找到可靠的水平桌面", {}};
  Eigen::Vector4f low, high;
  pcl::getMinMax3D(*candidates, inliers.indices, low, high);
  if (high[0] - low[0] < .15 || high[1] - low[1] < .15) return {"no_table", "桌面可见范围过小", {}};
  auto p = coefficients.values;
  if (p[2] < 0)
    for (auto &v : p) v = -v;
  const double normal = std::sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]);
  if (normal < .99 || normal > 1.01 || p[2] / normal < std::cos(c.plane_angle_deg * 3.141592653589793 / 180.))
    return {"no_table", "桌面法向无效", {}};
  if (!c.fastsam_engine.empty()) {
    if (!grid || !rgb || !c.fastsam) throw std::runtime_error("FastSAM 需要同帧 RGBD 数据");
    const auto masks = fastsam_infer(*c.fastsam, c.fastsam_engine, *rgb, float(c.fastsam_confidence));
    return fastsam_objects(masks, rgb->width, rgb->height, *grid, points, {p[0], p[1], p[2], p[3]}, c);
  }
  auto above = Cloud::Ptr(new Cloud);
  if (grid) {
    const auto indices = tabletop_surfaces(*grid, points, {p[0], p[1], p[2], p[3]}, c);
    if (indices.empty()) return {"empty", "未发现分离的桌面物体", {}};
    auto surfaces = Cloud::Ptr(new Cloud);
    surfaces->reserve(indices.size());
    for (int i : indices) surfaces->push_back((*input)[i]);
    voxel.setInputCloud(surfaces);
    voxel.filter(*cloud);
  }
  above->reserve(cloud->size());
  for (const auto &point : *cloud) {
    double height = p[0] * point.x + p[1] * point.y + p[2] * point.z + p[3];
    if (height >= c.min_height_m && height <= c.max_height_m) above->push_back(point);
  }
  ObjectResult result{"empty", "未发现分离的桌面物体", {}};
  if (above->empty()) return result;
  std::vector<pcl::PointIndices> groups;
#ifdef EASY_DEBUG_HAS_OBJECT_CUDA
  if (cuda_groups(*above, c, groups)) result.backend = ClusterBackend::Cuda;
#endif
  if (result.backend == ClusterBackend::None) {
    // extract builds the search tree for its input. Avoid building it twice.
    pcl::EuclideanClusterExtraction<pcl::PointXYZ> cluster;
    cluster.setClusterTolerance(c.cluster_tolerance_m);
    cluster.setMinClusterSize(c.min_cluster_points);
    cluster.setMaxClusterSize(30000);
    cluster.setInputCloud(above);
    cluster.extract(groups);
    result.backend = ClusterBackend::Pcl;
  }
  for (const auto &group : groups) {
    pcl::getMinMax3D(*above, group.indices, low, high);
    if (grid && group.indices.size() >= 50) {
      // An isolated depth outlier must not determine the grasp surface.
      std::vector<float> elevations;
      elevations.reserve(group.indices.size());
      for (int i : group.indices) elevations.push_back((*above)[i].z);
      auto top = elevations.end() - 1 - elevations.size() / 50;
      std::nth_element(elevations.begin(), top, elevations.end());
      high[2] = *top;
    }
    ObjectBox box;
    box.center = {(low[0] + high[0]) / 2., (low[1] + high[1]) / 2., (low[2] + high[2]) / 2.};
    box.size = {std::max(c.voxel_m, double(high[0] - low[0])), std::max(c.voxel_m, double(high[1] - low[1])),
                std::max(c.voxel_m, double(high[2] - low[2]))};
    if (*std::max_element(box.size.begin(), box.size.end()) > c.max_extent_m) continue;
    box.point_count = group.indices.size();
    result.items.push_back(box);
    if (result.items.size() == 20) break;
  }
  if (!result.items.empty()) {
    result.status = "ok";
    result.message = "可见点云包围盒";
  }
  return result;
#endif
}
}  // namespace easy_debug_bridge

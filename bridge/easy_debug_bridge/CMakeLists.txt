cmake_minimum_required(VERSION 3.16)
project(easy_debug_bridge)

if(NOT CMAKE_CXX_STANDARD)
  set(CMAKE_CXX_STANDARD 17)
endif()

find_package(ament_cmake REQUIRED)
find_package(ament_index_cpp REQUIRED)
find_package(rclcpp REQUIRED)
find_package(rclcpp_action REQUIRED)
find_package(action_msgs REQUIRED)
find_package(std_msgs REQUIRED)
find_package(std_srvs REQUIRED)
find_package(sensor_msgs REQUIRED)
find_package(geometry_msgs REQUIRED)
find_package(tf2 REQUIRED)
find_package(tf2_ros REQUIRED)
find_package(nav_msgs REQUIRED)
find_package(diagnostic_msgs REQUIRED)
find_package(trajectory_msgs REQUIRED)
find_package(shape_msgs REQUIRED)
find_package(rosidl_typesupport_introspection_cpp REQUIRED)
find_package(microros_stm32h723_bridge REQUIRED)
# On Humble the generated message targets expose include/<package>, while
# the stack's public C++ headers are installed under the prefix's include/.
get_filename_component(STACK_INCLUDE_DIR
  "${microros_stm32h723_bridge_DIR}/../../../include" ABSOLUTE)
find_package(Boost REQUIRED COMPONENTS system thread)
find_package(ZLIB REQUIRED)
find_package(moveit_msgs QUIET)
find_package(control_msgs QUIET)
find_package(controller_manager_msgs QUIET)

option(EASY_DEBUG_OBJECT_DETECTION "Enable PCL tabletop object detection when available" ON)
option(EASY_DEBUG_OBJECT_CUDA "Accelerate tabletop clustering when CUDA is available" ON)
if(EASY_DEBUG_OBJECT_DETECTION)
  find_package(PCL QUIET COMPONENTS common filters segmentation search sample_consensus)
endif()
add_library(object_detection STATIC src/object_detection.cpp src/fastsam_engine.cpp)
target_include_directories(object_detection PUBLIC include PRIVATE ${Boost_INCLUDE_DIRS})
if(PCL_FOUND AND EASY_DEBUG_OBJECT_DETECTION)
  target_compile_definitions(object_detection PRIVATE EASY_DEBUG_HAS_PCL=1)
  target_include_directories(object_detection SYSTEM PRIVATE ${PCL_INCLUDE_DIRS})
  target_link_libraries(object_detection PUBLIC ${PCL_LIBRARIES})
  if(EASY_DEBUG_OBJECT_CUDA)
    # JetPack installs nvcc here even when the non-interactive SSH PATH omits it.
    include(CheckLanguage)
    set(_bridge_path "$ENV{PATH}")
    set(ENV{PATH} "$ENV{PATH}:/usr/local/cuda/bin")
    check_language(CUDA)
    set(ENV{PATH} "${_bridge_path}")
    if(CMAKE_CUDA_COMPILER)
      if(NOT DEFINED CMAKE_CUDA_ARCHITECTURES AND NOT DEFINED ENV{CUDAARCHS}
          AND NOT CMAKE_CROSSCOMPILING AND EXISTS "/proc/device-tree/compatible")
        file(STRINGS "/proc/device-tree/compatible" _orin REGEX "nvidia,tegra234")
        if(_orin)
          set(CMAKE_CUDA_ARCHITECTURES 87)
        endif()
      endif()
      enable_language(CUDA)
    endif()
    if(CMAKE_CUDA_COMPILER AND CMAKE_CUDA_COMPILER_VERSION VERSION_GREATER_EQUAL 11.4)
      add_library(object_clusters_cuda STATIC src/object_clusters_cuda.cu)
      set_target_properties(object_clusters_cuda PROPERTIES CUDA_STANDARD 17 CUDA_STANDARD_REQUIRED YES)
      target_include_directories(object_clusters_cuda PUBLIC include)
      target_compile_definitions(object_detection PRIVATE EASY_DEBUG_HAS_OBJECT_CUDA=1)
      target_link_libraries(object_detection PUBLIC object_clusters_cuda)
      message(STATUS "CUDA tabletop clustering enabled with PCL fallback")
    else()
      message(STATUS "CUDA 11.4+ compiler unavailable, using PCL tabletop clustering")
    endif()
  endif()
else()
  message(STATUS "PCL tabletop detection disabled; RGBD preview remains available")
endif()
find_package(OpenCV REQUIRED COMPONENTS core imgproc calib3d)
option(EASY_DEBUG_FASTSAM "Enable FastSAM inference with TensorRT 10 when available" ON)
if(EASY_DEBUG_FASTSAM AND PCL_FOUND AND EASY_DEBUG_OBJECT_DETECTION)
  # Inference uses the CUDA runtime only. It also works when nvcc or
  # the separate CUDA point cloud clustering backend is disabled.
  find_package(CUDAToolkit QUIET)
  find_path(TENSORRT_INCLUDE_DIR NvInferRuntime.h)
  find_library(TENSORRT_LIBRARY nvinfer)
  if(TENSORRT_INCLUDE_DIR AND EXISTS "${TENSORRT_INCLUDE_DIR}/NvInferVersion.h")
    file(STRINGS "${TENSORRT_INCLUDE_DIR}/NvInferVersion.h" _trt10
         REGEX "^#define +NV_TENSORRT_MAJOR +10([^0-9]|$)")
  endif()
  if(_trt10 AND TENSORRT_LIBRARY AND TARGET CUDA::cudart)
    target_compile_definitions(object_detection PRIVATE EASY_DEBUG_HAS_FASTSAM=1)
    target_include_directories(object_detection SYSTEM PRIVATE ${TENSORRT_INCLUDE_DIR} ${OpenCV_INCLUDE_DIRS})
    target_link_libraries(object_detection PRIVATE ${TENSORRT_LIBRARY} CUDA::cudart ${OpenCV_LIBS})
    message(STATUS "FastSAM inference enabled with TensorRT 10")
  else()
    message(STATUS "TensorRT 10 or CUDA toolkit unavailable, FastSAM inference disabled")
  endif()
endif()
add_library(rgb_target STATIC src/rgb_target.cpp)
target_compile_definitions(rgb_target PRIVATE EASY_DEBUG_HAS_OPENCV=1)
target_include_directories(rgb_target PUBLIC include PRIVATE ${Boost_INCLUDE_DIRS} ${OpenCV_INCLUDE_DIRS})
target_link_libraries(rgb_target PUBLIC ${OpenCV_LIBS})
find_package(Threads REQUIRED)
add_library(visual_pick STATIC src/visual_pick.cpp)
target_include_directories(visual_pick PUBLIC include PRIVATE ${Boost_INCLUDE_DIRS})
target_link_libraries(visual_pick PUBLIC Threads::Threads)
add_executable(bridge_node src/bridge_node.cpp src/controller_registry.cpp src/trajectory_drive_registry.cpp src/joint4_calibration.cpp src/motor_control.cpp)
target_link_libraries(bridge_node visual_pick rgb_target)
target_link_libraries(bridge_node object_detection)
target_include_directories(bridge_node PRIVATE include ${STACK_INCLUDE_DIR})
ament_target_dependencies(bridge_node
  ament_index_cpp rclcpp rclcpp_action action_msgs std_msgs std_srvs sensor_msgs geometry_msgs nav_msgs diagnostic_msgs
  trajectory_msgs shape_msgs tf2 tf2_ros microros_stm32h723_bridge rosidl_typesupport_introspection_cpp)
find_package(OpenSSL 3.0 REQUIRED COMPONENTS Crypto)
target_link_libraries(bridge_node Boost::system Boost::thread ZLIB::ZLIB OpenSSL::Crypto)
find_package(rebotarm_gateway QUIET)
if(rebotarm_gateway_FOUND)
  find_package(rebotarm_interfaces REQUIRED)
  target_compile_definitions(bridge_node PRIVATE REBOTARM_RUNTIME=1)
  ament_target_dependencies(bridge_node rebotarm_interfaces rebotarm_gateway)
endif()
set(REBOTARM_MSQUIC_ROOT "" CACHE PATH "Explicit MsQuic 2.6 SDK for opt-in QUIC RGBD preview")
if(REBOTARM_MSQUIC_ROOT)
  find_library(REBOTARM_ZSTD zstd REQUIRED)
  target_sources(bridge_node PRIVATE src/quic_preview.cpp)
  target_compile_definitions(bridge_node PRIVATE REBOTARM_QUIC=1)
  target_include_directories(bridge_node SYSTEM PRIVATE "${REBOTARM_MSQUIC_ROOT}/include")
  target_link_libraries(bridge_node ${REBOTARM_ZSTD}
      "${REBOTARM_MSQUIC_ROOT}/lib/libmsquic.so.2")
  set_property(TARGET bridge_node APPEND PROPERTY INSTALL_RPATH "${REBOTARM_MSQUIC_ROOT}/lib")
endif()
if(controller_manager_msgs_FOUND)
  target_compile_definitions(bridge_node PRIVATE EASY_DEBUG_HAS_CONTROLLER_MANAGER=1)
  ament_target_dependencies(bridge_node controller_manager_msgs)
endif()
if(moveit_msgs_FOUND AND control_msgs_FOUND AND controller_manager_msgs_FOUND)
  target_sources(bridge_node PRIVATE src/position_motion.cpp)
  ament_target_dependencies(bridge_node moveit_msgs control_msgs controller_manager_msgs)
else()
  target_sources(bridge_node PRIVATE src/position_motion_unavailable.cpp)
  message(WARNING "MoveIt2 position execution disabled: optional ROS message packages unavailable")
endif()
# v2 task clients are compiled only with a matching control stack.
# Older installations explicitly report identification_action_version=0.

install(TARGETS bridge_node DESTINATION lib/${PROJECT_NAME})
install(DIRECTORY config/ DESTINATION share/${PROJECT_NAME}/config)

if(BUILD_TESTING)
  enable_testing()
  # This test requires the additive v4 interface overlay (see docs/protocol.md).
  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  if(rebotarm_gateway_FOUND)
    find_package(rebotarm_runtime QUIET)
    if(rebotarm_runtime_FOUND)
      add_test(NAME runtime_gateway_ros
        COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_runtime_gateway_ros.py $<TARGET_FILE:bridge_node>)
      set_tests_properties(runtime_gateway_ros PROPERTIES
        ENVIRONMENT "ROS_DOMAIN_ID=191;ROS_LOCALHOST_ONLY=1;PYTHONDONTWRITEBYTECODE=1"
        RUN_SERIAL TRUE TIMEOUT 90)
    endif()
  endif()
  add_test(NAME resource_channel_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_resource_channel.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(resource_channel_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=197;ROS_LOCALHOST_ONLY=1" TIMEOUT 40)
  add_test(NAME topic_interests_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_topic_interests_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(topic_interests_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=198;ROS_LOCALHOST_ONLY=1" TIMEOUT 45)
  add_test(NAME motor_stop_retry_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_motor_stop_retry_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(motor_stop_retry_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=229;ROS_LOCALHOST_ONLY=1" TIMEOUT 30)
  add_test(NAME masked_mit_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_masked_mit_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(masked_mit_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=228;ROS_LOCALHOST_ONLY=1" TIMEOUT 45)
  add_executable(test_session_outbox test/test_session_outbox.cpp)
  target_include_directories(test_session_outbox PRIVATE include)
  add_test(NAME session_outbox COMMAND test_session_outbox)
  add_executable(test_motor_control_core test/test_motor_control_core.cpp)
  target_include_directories(test_motor_control_core PRIVATE include)
  add_test(NAME motor_control_core COMMAND test_motor_control_core)
  add_executable(test_trajectory_drive_core test/test_trajectory_drive_core.cpp)
  target_include_directories(test_trajectory_drive_core PRIVATE include)
  add_test(NAME trajectory_drive_core COMMAND test_trajectory_drive_core)

  add_executable(test_joint4_task_core test/test_joint4_task_core.cpp)
  target_include_directories(test_joint4_task_core PRIVATE include)
  target_compile_options(test_joint4_task_core PRIVATE -UNDEBUG)
  add_test(NAME joint4_task_core COMMAND test_joint4_task_core)

  add_executable(test_trajectory_task_core test/test_trajectory_task_core.cpp)
  target_include_directories(test_trajectory_task_core PRIVATE include)
  target_compile_options(test_trajectory_task_core PRIVATE -UNDEBUG)
  add_test(NAME trajectory_task_core COMMAND test_trajectory_task_core)
  add_executable(test_trajectory_task_protocol test/test_trajectory_task_protocol.cpp)
  target_include_directories(test_trajectory_task_protocol PRIVATE include ${Boost_INCLUDE_DIRS} ${STACK_INCLUDE_DIR})
  add_test(NAME trajectory_task_protocol COMMAND test_trajectory_task_protocol)
  add_executable(test_gravity_task_core test/test_gravity_task_core.cpp)
  target_include_directories(test_gravity_task_core PRIVATE include)
  target_compile_options(test_gravity_task_core PRIVATE -UNDEBUG)
  add_test(NAME gravity_task_core COMMAND test_gravity_task_core)
  add_executable(test_rgb_target test/test_rgb_target.cpp)
  target_link_libraries(test_rgb_target rgb_target)
  add_test(NAME rgb_target COMMAND test_rgb_target)
  add_executable(test_visual_pick test/test_visual_pick.cpp)
  target_link_libraries(test_visual_pick visual_pick)
  add_test(NAME visual_pick_isolated COMMAND test_visual_pick)
  add_executable(test_fastsam_masks test/test_fastsam_masks.cpp)
  target_include_directories(test_fastsam_masks PRIVATE include)
  add_test(NAME fastsam_masks COMMAND test_fastsam_masks)
  add_executable(test_object_detection_core test/test_object_detection_core.cpp)
  target_link_libraries(test_object_detection_core Threads::Threads)
  target_include_directories(test_object_detection_core PRIVATE include)
  add_test(NAME object_detection_core COMMAND test_object_detection_core)
  add_executable(test_object_detection test/test_object_detection.cpp)
  target_link_libraries(test_object_detection object_detection)
  add_test(NAME object_detection COMMAND test_object_detection ${CMAKE_CURRENT_SOURCE_DIR}/config/object_detection.json)
  if(TARGET object_clusters_cuda)
    add_executable(test_object_clusters_cuda test/test_object_clusters_cuda.cpp)
    target_include_directories(test_object_clusters_cuda SYSTEM PRIVATE ${CMAKE_CUDA_TOOLKIT_INCLUDE_DIRECTORIES})
    target_link_libraries(test_object_clusters_cuda object_detection)
    add_test(NAME object_clusters_cuda COMMAND test_object_clusters_cuda)
    set_tests_properties(object_clusters_cuda PROPERTIES SKIP_RETURN_CODE 77 TIMEOUT 60)
  endif()
  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  add_test(NAME motor_parameters_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_motor_parameters_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(motor_parameters_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=225;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 45)
  add_test(NAME motor_control_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_motor_control_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(motor_control_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=227;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
  add_test(NAME motor_lease_hold_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_motor_lease_hold_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(motor_lease_hold_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=227;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 45)
  add_test(NAME motor_recovery_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_motor_recovery_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(motor_recovery_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=227;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
  if(controller_manager_msgs_FOUND)
    add_test(NAME joint4_task_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_joint4_task_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(joint4_task_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=222;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 100)
  endif()
  add_test(NAME gravity_task_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_gravity_task_ros.py $<TARGET_FILE:bridge_node>)
  set_tests_properties(gravity_task_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=220;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 60)
  set(CONTROLLERS_TEST_MODE "")
  if(NOT controller_manager_msgs_FOUND)
    set(CONTROLLERS_TEST_MODE "--unsupported")
  elseif(NOT moveit_msgs_FOUND OR NOT control_msgs_FOUND)
    set(CONTROLLERS_TEST_MODE "--no-moveit")
  endif()
  add_test(NAME controllers_info_ros
    COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_controllers_info_ros.py $<TARGET_FILE:bridge_node> ${CONTROLLERS_TEST_MODE})
  set_tests_properties(controllers_info_ros PROPERTIES
    ENVIRONMENT "ROS_DOMAIN_ID=218;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
  if(controller_manager_msgs_FOUND)
    find_package(Threads REQUIRED)
    add_executable(test_controller_registry_transport test/test_controller_registry_transport.cpp src/controller_registry.cpp)
    target_include_directories(test_controller_registry_transport PRIVATE include)
    target_compile_definitions(test_controller_registry_transport PRIVATE EASY_DEBUG_HAS_CONTROLLER_MANAGER=1)
    ament_target_dependencies(test_controller_registry_transport rclcpp controller_manager_msgs)
    target_link_libraries(test_controller_registry_transport Threads::Threads)
    add_test(NAME controller_registry_transport COMMAND test_controller_registry_transport)
    set_tests_properties(controller_registry_transport PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=219;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 30)
  endif()
  add_executable(test_bridge_core test/test_bridge_core.cpp)
  target_include_directories(test_bridge_core PRIVATE include)
  add_test(NAME bridge_core COMMAND test_bridge_core)
  add_executable(test_capture_core test/test_capture_core.cpp)
  target_include_directories(test_capture_core PRIVATE include)
  target_link_libraries(test_capture_core ZLIB::ZLIB)
  add_test(NAME capture_core COMMAND test_capture_core)
  add_executable(test_position_model test/test_position_model.cpp)
  target_include_directories(test_position_model PRIVATE include)
  add_test(NAME position_model COMMAND test_position_model)
  target_link_libraries(test_bridge_core ZLIB::ZLIB)
  add_executable(test_tcp_pose_core test/test_tcp_pose_core.cpp)
  target_include_directories(test_tcp_pose_core PRIVATE include)
  add_test(NAME tcp_pose_core COMMAND test_tcp_pose_core)
  add_executable(test_clock_sync_core test/test_clock_sync_core.cpp)
  target_include_directories(test_clock_sync_core PRIVATE include)
  add_test(NAME clock_sync_core COMMAND test_clock_sync_core)
  add_executable(test_tcp_pose_model test/test_tcp_pose_model.cpp)
  target_include_directories(test_tcp_pose_model PRIVATE include)
  add_test(NAME tcp_pose_model COMMAND test_tcp_pose_model)
  add_executable(test_topic_json test/test_topic_json.cpp)
  target_include_directories(test_topic_json PRIVATE include)
  ament_target_dependencies(test_topic_json rclcpp std_msgs trajectory_msgs rosidl_typesupport_introspection_cpp)
  add_test(NAME topic_json COMMAND test_topic_json)
  if(moveit_msgs_FOUND AND control_msgs_FOUND AND controller_manager_msgs_FOUND)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_test(NAME identification_range_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_identification_range_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(identification_range_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=188;ROS_LOCALHOST_ONLY=1;PYTHONDONTWRITEBYTECODE=1"
      RUN_SERIAL TRUE TIMEOUT 60)
    add_test(NAME trajectory_drive_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_trajectory_drive_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(trajectory_drive_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=212;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
    find_package(controller_manager REQUIRED)
    find_package(joint_trajectory_controller REQUIRED)
    find_package(hardware_interface REQUIRED)
    add_test(NAME jtc_receipt_timing_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_jtc_receipt_timing_ros.py)
    set_tests_properties(jtc_receipt_timing_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=224;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 60)
    add_test(NAME trajectory_task_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_trajectory_task_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(trajectory_task_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=221;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
    add_test(NAME capture_action_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_capture_action_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(capture_action_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=219;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
    add_test(NAME position_group_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_position_group_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(position_group_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=217;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
    add_test(NAME gripper_motion_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_gripper_motion_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(gripper_motion_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=213;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
    add_test(NAME clock_sync_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_clock_sync_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(clock_sync_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=215;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
    if(PCL_FOUND AND EASY_DEBUG_OBJECT_DETECTION)
    add_test(NAME rgb_target_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_rgb_target_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(rgb_target_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=226;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
    endif()
    add_test(NAME object_detection_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_object_detection_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(object_detection_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=215;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
    if(rebotarm_gateway_FOUND)
      add_test(NAME runtime_objects_ros
        COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_runtime_objects.py $<TARGET_FILE:bridge_node>)
      set_tests_properties(runtime_objects_ros PROPERTIES
        ENVIRONMENT "ROS_DOMAIN_ID=189;ROS_LOCALHOST_ONLY=1;PYTHONDONTWRITEBYTECODE=1"
        RUN_SERIAL TRUE TIMEOUT 75)
    endif()
    add_test(NAME delivery_load_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_delivery_load_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(delivery_load_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=201;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 60)
    add_test(NAME rgbd_stream_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_rgbd_stream_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(rgbd_stream_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=216;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
    add_test(NAME model_query_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_model_query_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(model_query_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=212;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 90)
    add_test(NAME controller_health_ros
      COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/test/test_controller_health_ros.py $<TARGET_FILE:bridge_node>)
    set_tests_properties(controller_health_ros PROPERTIES
      ENVIRONMENT "ROS_DOMAIN_ID=214;ROS_LOCALHOST_ONLY=1" RUN_SERIAL TRUE TIMEOUT 120)
  endif()
  # Release runtime images must still execute every test assertion. Some tests
  # also synchronize inside assert(), so NDEBUG changes their execution.
  add_executable(test_assertions_enabled test/test_assertions_enabled.cpp)
  add_test(NAME assertions_enabled COMMAND test_assertions_enabled)
  get_property(bridge_targets DIRECTORY PROPERTY BUILDSYSTEM_TARGETS)
  foreach(test_target IN LISTS bridge_targets)
    if(test_target MATCHES "^test_")
      target_compile_options(${test_target} PRIVATE -UNDEBUG)
    endif()
  endforeach()
  get_property(bridge_tests DIRECTORY PROPERTY TESTS)
  foreach(test_name IN LISTS bridge_tests)
    get_property(test_timeout TEST ${test_name} PROPERTY TIMEOUT)
    if(NOT test_timeout)
      set_tests_properties(${test_name} PROPERTIES TIMEOUT 60)
    endif()
  endforeach()
endif()
ament_package()

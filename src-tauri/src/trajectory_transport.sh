# Capture the deployment environment before ros_transport.sh may supply the
# Bridge default. Never replace a deployment or workspace-specific profile.
arm_explicit_dds="${FASTRTPS_DEFAULT_PROFILES_FILE:-}${FASTDDS_DEFAULT_PROFILES_FILE:-}"
arm_trajectory_supervisor() {
    local profile="$ws/install/microros_stm32h723_bridge/share/microros_stm32h723_bridge/config/fastdds_trajectory.xml"
    local fallback="$HOME/easy_debug_bridge/install/easy_debug_bridge/share/easy_debug_bridge/config/fastdds_udp.xml"
    case "${RMW_IMPLEMENTATION:-}" in
        ''|rmw_fastrtps_cpp|rmw_fastrtps_dynamic_cpp)
            if [[ -z "$arm_explicit_dds" && -z "${FASTDDS_DEFAULT_PROFILES_FILE:-}" &&
                  "${FASTRTPS_DEFAULT_PROFILES_FILE:-$fallback}" == "$fallback" &&
                  -f "$profile" && -r "$profile" && -s "$profile" ]]; then
                export FASTRTPS_DEFAULT_PROFILES_FILE="$profile"
            fi
            ;;
    esac
    # Called in the background. Keep $! bound to the original supervisor
    # and leave the observer, planner and other SSH commands unchanged.
    exec setsid nohup bash "$ws/scripts/start_arm_teleop.sh" "$@"
}

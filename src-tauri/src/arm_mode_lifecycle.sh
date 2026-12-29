# Sourced by the fixed arm-mode SSH command. Never publish a one-shot HOLD:
# firmware requires an uninterrupted stream until DISABLE is acknowledged.
arm_progress() { printf 'ARM_STAGE|%s|%s\n' "$1" "$2"; }

# A normal planner failure occurs after controller startup has finished. Keep
# its live command owner, but prove that this script will not configure or
# enable controllers later. Timeouts/signals remain unknown, never settled.
arm_start_planner() {
    local result=0
    moveit_manage start || result=$?
    if [[ "$result" == 1 ]]; then
        printf 'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"planner_failed","schema_version":1}\n'
    fi
    return "$result"
}

arm_rotate_log() {
    local file="$1" directory archive
    [[ -e "$file" || -L "$file" ]] || return 0
    directory="${file%/*}/history"
    mkdir -p "$directory" || return 1
    archive=$(mktemp "$directory/$(basename "$file").XXXXXXXX") || return 1
    # Preserve the previous inode so a same-size restart cannot look like an
    # append to the session's old byte cursor, even with identical log text.
    mv -- "$file" "$archive" || return 1
}

arm_tools="${LEADER_FOLLOWER_WS:-}/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge"
# Only managed trajectory commands load trajectory_transport.sh. Scope its
# exports to the client so the planner and unrelated tools keep their profile.
arm_session_timeout() (
    if declare -F arm_trajectory_dds >/dev/null; then
        arm_trajectory_dds
    fi
    timeout "$@"
)

arm_read_hardware() {
    if [[ -f "$arm_tools/trajectory_session.py" ]]; then
        arm_session_timeout 5 python3 "$arm_tools/trajectory_session.py" hardware
    else
        timeout 5 ros2 topic echo /stm32/status microros_stm32h723_bridge/msg/HardwareStatus --once --no-daemon --qos-reliability best_effort --qos-durability volatile
    fi
}

arm_status() {
    local sample
    sample=$(arm_read_hardware 2>&1) || {
        echo "Cannot read fresh STM32 HardwareStatus: $sample" >&2
        return 1
    }
    arm_mode=$(awk '/^mode:/ {print $2; exit}' <<<"$sample")
    arm_mask=$(awk '/^active_joint_mask:/ {print $2; exit}' <<<"$sample")
    arm_fault=$(awk '/^fault_code:/ {print $2; exit}' <<<"$sample")
    arm_sequence=$(awk '/^last_command_sequence:/ {print $2; exit}' <<<"$sample")
    arm_stamp_sec=$(awk '/^    sec:/ {print $2; exit}' <<<"$sample")
    arm_stamp_nsec=$(awk '/^    nanosec:/ {print $2; exit}' <<<"$sample")
    if [[ ! "$arm_mode" =~ ^[0-3]$ || ! "$arm_fault" =~ ^[0-9]+$ || ! "$arm_sequence" =~ ^[0-9]+$ ]]; then
        echo "Invalid STM32 HardwareStatus: $sample" >&2
        return 1
    fi
    if [[ "$arm_fault" == 11 ]]; then
        echo "STM32 COMMAND_LOSS_LATCHED (11): reset STM32 on site before retrying." >&2
        return 1
    fi
    # The stack can resume after STALE_SEQUENCE only while already disabled.
    if [[ "$arm_fault" != 0 && !( "$arm_fault" == 4 && "$arm_mode" == 3 ) ]]; then
        echo "STM32 fault_code=$arm_fault mode=$arm_mode; refusing arm-mode change." >&2
        return 1
    fi
}

# Hardware presence is read again after safe cleanup. Invalid/missing masks must
# never silently opt into a seventh motor. VLA keeps its existing six-axis path.
arm_trajectory_gripper() {
    arm_gripper=false
    [[ "${1:-trajectory}" != vla ]] || return 0
    arm_status || return 1
    if [[ ! "$arm_mask" =~ ^[0-9]{1,3}$ ]] || (( 10#$arm_mask > 127 )); then
        echo "Missing/invalid active_joint_mask; cannot select calibrated gripper mode." >&2
        return 1
    fi
    if (( (10#$arm_mask & 64) != 0 )); then arm_gripper=true; fi
}

# No retained sample or sequence drop proves a reboot. Recovery requires three
# newly received, progressing firmware samples; it only authorizes cleanup.
arm_confirm_disabled() {
    local previous_sec=-1 previous_nsec=-1 i
    for i in 1 2 3; do
        arm_status || return 1
        if [[ "$arm_mode" != 3 || "$arm_fault" != 0 ||
              ! "$arm_stamp_sec" =~ ^[0-9]{1,10}$ || ! "$arm_stamp_nsec" =~ ^[0-9]{1,9}$ ]] ||
           (( 10#$arm_stamp_nsec >= 1000000000 )); then
            echo "Recovery requires fresh fault-free DISABLE feedback with a valid timestamp; command processes preserved." >&2
            return 1
        fi
        if (( 10#$arm_stamp_sec < previous_sec ||
              (10#$arm_stamp_sec == previous_sec && 10#$arm_stamp_nsec <= previous_nsec) )); then
            echo "HardwareStatus timestamp did not advance; refusing stale/reset-in-progress recovery." >&2
            return 1
        fi
        previous_sec=$((10#$arm_stamp_sec))
        previous_nsec=$((10#$arm_stamp_nsec))
        [[ "$i" == 3 ]] || sleep 0.2
    done
}

# The launch is immutable process provenance. A resident Manager can change
# drive, so this value alone must not select the RETURN implementation.
arm_controller_profile() {
    local pid="$1" parent identity domain
    # This script is part of bash -lc's command line. Do not put the
    # complete executable or launch search strings in that command line.
    local launch_prefix="ros2 launch microros_stm32h723_bridge"
    parent=$(ps -p "$pid" -o ppid= | tr -d ' ') || return 1
    [[ "$parent" =~ ^[1-9][0-9]+$ ]] || return 1
    identity=$(arm_owner_identity "$parent") || return 1
    domain=$(arm_controller_domain "$parent") || return 1
    [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || return 1
    case "$(tail -n 1 <<<"$identity") " in
        *"$launch_prefix trajectory_pos_vel.launch.py "*) echo POS_VEL ;;
        *"$launch_prefix trajectory_mit.launch.py "*) echo MIT ;;
        *"$launch_prefix stm32h723_arm.launch.py "*) echo legacy ;;
        *) return 1 ;;
    esac
}

arm_running_profile() {
    local launch snapshot
    launch=$(arm_controller_profile "$1") || return 1
    if [[ "$launch" == legacy || ! -f "$arm_tools/trajectory_session.py" ]]; then
        [[ "$launch" == legacy || ! -f "$arm_tools/trajectory_switch.py" ]] || return 1
        echo "$launch"
        return
    fi
    snapshot=$(arm_session_timeout 6 python3 "$arm_tools/trajectory_session.py" runtime) || return 1
    python3 -c '
import json, sys
r = json.load(sys.stdin)
drive = r.get("drive_mode")
if (drive not in ("MIT", "POS_VEL") or r.get("manager_pid") != int(sys.argv[1])
        or r.get("managed") is not True or r.get("active") is not True
        or r.get("motion_inhibited") is not False or r.get("ready") is not True):
    sys.exit("Current managed drive is not verified")
if r.get("resident_switch") is True:
    if r.get("prepared") is not False or r.get("launch_drive_mode") != sys.argv[2]:
        sys.exit("Resident launch identity is not verified")
elif drive != sys.argv[2]:
    sys.exit("Running drive conflicts with launch")
preset = r.get("identification", "none")
if preset != "none":
    mit = preset in ("gravity", "friction") and drive == "MIT"
    pos_vel = (preset == "gravity_pos_vel" and drive == "POS_VEL" and sys.argv[2] == drive
               and r.get("launch_drive_mode") == drive and r.get("prepared") is False
               and r.get("joint_mask") == 127 and r.get("gravity_profiles_version") == 1
               and r.get("first_pos_vel_ack") is True and r.get("first_mit_ack") is False)
    if not (mit or pos_vel) or sys.argv[3] != "1":
        sys.exit("请先支撑并退出辨识模式。未确认回零，不会自动执行 RETURN。")
print(drive)
' "$1" "$launch" "${arm_home_confirmed:-0}" <<<"$snapshot"
}

arm_has_controller() {
    local pid domain found=1
    arm_manager_pid=""
    for pid in $(pgrep -f '^/opt/ros/humble/lib/[c]ontroller_manager/ros2_control_node( |$)'); do
        domain=$(arm_controller_domain "$pid") || return 2
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || continue
        [[ -z "$arm_manager_pid" ]] || return 2
        arm_manager_pid="$pid"
        found=0
    done
    return "$found"
}

arm_safe_stop() {
    local response deadline owner call_status=0 service="${1:-safe_stop}"
    arm_status || return 1
    arm_has_controller && owner=0 || owner=$?
    if [[ "$owner" == 2 ]]; then
        echo "Cannot determine controller ownership; command processes preserved." >&2
        return 1
    fi
    if [[ "${arm_prepared:-0}" == 1 && ( "$arm_mode" != 3 || "$arm_fault" != 0 ) ]]; then
        echo "Drive changed after prepare; refusing to repeat DISABLE." >&2
        return 1
    fi
    if [[ "$owner" == 0 ]]; then
        # A physical reset can leave the old controller active above a disabled
        # MCU. Do not ask that obsolete session to RETURN and re-enable motors.
        if [[ "$arm_mode" == 3 && "$arm_fault" == 0 ]]; then
            arm_confirm_disabled || return 1
            if [[ "$service" == disable ]]; then arm_reset_proof=1; fi
            echo "Firmware is already persistently DISABLE; cleanup will not request RETURN."
            return 0
        fi
        if [[ "$service" == safe_stop ]]; then
            local profile
            profile=$(arm_running_profile "$arm_manager_pid") || {
                echo "Cannot verify controller launch for PID $arm_manager_pid; refusing RETURN." >&2
                return 1
            }
            if [[ "$profile" == POS_VEL ]]; then
                if [[ "${arm_home_confirmed:-0}" != 1 || ! -x "$arm_tools/trajectory_home.py" ]]; then
                    echo "POS_VEL requires explicit supported home and the updated trajectory_home.py. No legacy RETURN issued." >&2
                    printf 'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"stop_rejected","schema_version":1}\n'
                    return 1
                fi
                arm_progress safe-stop "POS_VEL 六轴轨迹回零，核验停稳与关闭回执"
                timeout 90 python3 "$arm_tools/trajectory_home.py" --support-confirmed --manager-pid "$arm_manager_pid" || {
                    echo "POS_VEL home not confirmed; preserving controller without retry." >&2
                    return 1
                }
                arm_confirm_disabled || return 1
                return 0
            fi
        fi
        # Keep ros2_control alive throughout its existing RETURN -> DISABLE flow.
        response=$(timeout 10 ros2 service call "/microros_stm32h723_hardware/$service" std_srvs/srv/Trigger '{}' 2>&1) || call_status=$?
        if (( call_status != 0 )) ||
           ! grep -Eq 'success=(True|true)|success:[[:space:]]*true' <<<"$response"; then
            echo "Hardware safe-stop unavailable/rejected: $response; checking whether firmware is already safely DISABLE." >&2
            if ! arm_confirm_disabled; then
                # Only this definitive service refusal proves RETURN was not
                # started. A timeout or arbitrary error may still be executing.
                if [[ "$call_status" == 0 && "$service" == safe_stop ]] &&
                   grep -Eq 'success=(False|false)|success:[[:space:]]*false' <<<"$response" &&
                   grep -Fq 'POS_VEL does not implement legacy RETURN; use trajectory stop/hold or explicit supported DISABLE' <<<"$response"; then
                    printf 'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"stop_rejected","schema_version":1}\n'
                    echo "POS_VEL 不支持旧 RETURN 回零；本次退出已拒绝。已回零也不等于输出关闭：请确认现场支撑后使用直接关闭输出，再重新启动轨迹控制器。" >&2
                fi
                return 1
            fi
            echo "Firmware is persistently DISABLE; reclaiming the old session without enabling outputs."
            return 0
        fi
        deadline=$((SECONDS + 30))
        while (( SECONDS < deadline )); do
            arm_status || return 1
            if [[ "$arm_mode" == 3 && "$arm_fault" == 0 ]]; then
                echo "STM32 confirmed DISABLE sequence=$arm_sequence before stopping processes."
                return 0
            fi
            sleep 0.2
        done
        echo "STM32 did not confirm DISABLE (mode=$arm_mode fault=$arm_fault sequence=$arm_sequence); command processes were preserved. RETURN must finish before switching; explicit supported-arm DISABLE remains available." >&2
        # The service was accepted and this bounded observation has ended. This
        # proves only that this script will not perform later cleanup/startup;
        # the live controller may still be RETURNing. Never claim output is off.
        printf 'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"stop_wait_expired","schema_version":1}\n'
        return 1
    fi
    if [[ "$arm_mode" != 3 ]]; then
        echo "STM32 is not DISABLE and no ros2_control safe-stop owner is running; refusing to interrupt commands." >&2
        return 1
    fi
}

arm_controller_domain() {
    local environment
    environment=$(tr '\0' '\n' < "/proc/$1/environ") || return 1
    sed -n 's/^ROS_DOMAIN_ID=//p' <<<"$environment"
}

# The launch parent reaps ros2_control_node, so this shell cannot use wait
# to distinguish a successful exit from a crash. Inspect only new launch
# output in the same opened file, with the specific manager PID.
arm_check_manager_exit() {
    local pid="$1" fd="$2" offset="$3" deadline=$((SECONDS + 3)) events
    while (( SECONDS < deadline )); do
        events=$(tail -c "+$offset" "/dev/fd/$fd" 2>/dev/null) || break
        if grep -E "ros2_control_node-[0-9]+.*process has died .*pid $pid," <<<"$events" >&2; then
            echo "Controller $pid crashed during shutdown; refusing automatic restart." >&2
            return 1
        fi
        if grep -Eq "ros2_control_node-[0-9]+.*process has finished cleanly .*pid $pid\]" <<<"$events"; then
            echo "Verified clean launch exit of controller $pid."
            return 0
        fi
        sleep .1
    done
    echo "Controller $pid disappeared without a clean launch exit receipt; check the trajectory log." >&2
    return 1
}

# Only an explicitly supported force-exit may ask the live native owner for
# DISABLE. The observer is read-only. Never publish via the obsolete Manager.
arm_wait_reset_receipt() {
    arm_session_timeout 16 python3 - "$arm_tools" "$arm_sequence" <<'PY'
import sys
import time
sys.path.insert(0, sys.argv[1])
from trajectory_session import request

def read():
    m = request("motor", 4)
    if not (m["protocol_version"] == 4 and m["boot_id"] > 0 and m["control_epoch"] > 0
            and m["mode"] == 3 and m["fault_code"] == 0 and m["lease_id"] == 0
            and m["enabled_joint_mask"] == 0 and m["switching"] is False
            and m["operation_state"] in (0, 2, 3, 4) and type(m["disabled_verified"]) is bool):
        sys.exit("强制退出未取得无故障、无租约的 DISABLE 状态，保留控制器")
    return m

first = read()
boot, epoch, seq = first["boot_id"], first["control_epoch"], first["last_command_sequence"]
if seq != int(sys.argv[2]):
    sys.exit("硬件与驱动序列不一致，保留控制器")
if seq and first["disabled_verified"]:
    sys.exit(0)
stamp = first["header"]["stamp"]
stamp_ns = stamp["sec"] * 10**9 + stamp["nanosec"]
if stamp_ns <= 0 or not 0 <= stamp["nanosec"] < 10**9:
    sys.exit("驱动反馈时间戳无效，保留控制器")
print(f"ARM_STAGE|cleanup|DISABLE_PROOF {boot} {epoch} {seq} {stamp_ns}", flush=True)
end = time.monotonic() + 10
while time.monotonic() < end:
    m = read()
    if (m["boot_id"], m["control_epoch"]) != (boot, epoch):
        sys.exit("等待关闭回执期间 STM32 重启或控制代次变化，保留控制器")
    current = m["last_command_sequence"]
    if seq and (not current or (current - seq) % (2**32) >= 2**31):
        sys.exit("关闭回执序列倒退，保留控制器")
    if m["disabled_verified"] and current:
        sys.exit(0)
    time.sleep(.1)
sys.exit("等待本次启动的 DISABLE 关闭回执超时，保留控制器，不自动重发")
PY
}

arm_stop_controller() {
    local pid domain deadline state identity profile parent exit_log exit_fd offset rc
    local -a recovery_args=()
    if [[ "${1:-}" == recover-reset ]]; then recovery_args=(--recover-reset); fi
    for pid in $(pgrep -f '^/opt/ros/humble/lib/[c]ontroller_manager/ros2_control_node( |$)'); do
        domain=$(arm_controller_domain "$pid") || return 1
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || continue
        identity=$(arm_owner_identity "$pid") || return 1
        arm_status || return 1
        if [[ "$arm_mode" != 3 || "$arm_fault" != 0 ]]; then
            echo "Refusing to stop controller $pid without fault-free DISABLE acknowledgement." >&2
            return 1
        fi
        profile=$(arm_controller_profile "$pid") || {
            echo "Unverified controller launch for PID $pid; preserving manager." >&2
            return 1
        }
        if [[ "$profile" != legacy ]]; then
            if [[ "${1:-}" == recover-reset && "${arm_reset_proof:-0}" == 1 ]]; then
                [[ "$pid" == "$arm_manager_pid" && "$(arm_owner_identity "$pid")" == "$identity" ]] || return 1
                arm_wait_reset_receipt || return 1
                arm_confirm_disabled && [[ "$arm_sequence" != 0 ]] || return 1
            fi
            arm_progress cleanup "核验关闭回执并卸载受管轨迹控制器"
            [[ "$(arm_owner_identity "$pid")" == "$identity" ]] || return 1
            timeout 30 python3 "$arm_tools/trajectory_shutdown.py" --manager-pid "$pid" "${recovery_args[@]}" || {
                echo "Controller drain not confirmed; preserving manager and supervisor." >&2
                return 1
            }
            arm_status || return 1
            [[ "$arm_mode" == 3 && "$arm_fault" == 0 ]] || return 1
        fi
        exit_fd=""
        if [[ "$profile" != legacy ]]; then
            parent=$(ps -p "$pid" -o ppid= | tr -d ' ') || parent=""
            exit_log="$HOME/.cache/robot-console/arm-trajectory.log"
            if [[ "$parent" =~ ^[1-9][0-9]+$ && -f "$exit_log" && "$exit_log" -ef "/proc/$parent/fd/1" ]]; then
                exec {exit_fd}<"$exit_log" || return 1
                [[ "/dev/fd/$exit_fd" -ef "/proc/$parent/fd/1" ]] || return 1
                offset=$(wc -c <"/dev/fd/$exit_fd") || return 1
                offset=$((offset + 1))
            fi
        fi
        [[ "$(arm_owner_identity "$pid")" == "$identity" && "$(arm_controller_profile "$pid")" == "$profile" ]] || return 1
        domain=$(arm_controller_domain "$pid") || return 1
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || return 1
        # The script can exit while its separately grouped controller survives.
        # Stop this domain confirmed-disabled publisher before the supervisor.
        kill -INT "$pid" || return 1
        deadline=$((SECONDS + 20))
        while kill -0 "$pid" 2>/dev/null; do
            state=$(ps -p "$pid" -o stat=)
            [[ "$state" == Z* ]] && break
            if (( SECONDS >= deadline )); then
                echo "Controller $pid did not exit; no forced termination, PID file preserved." >&2
                return 1
            fi
            sleep 0.25
        done
        if [[ -n "$exit_fd" ]]; then
            rc=0
            arm_check_manager_exit "$pid" "$exit_fd" "$offset" || rc=$?
            exec {exit_fd}<&-
            (( rc == 0 )) || return 1
        elif [[ "$profile" != legacy ]]; then
            echo "No matching desktop launch log for $pid; process disappearance checked, exit code unavailable." >&2
        fi
    done
}

stop_pg() {
    local file="$1" marker="$2" pid deadline domain
    pid=$(cat "$file" 2>/dev/null || true)
    if [[ "$(alive_pid "$pid" "$marker")" == 1 ]]; then
        domain=$(arm_controller_domain "$pid") || return 1
        if [[ "${domain:-0}" != "${ROS_DOMAIN_ID:-0}" ]]; then
            echo "Arm supervisor PID file belongs to ROS_DOMAIN_ID=$domain; preserved, refusing cross-domain cleanup." >&2
            return 1
        fi
        # Signal only the supervisor. Its children have separate process groups;
        # a group signal or short escalation can interrupt its cleanup trap.
        kill -TERM "$pid" || return 1
        deadline=$((SECONDS + 90))
        while [[ "$(alive_pid "$pid" "$marker")" == 1 ]]; do
            if (( SECONDS >= deadline )); then
                echo "Arm supervisor $pid is still cleaning up; PID file preserved, no forced termination." >&2
                return 1
            fi
            sleep 0.25
        done
    fi
    rm -f "$file"
}

wait_arm_ready() {
    local pid="$1" log="$2" marker="$3" deadline stage previous_stage=""
    deadline=$((SECONDS + 180))
    while (( SECONDS < deadline )); do
        if [[ "$(alive_pid "$pid" "start_arm_teleop")" != 1 ]]; then
            cat "$log" >&2
            echo "Arm startup exited before its end-to-end self-check passed." >&2
            # Reserve 73 for our own managed launcher's normal exit 1.
            # A missed PID, signal, timeout or unverified child cannot prove it.
            if [[ "${4:-}" == managed ]] && ! builtin kill -0 "$pid" 2>/dev/null; then
                local result=0
                wait "$pid" 2>/dev/null || result=$?
                if [[ "$result" == 1 ]]; then return 73; fi
            fi
            return 1
        fi
        stage=$(grep -E '^\[[1-9]/9\]' "$log" | tail -n 1)
        if [[ -n "$stage" && "$stage" != "$previous_stage" ]]; then
            arm_progress startup "$stage"
            previous_stage="$stage"
        fi
        if [[ "${4:-}" == managed ]] && grep -Eq 'Motion inhibited:|(^| )(MIT|POS_VEL) startup stopped:' "$log"; then
            grep -Em1 'Motion inhibited:|(^| )(MIT|POS_VEL) startup stopped:' "$log" >&2
            echo "Managed activation failed; preserve ownership until remote exit is confirmed." >&2
            return 1
        fi
        if grep -Fq "$marker" "$log"; then
            arm_progress startup "启动脚本自检通过，核验下位机命令回执"
            arm_status || return 1
            if [[ "$arm_fault" != 0 || "$arm_mode" == 3 || "$arm_sequence" == 0 ]]; then
                echo "Arm self-check completed but STM32 is not accepting active commands (mode=$arm_mode fault=$arm_fault sequence=$arm_sequence)." >&2
                return 1
            fi
            return 0
        fi
        sleep 0.5
    done
    tail -n 60 "$log" >&2
    echo "Arm startup timed out; inspect its log and use Stop to request a confirmed safe shutdown." >&2
    return 1
}

# 0=not owns, 1=owns, 2=unknown (pid alive but unreadable). Used by Start VLA fail-closed.
owns_ros2() {
    local pid="$1" log="$2" marker="$3"
    if [ "$(alive_pid "$pid" "$marker")" != 1 ]; then
        echo 0
        return
    fi
    case "$pid" in *[!0-9]*|""|0)
        echo 2
        return
        ;;
    esac
    if pgrep -P "$pid" -a 2>/dev/null | grep -Eq '(stm32h723_arm|trajectory_mit|trajectory_pos_vel)[.]launch[.]py( |$)'; then
        echo 1
        return
    fi
    if [ -f "$log" ] && grep -Fq 'Starting STM32H723 arm ros2_control' "$log" 2>/dev/null; then
        echo 1
        return
    fi
    echo 0
}

# Check only arm command owners in this ROS domain. Unknown/unreadable owners
# block startup; do not force-kill arbitrary ROS processes to claim cleanliness.
arm_owner_pattern='^((/usr/bin/python3( -u)? )?(/opt/ros/humble/lib/[c]ontroller_manager/ros2_control_node|/[^ ]*/joint_state_relay/(relay_node|leader_driver)|/[^ ]*/[r]obo_driver/driver)|bash [^ ]*/scripts/start_arm_teleop.sh|/usr/bin/python3 /opt/ros/humble/bin/ros2 launch (microros_stm32h723_bridge (stm32h723_arm|trajectory_mit|trajectory_pos_vel)[.]launch[.]py|joint_state_relay relay_to_microros_arm.launch.py))( |$)'
arm_launch_child_pattern='^(/opt/ros/humble/lib/[r]obot_state_publisher/robot_state_publisher|((/usr/bin/)?python3 )?/[^ ]*/microros_stm32h723_bridge/(stm32_state_republisher|activate_pos_vel)[.]py|(/usr/bin/python3 )?/opt/ros/humble/lib/[c]ontroller_manager/spawner (joint_state_broadcaster|gravity_compensation_controller|joint4_calibration_controller|arm_trajectory_controller|arm_teleop_controller|gripper_teleop_controller|gripper_trajectory_controller|vla_position_controller))( |$)'

arm_owner_identity() {
    local command owner started
    command=$(ps -p "$1" -o args=) || return 1
    [[ "$command" =~ $arm_owner_pattern || "$command" =~ $arm_launch_child_pattern ]] || return 1
    owner=$(ps -p "$1" -o uid= | tr -d ' ') || return 1
    [[ "$owner" == "$(id -u)" ]] || return 1
    # /proc start ticks disambiguate reused PIDs; CPU counters are not identity.
    started=$(awk '{sub(/^.*\) /, ""); print $20}' "/proc/$1/stat") || return 1
    [[ "$started" =~ ^[0-9]+$ ]] || return 1
    printf '%s\n%s\n' "$started" "$command"
}

arm_owner_signal() {
    local ignored
    ignored=$(awk '/^SigIgn:/ {print $2}' "/proc/$1/status") || return 1
    [[ "$ignored" =~ ^[0-9a-fA-F]+$ ]] || return 1
    # Detached background Python launchers can inherit ignored SIGINT. TERM is
    # allowed only after DISABLE + identity checks; never escalate to SIGKILL.
    if (( (16#$ignored & 2) != 0 )); then echo TERM; else echo INT; fi
}

arm_stop_launch_children() {
    local parent="$1" parent_identity="$2" child identity current domain state deadline command
    for child in $(pgrep -P "$parent"); do
        state=$(ps -p "$child" -o stat=)
        [[ -n "$state" && "$state" != Z* ]] || continue
        identity=$(arm_owner_identity "$child") || {
            echo "Cannot verify arm launch child $child of parent $parent (command, UID or start time); refusing cleanup." >&2
            return 1
        }
        # ros2_control is stopped separately first. Reap only this launcher's
        # RSP, arm spawners and recognized arm command nodes, never arbitrary descendants.
        command=$(tail -n 1 <<<"$identity")
        if [[ "$command " == */[c]ontroller_manager/ros2_control_node" "* || "$command " == *"/activate_pos_vel.py "* ]]; then
            echo "Controller appeared during cleanup; refusing to bypass drain." >&2
            return 1
        fi
        if [[ ! "$command" =~ $arm_launch_child_pattern && ! "$command" =~ $arm_owner_pattern ]]; then
            echo "Unknown live child $child of arm launch $parent; refusing cleanup." >&2
            return 1
        fi
        domain=$(arm_controller_domain "$child") || return 1
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || return 1
        arm_confirm_disabled || return 1
        current=$(arm_owner_identity "$child") || return 1
        [[ "$current" == "$identity" && "$(arm_owner_identity "$parent")" == "$parent_identity" &&
           "$(ps -p "$child" -o ppid= | tr -d ' ')" == "$parent" ]] || return 1
        domain=$(arm_controller_domain "$child") || return 1
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || return 1
        kill -TERM "$child" || return 1
        deadline=$((SECONDS + 15))
        while true; do
            state=$(ps -p "$child" -o stat=)
            [[ -n "$state" && "$state" != Z* ]] || break
            [[ "$(arm_owner_identity "$child")" == "$identity" ]] || return 1
            if (( SECONDS >= deadline )); then
                echo "Arm launch child $child did not exit; no forced termination." >&2
                return 1
            fi
            sleep 0.25
        done
    done
}

arm_stop_orphans() {
    local pid domain identity current deadline state signal
    for pid in $(pgrep -f "$arm_owner_pattern"); do
        state=$(ps -p "$pid" -o stat=)
        [[ -n "$state" && "$state" != Z* ]] || continue
        domain=$(arm_controller_domain "$pid") || return 1
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || continue
        identity=$(arm_owner_identity "$pid") || {
            echo "Cannot verify orphan arm owner $pid; refusing cleanup." >&2
            return 1
        }
        if [[ "$identity " == */[c]ontroller_manager/ros2_control_node" "* ]]; then
            echo "Controller appeared during cleanup; refusing to bypass drain." >&2
            return 1
        fi
        if [[ "$identity" == *'/opt/ros/humble/bin/ros2 launch '* ]]; then
            arm_stop_launch_children "$pid" "$identity" || return 1
        fi
        arm_confirm_disabled || return 1
        # Status discovery takes time. Recheck ownership immediately before signal.
        current=$(arm_owner_identity "$pid") || {
            [[ -z "$(ps -p "$pid" -o stat=)" ]] && continue
            echo "Arm owner $pid became unreadable; refusing cleanup." >&2
            return 1
        }
        domain=$(arm_controller_domain "$pid") || return 1
        if [[ "$current" != "$identity" || "${domain:-0}" != "${ROS_DOMAIN_ID:-0}" ]]; then
            echo "Arm owner $pid changed identity/domain; refusing cleanup." >&2
            return 1
        fi
        signal=$(arm_owner_signal "$pid") || return 1
        # Background Bash may inherit ignored SIGINT. Use its existing TERM trap.
        [[ "$identity" != *$'\nbash '* ]] || signal=TERM
        echo "[mode] stopping verified orphan arm owner $pid ($signal)"
        if ! kill "-$signal" "$pid"; then
            [[ -z "$(ps -p "$pid" -o stat=)" ]] && continue
            return 1
        fi
        deadline=$((SECONDS + 90))
        while true; do
            state=$(ps -p "$pid" -o stat=)
            [[ -n "$state" && "$state" != Z* ]] || break
            current=$(arm_owner_identity "$pid") || return 1
            [[ "$current" == "$identity" ]] || {
                echo "Arm owner $pid changed identity while waiting; refusing further cleanup." >&2
                return 1
            }
            if (( SECONDS >= deadline )); then
                echo "Orphan arm owner $pid did not exit; no forced termination." >&2
                return 1
            fi
            sleep 0.25
        done
    done
}

arm_verify_clean() {
    local pid domain
    for pid in $(pgrep -f "$arm_owner_pattern"); do
        domain=$(arm_controller_domain "$pid") || {
            echo "Cannot verify arm owner $pid; refusing new mode." >&2
            return 1
        }
        [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || continue
        # Zombie processes cannot own a publisher or hardware interface.
        [[ "$(ps -p "$pid" -o stat=)" == Z* ]] && continue
        echo "Previous arm owner $pid still exists in ROS_DOMAIN_ID=${ROS_DOMAIN_ID:-0}; refusing dirty mode startup." >&2
        return 1
    done
}

# Check the same three desktop-owned processes before and after stopping
# MoveIt. The ROS helper independently checks the live Manager and both
# firmware streams before it submits a lifecycle mutation.
arm_resident_owner() {
    local manager="$1" ticks="$2" launch="$3" launch_ticks="$4" supervisor="$5"
    local candidate candidates identity domain
    arm_has_controller && [[ "$arm_manager_pid" == "$manager" ]] || return 1
    [[ "$(cat "$traj_pid_file")" == "$supervisor" ]] || return 1
    [[ "$(ps -p "$manager" -o ppid= | tr -d ' ')" == "$launch" &&
       "$(ps -p "$launch" -o ppid= | tr -d ' ')" == "$supervisor" ]] || return 1
    identity=$(arm_owner_identity "$manager") || return 1
    [[ "$(head -n 1 <<<"$identity")" == "$ticks" ]] || return 1
    identity=$(arm_owner_identity "$launch") || return 1
    [[ "$(head -n 1 <<<"$identity")" == "$launch_ticks" ]] || return 1
    case "$(arm_controller_profile "$manager")" in MIT|POS_VEL) ;; *) return 1 ;; esac
    identity=$(arm_owner_identity "$supervisor") || return 1
    [[ "$(tail -n 1 <<<"$identity") " == "bash $ws/scripts/start_arm_teleop.sh --profile=trajectory_"* ]] || return 1
    domain=$(arm_controller_domain "$supervisor") || return 1
    [[ "${domain:-0}" == "${ROS_DOMAIN_ID:-0}" ]] || return 1
    candidates=$(pgrep -f "$arm_owner_pattern") || return 1
    for candidate in $candidates; do
        case "$candidate" in "$manager"|"$launch"|"$supervisor") continue ;; esac
        domain=$(arm_controller_domain "$candidate") || return 1
        [[ "${domain:-0}" != "${ROS_DOMAIN_ID:-0}" ]] && continue
        [[ "$(ps -p "$candidate" -o stat=)" == Z* ]] || return 1
    done
}

arm_switch_resident() {
    local route="$1" drive="$2" speed="$3"
    local kind manager ticks launch launch_ticks boot epoch sequence supervisor
    [[ "$route" =~ ^resident(\ [1-9][0-9]*){7}$ ]] || {
        echo "Invalid trajectory handoff, refusing automatic restart." >&2
        return 1
    }
    read -r kind manager ticks launch launch_ticks boot epoch sequence <<<"$route"
    supervisor=$(cat "$traj_pid_file") || return 1
    [[ "$supervisor" =~ ^[1-9][0-9]+$ ]] || return 1
    arm_resident_owner "$manager" "$ticks" "$launch" "$launch_ticks" "$supervisor" || {
        echo "Cannot prove exclusive ownership of the resident trajectory session." >&2
        return 1
    }
    arm_progress cleanup "保留 Manager ${manager}，停止旧规划器"
    moveit_manage stop || return 1
    arm_resident_owner "$manager" "$ticks" "$launch" "$launch_ticks" "$supervisor" || return 1
    arm_progress startup "复用 Manager ${manager}，切换到 $drive 并核验新会话"
    arm_session_timeout 75 python3 "$arm_tools/trajectory_switch.py" --manager-pid "$manager" \
        --drive "$drive" --speed "$speed" --gripper "$arm_gripper" \
        --boot-id "$boot" --control-epoch "$epoch" --disable-sequence "$sequence" \
        --support-confirmed || {
        echo "Resident switch unconfirmed. No retry or cold restart." >&2
        return 1
    }
    arm_resident_owner "$manager" "$ticks" "$launch" "$launch_ticks" "$supervisor" || return 1
    pid="$supervisor"
}

arm_clean_environment() {
    local service="${1:-safe_stop}" arm_reset_proof=0
    if [[ "$service" == disable ]]; then
        arm_progress safe-stop "检查当前输出状态，按需请求 DISABLE"
    else
        arm_progress safe-stop "安全回零或确认下位机已关闭输出"
    fi
    echo "[mode] safe stop and confirm DISABLE"
    arm_safe_stop "$service" || return 1
    arm_progress cleanup "清理旧控制器进程"
    if [[ "$service" == disable && "${2:-}" == recover-reset ]]; then
        arm_stop_controller recover-reset || return 1
    else
        arm_stop_controller || return 1
    fi
    echo "[mode] cleaning previous arm supervisors"
    stop_pg "$teleop_pid_file" "start_arm_teleop" || return 1
    stop_pg "$traj_pid_file" "start_arm_teleop" || return 1
    if [[ -n "${teaching_pid_file:-}" ]]; then stop_pg "$teaching_pid_file" "--mode=teaching" || return 1; fi
    arm_stop_orphans || return 1
    arm_verify_clean || return 1
    echo "[mode] previous control environment verified clean"
}

# Called under the same native mode-switch lock after fresh trajectory bring-up.
arm_start_vla() {
    local state
    arm_progress verify "切换到 VLA，核验互斥控制器与重力补偿状态"
    timeout 10 ros2 control switch_controllers --strict --activate vla_position_controller --deactivate arm_trajectory_controller || return 1
    state=$(timeout 10 ros2 control list_controllers | sed -E 's/\x1B\[[0-9;]*[mK]//g') || return 1
    for controller in vla_position_controller gravity_compensation_controller; do
        if ! awk -v name="$controller" '$1 == name && $3 == "active" {found=1} END {exit !found}' <<<"$state"; then
            echo "VLA startup verification failed: $controller is not active." >&2
            return 1
        fi
    done
    if awk '$1 ~ /^(arm_teleop_controller|arm_trajectory_controller)$/ && $3 == "active" {found=1} END {exit !found}' <<<"$state"; then
        echo "VLA startup left a conflicting position controller active." >&2
        return 1
    fi
    arm_status || return 1
    [[ "$arm_mode" == 1 && "$arm_fault" == 0 ]] || {
        echo "VLA startup requires fault-free TRACK feedback." >&2
        return 1
    }
}

# A hand-guided arm must be physically supported before removing compensation.
# Ordinary mode switching cannot silently turn this into a return-to-zero move.
arm_refuse_teaching_transition() {
    local pid="" value
    [[ -z "${teaching_pid_file:-}" ]] || pid=$(cat "$teaching_pid_file" 2>/dev/null || true)
    value=$(timeout 3 ros2 param get /microros_stm32h723_hardware drag_teaching 2>/dev/null || true)
    if [[ "$(alive_pid "$pid" "--mode=teaching")" == 1 || "$value" == *'Boolean value is: True'* ]]; then
        echo "拖动示教不会主动回零：请先支撑机械臂，使用确认后的解除输出退出，再启动其他模式。" >&2
        return 1
    fi
}

"""Exercise the shipped lifecycle shell with simulated ROS and process responses."""
from pathlib import Path
import os
import json
import subprocess
import tempfile
import unittest

HELPER = Path(__file__).resolve().parents[1] / "src/arm_mode_lifecycle.sh"


class LifecycleTests(unittest.TestCase):
    def test_trajectory_fastdds_shared_by_supervisor_and_session_clients_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fallback = root / 'easy_debug_bridge/install/easy_debug_bridge/share/easy_debug_bridge/config/fastdds_udp.xml'
            ws = root / 'stack'
            profile = ws / 'install/microros_stm32h723_bridge/share/microros_stm32h723_bridge/config/fastdds_trajectory.xml'
            fallback.parent.mkdir(parents=True)
            profile.parent.mkdir(parents=True)
            launch = root / 'setsid'
            launch.write_text('''#!/bin/bash
echo "$$|$FASTRTPS_DEFAULT_PROFILES_FILE|$FASTDDS_DEFAULT_PROFILES_FILE|$*"
''')
            launch.chmod(0o755)
            script = r'''
                source "$SRC/trajectory_transport.sh"
                source "$SRC/ros_transport.sh"
                if [[ -n "$WORKSPACE_PROFILE" ]]; then export FASTRTPS_DEFAULT_PROFILES_FILE="$WORKSPACE_PROFILE"; fi
                export LEADER_FOLLOWER_WS="$ws"
                source "$SRC/arm_mode_lifecycle.sh"
                mkdir -p "$arm_tools" && touch "$arm_tools/trajectory_session.py"
                timeout() { echo "$FASTRTPS_DEFAULT_PROFILES_FILE|$FASTDDS_DEFAULT_PROFILES_FILE|$*"; }
                arm_read_hardware
                arm_session_timeout 45 python3 -c check preflight
                arm_trajectory_supervisor --profile=trajectory_pos_vel --gripper=true > "$HOME/output" &
                supervisor=$!
                wait "$supervisor" || exit 1
                echo "$supervisor|$FASTRTPS_DEFAULT_PROFILES_FILE|$FASTDDS_DEFAULT_PROFILES_FILE"
                cat "$HOME/output"
            '''
            def check(expected, parent, *, legacy='', modern='', workspace='', rmw=''):
                env = dict(os.environ, HOME=str(root), SRC=str(HELPER.parent), ws=str(ws),
                           FASTRTPS_DEFAULT_PROFILES_FILE=str(legacy), FASTDDS_DEFAULT_PROFILES_FILE=modern,
                           WORKSPACE_PROFILE=workspace, RMW_IMPLEMENTATION=rmw,
                           PATH=str(root) + os.pathsep + os.environ['PATH'])
                result = subprocess.run(['bash', '-c', script], env=env, text=True, capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                hardware, preflight, outer, child = result.stdout.strip().splitlines()
                tools = ws / 'install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge'
                self.assertEqual(hardware, f'{expected}|{modern}|5 python3 {tools}/trajectory_session.py hardware')
                self.assertEqual(preflight, f'{expected}|{modern}|45 python3 -c check preflight')
                pid = outer.split('|')[0]
                self.assertEqual(outer, f'{pid}|{parent}|{modern}')
                self.assertEqual(child, f'{pid}|{expected}|{modern}|nohup bash {ws}/scripts/start_arm_teleop.sh '
                                        '--profile=trajectory_pos_vel --gripper=true')
            check('', '')
            profile.touch()
            check('', '')
            profile.write_text('trajectory')
            check(profile, '')
            fallback.write_text('udp')
            check(profile, fallback)
            check(profile, fallback, rmw='rmw_fastrtps_cpp')
            check(profile, fallback, rmw='rmw_fastrtps_dynamic_cpp')
            check(fallback, fallback, rmw='rmw_cyclonedds_cpp')
            check(fallback, fallback, legacy=fallback)
            check('/custom.xml', '/custom.xml', legacy='/custom.xml')
            check('', '', modern='/modern.xml')
            check('/overlay.xml', '/overlay.xml', workspace='/overlay.xml')
            profile.unlink()
            check(fallback, fallback)

    def test_resident_home_uses_live_drive_and_requires_matching_launch_pid(self):
        fixture = dict(manager_pid=123, managed=True, active=True, ready=True,
                       motion_inhibited=False, launch_drive_mode='MIT', drive_mode='POS_VEL',
                       prepared=False, resident_switch=True)
        for change, expected in [
            ({}, 'POS_VEL'), (dict(launch_drive_mode='POS_VEL', drive_mode='MIT'), 'MIT'),
            (dict(manager_pid=999), ''), (dict(ready=False), ''), (dict(prepared=True), ''),
            (dict(resident_switch=False), ''), (dict(motion_inhibited=True), ''),
            (dict(launch_drive_mode='legacy'), ''), (dict(drive_mode='other'), ''),
        ]:
            data = {**fixture, **change}
            launch = 'POS_VEL' if data['launch_drive_mode'] == 'POS_VEL' else 'MIT'
            result, events, _ = self.run_shell(f'''
                arm_controller_profile() {{ echo {launch}; }}
                mkdir -p "$arm_tools"
                touch "$arm_tools/trajectory_session.py"
                timeout() {{ echo '{json.dumps(data)}'; }}
                arm_running_profile 123
            ''')
            self.assertEqual(result.returncode == 0, bool(expected), change)
            self.assertEqual(result.stdout.strip(), expected, change)
            self.assertEqual(events, '')

    def test_identification_never_requests_implicit_return_during_a_mode_switch(self):
        for preset in ('gravity', 'friction', 'unknown'):
            for confirmed in (0, 1):
                data = dict(manager_pid=123, managed=True, active=True, ready=True,
                            motion_inhibited=False, drive_mode='MIT', identification=preset)
                result, events, _ = self.run_shell(f"""
                    arm_controller_profile() {{ echo MIT; }}
                    mkdir -p "$arm_tools"
                    touch "$arm_tools/trajectory_session.py"
                    timeout() {{ echo '{json.dumps(data)}'; }}
                    arm_home_confirmed={confirmed} arm_running_profile 123
                """)
                allowed = False
                self.assertEqual(result.returncode == 0, bool(allowed), (preset, confirmed))
                self.assertEqual(result.stdout.strip(), 'MIT' if allowed else '')
                self.assertEqual(events, '')

    def test_pos_vel_gravity_home_needs_explicit_return_and_exact_seven_axis_profile(self):
        profile = dict(manager_pid=123, managed=True, active=True, ready=True,
                       motion_inhibited=False, drive_mode='POS_VEL', identification_used=True, resident_switch=True,
                       gravity_table_hold=False, gravity_table_version=2, identification_action_version=2, joint_mask=127, first_pos_vel_ack=True,
                       first_mit_ack=False, launch_drive_mode='POS_VEL', prepared=False)
        for change, confirmed in [
                ({}, 0), ({}, 1), ({'drive_mode': 'MIT'}, 1), ({'joint_mask': 63}, 1),
                ({'identification_action_version': 0}, 1), ({'identification_busy': True}, 1),
                ({'gravity_table_hold': True}, 1), ({'identification_locked': True}, 1), ({'first_mit_ack': True}, 1),
                ({'first_pos_vel_ack': False}, 1), ({'launch_drive_mode': 'MIT'}, 1),
                ({'prepared': True}, 1), ({'identification': 'gravity'}, 1)]:
            data = {**profile, **change}
            result, events, _ = self.run_shell(f"""
                arm_controller_profile() {{ echo POS_VEL; }}
                mkdir -p "$arm_tools"
                touch "$arm_tools/trajectory_session.py"
                timeout() {{ echo '{json.dumps(data)}'; }}
                arm_home_confirmed={confirmed} arm_running_profile 123
            """)
            allowed = bool(confirmed and not change)
            self.assertEqual(result.returncode == 0, allowed, (change, confirmed, result.stderr))
            self.assertEqual(result.stdout.strip(), 'POS_VEL' if allowed else '')
            self.assertEqual(events, '')

    def test_resident_switch_binds_process_tree_and_never_replays_writes(self):
        mock = r'''
            ws="$ROOT/stack"
            arm_gripper=true
            traj_pid_file="$ROOT/pid"
            echo 678 > "$traj_pid_file"
            arm_controller_profile() { echo MIT; }
            arm_owner_identity() {
                case "$1" in
                  123) printf '100\nmanager\n' ;;
                  456) printf '200\nlauncher\n' ;;
                  678) printf '300\nbash %s/scripts/start_arm_teleop.sh --profile=trajectory_mit\n' "$ws" ;;
                  *) return 1 ;;
                esac
            }
            ps() { case "$2" in 123) echo 456 ;; 456) echo 678 ;; *) return 1 ;; esac; }
            pgrep() {
                echo 123
                if [[ "$2" == "$arm_owner_pattern" ]]; then
                    echo 456; echo 678
                    [[ $OTHER == yes ]] && echo 910
                fi
                return 0
            }
            moveit_manage() { echo "planner:$1" >> "$EVENTS"; if [[ "$CHANGE" == yes ]]; then echo 999 > "$traj_pid_file"; fi; }
            python3() { echo "switch:$*" >> "$EVENTS"; return "$CODE"; }
        '''
        route = 'resident 123 100 456 200 13350690083652274697 23 8114'
        for handoff, code, change, other, invoked in [
            (route, 0, 'no', 'no', True), (route, 124, 'no', 'no', True),
            (route, 1, 'no', 'no', True), (route, 0, 'yes', 'no', False),
            (route, 0, 'no', 'yes', False), (route + ' junk', 0, 'no', 'no', False),
            (route.replace(' 100 ', ' 101 '), 0, 'no', 'no', False),
            ('', 0, 'no', 'no', False),
        ]:
            result, events, _ = self.run_shell(mock + f'''
                CODE={code}; CHANGE={change}; OTHER={other}
                arm_switch_resident '{handoff}' POS_VEL 0.2 || exit 1
                echo "supervisor=$pid"
            ''', controller=1)
            self.assertEqual(result.returncode == 0, invoked and code == 0, result.stderr)
            self.assertEqual(events.count('switch:'), int(invoked))
            if invoked:
                self.assertTrue(events.startswith('planner:stop\n'))
                self.assertIn('trajectory_switch.py --manager-pid 123 --drive POS_VEL --speed 0.2 '
                              '--gripper true --boot-id 13350690083652274697 --control-epoch 23 '
                              '--disable-sequence 8114 --support-confirmed', events)
            if invoked and not code:
                self.assertIn('supervisor=678', result.stdout)
                self.assertIn('复用 Manager 123，切换到 POS_VEL', result.stdout)
            self.assertNotIn('signal:', events)
            self.assertNotIn('service:', events)

    def test_managed_home_requires_explicit_confirmation_and_live_pos_vel_parent(self):
        mock = r'''
            arm_controller_profile() { echo POS_VEL; }
            mkdir -p "$arm_tools"; touch "$arm_tools/trajectory_home.py"; chmod +x "$arm_tools/trajectory_home.py"
            python3() {
                echo "home:$*" >> "$EVENTS"
                echo returning > "$ROOT/phase"
                return "$HOME_RESULT"
            }
        '''
        for confirmed, code in [(0, 0), (1, 0), (1, 124)]:
            shell = mock + f'arm_home_confirmed={confirmed}; HOME_RESULT={code}; arm_safe_stop safe_stop'
            result, events, _ = self.run_shell(shell, controller=1, mode=1)
            self.assertEqual(result.returncode == 0, confirmed == 1 and code == 0, result.stderr)
            self.assertEqual(events.count('trajectory_home.py --support-confirmed --manager-pid 123'), confirmed)
            self.assertNotIn('service:', events)
            self.assertNotIn('signal:', events)
            if code == 124:
                self.assertNotIn('stop_rejected', result.stdout)
        result, events, _ = self.run_shell(mock + 'arm_controller_profile() { echo MIT; }; arm_home_confirmed=1; arm_safe_stop', controller=1, mode=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('service:/microros_stm32h723_hardware/safe_stop', events)
        self.assertNotIn('home:', events)

    def test_launch_exit_requires_new_clean_manager_pid_receipt(self):
        clean = '[INFO] [ros2_control_node-1]: process has finished cleanly [pid 123]'
        crash = '[ERROR] [ros2_control_node-1]: process has died [pid 123, exit code -11]'
        for event, success in [(clean, True), (crash, False), ('', False),
                               (clean.replace('123', '1234'), False),
                               (clean.replace('ros2_control_node', 'robot_state_publisher'), False)]:
            body = f"""
                echo '{clean}' > "$ROOT/log"
                exec 8<"$ROOT/log"
                offset=$(wc -c < "$ROOT/log")
                echo '{event}' >> "$ROOT/log"
                arm_check_manager_exit 123 8 "$((offset + 1))"
            """
            result, _, _ = self.run_shell(body)
            self.assertEqual(result.returncode == 0, success, result.stderr)
            if event == crash:
                self.assertIn('exit code -11', result.stderr)

    def test_manager_drain_must_succeed_and_preserve_identity_before_signal(self):
        mock = r'''
            arm_controller_profile() { echo POS_VEL; }
            arm_owner_identity() { if [[ -f "$ROOT/drained" && "$CHANGE" == yes ]]; then echo replaced; else echo fixture; fi; }
            python3() { echo "drain:$*" >> "$EVENTS"; touch "$ROOT/drained"; return "$DRAIN"; }
            kill() { [[ "$1" != -0 ]] || return 1; echo "signal:$*" >> "$EVENTS"; }
        '''
        for code, changed in [(0, 'no'), (1, 'no'), (124, 'no'), (0, 'yes')]:
            result, events, _ = self.run_shell(mock + f'DRAIN={code}; CHANGE={changed}; arm_stop_controller', controller=1)
            success = code == 0 and changed == 'no'
            self.assertEqual(result.returncode == 0, success, result.stderr)
            self.assertEqual(events.count('trajectory_shutdown.py --manager-pid 123'), 1)
            self.assertNotIn('--recover-reset', events)
            self.assertEqual('signal:-INT 123' in events, success)
            if success:
                self.assertLess(events.index('drain:'), events.index('signal:'))
        result, events, _ = self.run_shell(mock + 'DRAIN=0; CHANGE=no; arm_stop_controller recover-reset', controller=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('trajectory_shutdown.py --manager-pid 123 --recover-reset', events)

    def test_force_exit_requests_proof_before_draining_a_reset_manager(self):
        mock = r'''
            mkdir -p "$arm_tools"
            cat > "$arm_tools/trajectory_session.py" <<'PY'
import os
from pathlib import Path
root = Path(os.environ["ROOT"])
case = os.environ["CASE"]
count = 0
def request(op, timeout):
    global count
    assert op == 'motor'
    count += 1
    ready = case == "verified" or count >= 3
    if ready:
        (root / "ack").touch()
    return dict(header=dict(stamp=dict(sec=count, nanosec=1)), protocol_version=4, boot_id=100 if count > 1 and case == "reboot" else 99,
                control_epoch=7, mode=3, fault_code=0, lease_id=int(case == "lease"),
                operation_state=0, switching=False, enabled_joint_mask=0,
                last_command_sequence=50 if ready else 0, disabled_verified=ready)
PY
            arm_read_hardware() {
                ros2 topic | sed "s/sequence: 50/sequence: $([[ -f "$ROOT/ack" || "$CASE" == verified ]] && echo 50 || echo 0)/"
            }
            arm_controller_profile() { echo MIT; }
            arm_owner_identity() { echo fixture; }
            python3() {
                if [[ "$1" == - ]]; then command python3 "$@"; return; fi
                echo "drain:$*" >> "$EVENTS"
                [[ -f "$ROOT/ack" ]]
            }
            kill() { [[ "$1" != -0 ]] || return 1; echo "signal:$*" >> "$EVENTS"; }
            stop_pg() { :; }
            arm_stop_orphans() { :; }
            arm_verify_clean() { :; }
        '''
        for case in ('reset', 'verified', 'reboot', 'lease', 'ordinary', 'prepare'):
            args = {'ordinary': 'arm_clean_environment safe_stop',
                    'prepare': 'arm_prepared=1 arm_clean_environment disable'}.get(
                        case, 'arm_clean_environment disable recover-reset')
            result, events, _ = self.run_shell(mock + f'export CASE={case}; {args}', controller=1)
            self.assertEqual(result.returncode == 0, case in ('reset', 'verified'), (case, result.stderr))
            self.assertEqual(result.stdout.count('ARM_STAGE|cleanup|DISABLE_PROOF 99 7 0 1000000001'),
                             int(case in ('reset', 'reboot')), case)
            self.assertNotIn('service:', events)
            self.assertEqual('signal:-INT' in events, case in ('reset', 'verified'))
            if case in ('reboot', 'lease'):
                self.assertNotIn('drain:', events)
            if case in ('reset', 'verified'):
                self.assertIn('trajectory_shutdown.py --manager-pid 123 --recover-reset', events)

    def test_failed_observer_does_not_fall_back_or_duplicate_disable(self):
        body = r'''
            mkdir -p "$arm_tools"; touch "$arm_tools/trajectory_session.py"
            python3() { echo "observer:$*" >> "$EVENTS"; return 1; }
            arm_status
        '''
        result, events, _ = self.run_shell(body)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("trajectory_session.py hardware", events)
        self.assertNotIn("status:", events)
        for body in ('arm_prepared=1 arm_safe_stop disable', 'pgrep() { echo 123; echo 456; }; arm_safe_stop'):
            result, events, _ = self.run_shell(body, mode=1, controller=1)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn('service:', events)

    def test_managed_fatal_log_never_triggers_planner_or_claims_settled_exit(self):
        body = r'''
            echo "[ros2_control_node-1] Motion inhibited: MIT drive admission lost" > "$ROOT/log"
            echo "selfcheck" >> "$ROOT/log"
            wait_arm_ready 123 "$ROOT/log" "selfcheck" managed
        '''
        result, events, _ = self.run_shell(body, mode=1)
        self.assertEqual(result.returncode, 1)
        self.assertIn('MIT drive admission lost', result.stderr)
        self.assertEqual(events, '')

    def test_planner_failure_receipt_only_for_normal_failure_and_no_followup(self):
        for code in (0, 1, 124, 137, 143):
            body = '''
                moveit_manage() { echo "planner:$1" >> "$EVENTS"; return CODE; }
                arm_start_planner || exit $?
                echo ready >> "$EVENTS"
            '''.replace("CODE", str(code))
            result, events, _ = self.run_shell(body)
            self.assertEqual(result.returncode, code)
            self.assertEqual('ROBOT_CONSOLE_ARM_RECOVERY=' in result.stdout, code == 1)
            self.assertEqual('ready' in events, code == 0)
            self.assertNotIn('service:', events)
            self.assertNotIn('signal:', events)

    def test_posvel_return_refusal_is_settled_only_with_definitive_service_reply(self):
        reason = 'POS_VEL does not implement legacy RETURN; use trajectory stop/hold or explicit supported DISABLE'
        for code, success, message, service, disabled in (
            (0, 'False', reason, 'safe_stop', False),
            (124, 'False', reason, 'safe_stop', False),
            (1, 'False', reason, 'safe_stop', False),
            (0, 'False', 'unknown failure', 'safe_stop', False),
            (0, 'False', reason, 'disable', False),
            (0, 'unknown', reason, 'safe_stop', False),
            (0, 'False', reason, 'safe_stop', True),
        ):
            body = f'''
                arm_status() {{ arm_mode=1; arm_fault=0; }}
                arm_confirm_disabled() {{ return {0 if disabled else 1}; }}
                ros2() {{
                    echo 'service-called' >> "$EVENTS"
                    echo "Trigger_Response(success={success}, message='{message}')"
                    return {code}
                }}
                arm_safe_stop {service} || exit 1
                echo cleanup >> "$EVENTS"
            '''
            result, events, _ = self.run_shell(body, mode=1, controller=1)
            expected = code == 0 and success == 'False' and message == reason and service == 'safe_stop' and not disabled
            self.assertEqual('"kind":"stop_rejected"' in result.stdout, expected)
            self.assertEqual(result.returncode == 0, disabled)
            self.assertEqual(events.count('service-called'), 1)
            self.assertEqual('cleanup' in events, disabled)
            self.assertNotIn('signal:', events)

    def run_shell(self, body, *, mode=3, fault=0, controller=0, reject=0, mask="63"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "phase").write_text("initial")
            (root / "pid").write_text("123")
            (root / "log").write_text("")
            (root / "polls").write_text("0")
            (root / "stamp").write_text("0")
            mock = r'''
                source "$HELPER"
                arm_tools="$ROOT/tools"
                arm_controller_profile() { echo legacy; }
                timeout() { shift; "$@"; }
                pgrep() { [[ "$CONTROLLER" == 1 ]] && echo 123; }
                arm_controller_domain() { echo 0; }
                sleep() { SECONDS=$((SECONDS + 1)); }
                kill() { echo "signal:$*" >> "$EVENTS"; }
                ros2() {
                    if [[ "$1" == service ]]; then
                        echo "service:$3" >> "$EVENTS"
                        echo requested > "$ROOT/phase"
                        if [[ "$REJECT" == 1 ]]; then echo 'success=False'; else echo 'success=True'; fi
                    else
                        local value="$MODE" phase stamp
                        stamp=$(cat "$ROOT/stamp")
                        echo $((stamp + 1)) > "$ROOT/stamp"
                        phase=$(cat "$ROOT/phase")
                        if [[ "$phase" == requested ]]; then
                            value=2
                            echo returning > "$ROOT/phase"
                        elif [[ "$phase" == returning && "${NEVER_DISABLE:-0}" != 1 ]]; then
                            value=3
                        elif [[ "$phase" == returning ]]; then
                            value=2
                        fi
                        echo "status:$value" >> "$EVENTS"
                        printf 'header:\n  stamp:\n    sec: 100\n    nanosec: %s\n' "$((stamp + 1))"
                        printf 'active_joint_mask: %s\n' "$MASK"
                        printf 'mode: %s\nfault_code: %s\nlast_command_sequence: 50\n' "$value" "$FAULT"
                    fi
                }
                alive_pid() {
                    local n
                    n=$(cat "$ROOT/polls")
                    echo $((n + 1)) > "$ROOT/polls"
                    if (( n < 8 )); then echo 1; else echo 0; fi
                }
            '''
            env = dict(os.environ, HELPER=str(HELPER), ROOT=str(root), EVENTS=str(root / "events"),
                       MODE=str(mode), FAULT=str(fault), CONTROLLER=str(controller), REJECT=str(reject), MASK=mask)
            # Sleep is simulated, but each poll still touches the filesystem.
            # The repeated-stop case polls until the fake supervisor exits;
            # 5s of wall clock is tight on a loaded CI runner.
            result = subprocess.run(["bash", "-c", mock + "\n" + body], env=env,
                                    text=True, capture_output=True, timeout=20)
            return result, (root / "events").read_text() if (root / "events").exists() else "", (root / "pid").exists()

    def test_teaching_requires_explicit_supported_exit(self):
        for value in ('Boolean value is: True', 'Boolean value is: False'):
            result, _, _ = self.run_shell('''
                alive_pid() { echo 0; }
                ros2() { echo "REPLACE_VALUE"; }
                arm_refuse_teaching_transition
            '''.replace("REPLACE_VALUE", value))
            self.assertEqual(result.returncode == 0, value.endswith('False'))
        result, _, _ = self.run_shell('alive_pid() { echo 1; }; arm_refuse_teaching_transition')
        self.assertNotEqual(result.returncode, 0)

    def test_trajectory_gripper_requires_valid_fresh_presence_mask(self):
        for mask, expected in [('63', 'false'), ('127', 'true'), ('064', 'true')]:
            result, events, _ = self.run_shell('arm_trajectory_gripper trajectory && echo "$arm_gripper"', mask=mask)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), expected)
            self.assertEqual(events, 'status:3\n')
        for mask in ['', 'no', '128', '99999999999999999999999']:
            result, _, _ = self.run_shell('arm_trajectory_gripper trajectory', mask=mask)
            self.assertNotEqual(result.returncode, 0)
        result, events, _ = self.run_shell('arm_trajectory_gripper vla && echo "$arm_gripper"', mask='127')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'false')
        self.assertEqual(events, '')

    def test_initial_disabled_does_not_publish_or_request_hold(self):
        result, events, _ = self.run_shell("arm_safe_stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, "status:3\n")

    def test_log_rotation_preserves_previous_bytes_and_changes_current_inode(self):
        body = r'''
            echo 'same text' > "$ROOT/log"
            original=$(ls -i "$ROOT/log" | awk '{print $1}')
            arm_rotate_log "$ROOT/log" || exit 10
            [[ "$(cat "$ROOT/history/"*)" == 'same text' ]] || exit 11
            echo 'same text' > "$ROOT/log"
            current=$(ls -i "$ROOT/log" | awk '{print $1}')
            [[ "$current" != "$original" ]] || exit 12
            arm_rotate_log "$ROOT/missing" || exit 13
        '''
        result, _, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_process_probe_does_not_match_its_own_embedded_shell_command(self):
        result, events, _ = self.run_shell("unset -f pgrep; arm_safe_stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, "status:3\n")

    def test_stack_cleanup_pattern_does_not_match_embedded_ssh_command(self):
        result, _, _ = self.run_shell("unset -f pgrep; for pid in $(pgrep -f '/controller_manager/'ros2_control_node); do [[ $pid != $$ ]] || exit 44; done; arm_safe_stop")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_full_embedded_helper_does_not_match_stack_cleanup_process_patterns(self):
        body = HELPER.read_text() + r'''
            unset -f pgrep
            for pattern in '/controller_manager/'ros2_control_node '/robot_state_publisher/'robot_state_publisher '/robo_driver/'driver 'ros2 launch microros_stm32h723_bridge 'stm32h723_arm.launch.py 'ros2 launch microros_stm32h723_bridge 'trajectory_mit.launch.py 'ros2 launch microros_stm32h723_bridge 'trajectory_pos_vel.launch.py; do
                for pid in $(pgrep -f "$pattern"); do
                    [[ "$pid" != "$$" ]] || { echo "self matched: $pattern" >&2; exit 44; }
                done
            done
        '''
        result, _, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_status_read_does_not_require_daemon_type_discovery(self):
        result, _, _ = self.run_shell('''ros2() {
            [[ "$*" == *"microros_stm32h723_bridge/msg/HardwareStatus --once --no-daemon"* ]] || return 1;
            printf 'mode: 3\nfault_code: 0\nlast_command_sequence: 50\n';
        }; arm_safe_stop''')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_latched_fault_requires_on_site_reset(self):
        result, events, _ = self.run_shell("arm_safe_stop", mode=0, fault=11, controller=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("COMMAND_LOSS_LATCHED", result.stderr)
        self.assertNotIn("service", events)

    def test_active_commands_without_safe_stop_owner_are_preserved(self):
        result, events, _ = self.run_shell("arm_safe_stop", mode=0)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("signal", events)

    def test_rejected_safe_stop_never_signals_or_removes_pid(self):
        result, events, pid_exists = self.run_shell('arm_safe_stop && stop_pg "$ROOT/pid" start_arm_teleop',
                                                   mode=1, controller=1, reject=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("signal", events)
        self.assertTrue(pid_exists)

    def test_unconfirmed_disable_never_signals_or_removes_pid(self):
        result, events, pid_exists = self.run_shell('NEVER_DISABLE=1; arm_safe_stop && stop_pg "$ROOT/pid" start_arm_teleop',
                                                   mode=1, controller=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not confirm DISABLE", result.stderr)
        self.assertIn('"kind":"stop_wait_expired"', result.stdout)
        self.assertEqual(events.count("service:"), 1)
        self.assertNotIn("signal", events)
        self.assertTrue(pid_exists)

    def test_stop_wait_receipt_never_marks_unknown_service_or_status_as_finished(self):
        for status_failure, service_code, accepted in ((True, 0, True), (False, 124, True), (False, 0, False)):
            body = f'''
                count=0
                arm_status() {{ count=$((count + 1)); arm_mode=2; arm_fault=0; arm_sequence=9;
                    if [[ {str(status_failure).lower()} == true && "$count" -gt 1 ]]; then return 1; fi
                }}
                arm_confirm_disabled() {{ return 1; }}
                ros2() {{ echo "service-called" >> "$EVENTS"; echo "success={accepted}"; return {service_code}; }}
                arm_safe_stop || exit 1
                echo cleanup >> "$EVENTS"
            '''
            result, events, _ = self.run_shell(body, mode=2, controller=1)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn('"kind":"stop_wait_expired"', result.stdout)
            self.assertNotIn('cleanup', events)
            self.assertNotIn('signal:', events)

    def test_explicit_disable_wait_expiry_does_not_claim_output_off(self):
        result, events, pid_exists = self.run_shell(
            'NEVER_DISABLE=1; arm_safe_stop disable && stop_pg "$ROOT/pid" start_arm_teleop', mode=1, controller=1)
        self.assertEqual(result.returncode, 1)
        self.assertIn('"kind":"stop_wait_expired"', result.stdout)
        self.assertEqual(events.count('service:'), 1)
        self.assertNotIn('signal:', events)
        self.assertTrue(pid_exists)

    def test_repeated_stop_waits_for_disable_then_only_signals_supervisor(self):
        for _ in range(5):
            result, events, pid_exists = self.run_shell('arm_safe_stop && stop_pg "$ROOT/pid" start_arm_teleop',
                                                       mode=1, controller=1)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(events.splitlines(), ["status:1", "service:/microros_stm32h723_hardware/safe_stop", "status:2", "status:3", "signal:-TERM 123"])
            self.assertFalse(pid_exists)

    def test_explicit_disable_uses_controller_owned_service(self):
        result, events, _ = self.run_shell("arm_safe_stop disable", mode=1, controller=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("service:/microros_stm32h723_hardware/disable", events)

    def test_controller_shutdown_requires_disable_and_matches_domain(self):
        mocks = '''pgrep() { echo 123; }; arm_controller_domain() { echo 0; }; arm_owner_identity() { echo fixture; };
                   kill() { [[ "$1" != -0 ]] || return 1; echo "signal:$*" >> "$EVENTS"; };'''
        result, events, _ = self.run_shell(mocks + "arm_stop_controller", mode=3)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("signal:-INT 123", events)
        result, events, _ = self.run_shell(mocks + "arm_stop_controller", mode=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("signal", events)
        result, events, _ = self.run_shell(mocks + "arm_controller_domain() { echo 197; }; arm_stop_controller", mode=3)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, "")

    def test_controller_timeout_does_not_escalate(self):
        mocks = '''pgrep() { echo 123; }; arm_controller_domain() { echo 0; }; arm_owner_identity() { echo fixture; };
                   ps() { echo S; };
                   kill() { [[ "$1" != -0 ]] || return 0; echo "signal:$*" >> "$EVENTS"; };'''
        result, events, _ = self.run_shell(mocks + "arm_stop_controller")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no forced termination", result.stderr)
        self.assertEqual(events.splitlines(), ["status:3", "signal:-INT 123"])

    def test_stuck_cleanup_keeps_pid_without_escalating(self):
        result, events, pid_exists = self.run_shell('alive_pid() { echo 1; }; stop_pg "$ROOT/pid" start_arm_teleop')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(events, "signal:-TERM 123\n")
        self.assertTrue(pid_exists)

    def test_foreign_domain_supervisor_pid_file_is_preserved_without_signalling(self):
        result, events, pid_exists = self.run_shell('arm_controller_domain() { echo 229; }; stop_pg "$ROOT/pid" start_arm_teleop')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('signal', events)
        self.assertTrue(pid_exists)

    def test_startup_requires_self_check_and_fresh_active_ack(self):
        result, _, _ = self.run_shell('echo "End-to-end self-check passed:" > "$ROOT/log"; wait_arm_ready 123 "$ROOT/log" "End-to-end self-check passed:"', mode=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        result, _, _ = self.run_shell('echo "End-to-end self-check passed:" > "$ROOT/log"; wait_arm_ready 123 "$ROOT/log" "End-to-end self-check passed:"', mode=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not accepting active commands", result.stderr)

    def test_early_exit_and_timeout_do_not_report_ready(self):
        result, _, _ = self.run_shell('echo "startup failure" > "$ROOT/log"; alive_pid() { echo 0; }; wait_arm_ready 123 "$ROOT/log" "End-to-end self-check passed:"')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("startup failure", result.stderr)
        result, _, pid_exists = self.run_shell('alive_pid() { echo 1; }; wait_arm_ready 123 "$ROOT/log" "End-to-end self-check passed:"')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("startup timed out", result.stderr)
        self.assertTrue(pid_exists)

    def test_only_reaped_managed_startup_failure_has_dedicated_exit_code(self):
        for code, kind, expected in [(1, "managed", 73), (0, "managed", 1),
                                     (124, "managed", 1), (143, "managed", 1), (1, "", 1)]:
            body = f'''
                (exit {code}) & pid=$!
                while builtin kill -0 "$pid" 2>/dev/null; do command sleep 0.01; done
                alive_pid() {{ echo 0; }}
                wait_arm_ready "$pid" "$ROOT/log" "marker" {kind}
            '''
            result, events, _ = self.run_shell(body)
            self.assertEqual(result.returncode, expected, result.stderr)
            self.assertEqual(events, "")

    def test_missing_or_malformed_hardware_status_is_rejected(self):
        result, _, _ = self.run_shell('ros2() { echo "bad response"; }; arm_safe_stop')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Invalid STM32", result.stderr)
        result, _, _ = self.run_shell('ros2() { return 1; }; arm_safe_stop')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Cannot read fresh", result.stderr)

    def test_stale_sequence_is_recoverable_only_while_disabled(self):
        result, _, _ = self.run_shell("arm_safe_stop", fault=4)
        self.assertEqual(result.returncode, 0, result.stderr)
        result, _, _ = self.run_shell("arm_safe_stop", mode=1, fault=4)
        self.assertNotEqual(result.returncode, 0)



    def test_profile_launches_are_recognized_as_command_owners(self):
        for launch in ('trajectory_mit.launch.py', 'trajectory_pos_vel.launch.py'):
            result, _, _ = self.run_shell(
                'pgrep() { echo "999 /usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge LAUNCH"; }; '
                'owns_ros2 123 "$ROOT/log" start_arm_teleop; '
                'echo "/usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge LAUNCH" | grep -E "$arm_owner_pattern"'
                .replace('LAUNCH', launch))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(result.stdout.startswith('1\n'), result.stdout)

    def test_owns_ros2_via_child_or_log_and_unknown(self):
        result, _, _ = self.run_shell(
            'alive_pid() { echo 1; }; '
            'pgrep() { if [[ "$*" == *"-P"* ]]; then echo "999 python3 stm32h723_arm.launch.py"; fi; }; '
            'out=$(owns_ros2 123 "$ROOT/log" start_arm_teleop); echo "owns=$out"'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("owns=1", result.stdout)

        result, _, _ = self.run_shell(
            'alive_pid() { echo 1; }; '
            'pgrep() { return 1; }; '
            'echo "Starting STM32H723 arm ros2_control" > "$ROOT/log"; '
            'out=$(owns_ros2 123 "$ROOT/log" start_arm_teleop); echo "owns=$out"'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("owns=1", result.stdout)

        result, _, _ = self.run_shell(
            'alive_pid() { echo 1; }; '
            'pgrep() { return 1; }; '
            'out=$(owns_ros2 123 "$ROOT/log" start_arm_teleop); echo "owns=$out"'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("owns=0", result.stdout)

        result, _, _ = self.run_shell(
            'alive_pid() { echo 0; }; '
            'out=$(owns_ros2 123 "$ROOT/log" start_arm_teleop); echo "owns=$out"'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("owns=0", result.stdout)

    def test_mode_cleanup_orders_safe_stop_before_process_cleanup_and_verification(self):
        body = r'''teleop_pid_file=teleop; traj_pid_file=trajectory
        arm_safe_stop() { echo "safe:$1" >> "$EVENTS"; }
        arm_stop_controller() { echo controller >> "$EVENTS"; }
        stop_pg() { echo "stop:$1:$2" >> "$EVENTS"; }
        arm_stop_orphans() { echo orphans >> "$EVENTS"; }
        arm_verify_clean() { echo verify >> "$EVENTS"; }
        arm_clean_environment disable'''
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ARM_STAGE|safe-stop|检查当前输出状态，按需请求 DISABLE", result.stdout)
        self.assertIn("ARM_STAGE|cleanup|清理旧控制器进程", result.stdout)
        self.assertNotIn("回零", result.stdout)
        self.assertEqual(events.splitlines(), ["safe:disable", "controller", "stop:teleop:start_arm_teleop", "stop:trajectory:start_arm_teleop", "orphans", "verify"])

    def test_mode_cleanup_failure_never_advances_to_next_stage(self):
        for failure in ("safe", "controller", "supervisor", "orphans", "verify"):
            body = r'''teleop_pid_file=teleop; traj_pid_file=trajectory
            arm_safe_stop() { echo safe >> "$EVENTS"; [[ "$FAILURE" != safe ]]; }
            arm_stop_controller() { echo controller >> "$EVENTS"; [[ "$FAILURE" != controller ]]; }
            stop_pg() { echo supervisor >> "$EVENTS"; [[ "$FAILURE" != supervisor ]]; }
            arm_stop_orphans() { echo orphans >> "$EVENTS"; [[ "$FAILURE" != orphans ]]; }
            arm_verify_clean() { echo verify >> "$EVENTS"; [[ "$FAILURE" != verify ]]; }
            FAILURE=FAIL_VALUE
            arm_clean_environment || exit 17
            echo started >> "$EVENTS"'''.replace("FAIL_VALUE", failure)
            result, events, _ = self.run_shell(body)
            self.assertEqual(result.returncode, 17, (failure, result.stderr))
            self.assertNotIn("started", events)
            self.assertEqual(events.splitlines()[-1], failure)

    def test_orphan_command_owner_blocks_same_domain_but_not_other_domains(self):
        for domain, expected in (("0", 1), ("225", 0)):
            body = r'''pgrep() { echo 123; }
            arm_controller_domain() { echo DOMAIN_VALUE; }
            ps() { echo S; }
            arm_verify_clean'''.replace("DOMAIN_VALUE", domain)
            result, _, _ = self.run_shell(body)
            self.assertEqual(result.returncode, expected, result.stderr)
            if expected:
                self.assertIn("refusing dirty mode startup", result.stderr)

    def test_unreadable_owner_blocks_clean_verification(self):
        result, _, _ = self.run_shell('pgrep() { echo 123; }; arm_controller_domain() { return 1; }; arm_verify_clean')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Cannot verify arm owner", result.stderr)

    def test_vla_switch_requires_gravity_exclusivity_and_fault_free_track(self):
        for state, expected in (("valid", 0), ("missing_gravity", 1), ("conflict", 1), ("hold", 1), ("fault", 1)):
            body = r'''ros2() {
                if [[ "$1" == topic ]]; then printf 'mode: %s\nfault_code: %s\nlast_command_sequence: 50\n' "$MODE" "$FAULT"; return 0; fi
                if [[ "$2" == switch_controllers ]]; then echo switched >> "$EVENTS"; return 0; fi
                printf 'vla_position_controller type active\narm_trajectory_controller type inactive\n'
                [[ "$CASE" == missing_gravity ]] || echo 'gravity_compensation_controller type active'
                [[ "$CASE" != conflict ]] || echo 'arm_teleop_controller type active'
            }
            CASE=CASE_VALUE
            arm_start_vla'''.replace("CASE_VALUE", state)
            result, events, _ = self.run_shell(body, mode=0 if state == "hold" else 1, fault=6 if state == "fault" else 0)
            self.assertEqual(result.returncode, expected, result.stderr)
            self.assertIn("switched", events)

    def test_vla_rejected_switch_never_reports_ready(self):
        result, _, _ = self.run_shell('ros2() { return 1; }; arm_start_vla')
        self.assertNotEqual(result.returncode, 0)

    def test_reset_disabled_session_recovers_after_rejected_or_missing_service(self):
        for failure in ("rejected", "timeout"):
            body = r'''original_ros2=$(declare -f ros2)
            eval "${original_ros2/ros2 ()/mock_ros2 ()}"
            ros2() {
                if [[ "$1" == service ]]; then
                    touch "$ROOT/reset"
                    echo 'hardware is not active'
                    [[ "$CASE" != timeout ]] || return 124
                    echo 'success=False'; return 0
                fi
                [[ ! -f "$ROOT/reset" ]] || MODE=3
                mock_ros2 "$@"
            }
            CASE=CASE_VALUE
            arm_safe_stop'''.replace("CASE_VALUE", failure)
            result, events, _ = self.run_shell(body, mode=1, controller=1)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(events.splitlines(), ["status:1"] + ["status:3"] * 3)
            self.assertIn("without enabling outputs", result.stdout)
            self.assertNotIn("signal", events)

    def test_reset_disabled_firmware_never_requests_return_from_old_active_controller(self):
        result, events, _ = self.run_shell('arm_safe_stop', controller=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events.splitlines(), ["status:3"] * 4)
        self.assertNotIn("service", events)
        self.assertIn("will not request RETURN", result.stdout)

    def test_recovery_requires_progressing_fault_free_disable_samples(self):
        for case in ("stale", "backward", "missing", "track", "fault", "lost", "invalid_nsec"):
            body = r'''ros2() {
                local n
                n=$(cat "$ROOT/stamp"); echo $((n+1)) > "$ROOT/stamp"
                [[ "$CASE" != lost || "$n" == 0 ]] || return 124
                local sec=100 nano=$((n+1)) mode=3 fault=0
                [[ "$CASE" != stale ]] || nano=1
                [[ "$CASE" != backward || "$n" == 0 ]] || sec=99
                [[ "$CASE" != invalid_nsec ]] || nano=1000000000
                [[ "$CASE" != track || "$n" == 0 ]] || mode=1
                [[ "$CASE" != fault || "$n" == 0 ]] || fault=11
                if [[ "$CASE" != missing ]]; then printf 'header:\n  stamp:\n    sec: %s\n    nanosec: %s\n' "$sec" "$nano"; fi
                printf 'mode: %s\nfault_code: %s\nlast_command_sequence: 0\n' "$mode" "$fault"
            }
            CASE=CASE_VALUE
            arm_confirm_disabled && echo recovered >> "$EVENTS"'''.replace("CASE_VALUE", case)
            result, events, _ = self.run_shell(body)
            self.assertNotEqual(result.returncode, 0, (case, result.stdout, result.stderr))
            self.assertNotIn("recovered", events)
            self.assertNotIn("signal", events)

    def test_recovery_accepts_second_boundary_and_zero_sequence(self):
        body = r'''ros2() {
            local n sec=100 nano=999999999
            n=$(cat "$ROOT/stamp"); echo $((n+1)) > "$ROOT/stamp"
            if (( n > 0 )); then sec=101; nano=$((n-1)); fi
            printf 'header:\n  stamp:\n    sec: %s\n    nanosec: %s\nmode: 3\nfault_code: 0\nlast_command_sequence: 0\n' "$sec" "$nano"
        }; arm_confirm_disabled'''
        result, _, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_status_recovery_never_reads_transient_cached_feedback(self):
        body = r'''ros2() {
            [[ "$*" == *"--qos-reliability best_effort --qos-durability volatile"* ]] || return 1
            printf 'mode: 3\nfault_code: 0\nlast_command_sequence: 0\n'
        }; arm_status'''
        result, _, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_other_domain_controller_does_not_invoke_local_safe_stop(self):
        result, events, _ = self.run_shell('arm_controller_domain() { echo 225; }; arm_safe_stop', controller=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, "status:3\n")
        result, events, _ = self.run_shell('arm_controller_domain() { return 1; }; arm_safe_stop', controller=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("service", events)

    def test_orphan_identity_checks_exact_command_uid_and_start_ticks(self):
        body = r'''ps() {
            if [[ "$*" == *args=* ]]; then echo "$COMMAND"; else echo "$OWNER"; fi
        }
        id() { echo 1000; }
        awk() { echo 123456; }
        COMMAND='/usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py'
        OWNER=1000
        arm_owner_identity 123 || exit 10
        OWNER=1001; arm_owner_identity 123 && exit 11
        OWNER=1000; COMMAND='/usr/bin/python3 /opt/ros/humble/bin/ros2 launch rebotarm_gazebo left_wrist_camera.launch.py'
        arm_owner_identity 123 && exit 12
        COMMAND='/opt/ros/humble/lib/controller_manager/ros2_control_node'; arm_owner_identity 123 || exit 13
        COMMAND='/home/jialiang/easy_debug_bridge/install/easy_debug_bridge/lib/easy_debug_bridge/bridge_node'
        arm_owner_identity 123 && exit 14
        COMMAND='/usr/bin/python3 /opt/ros/humble/lib/controller_manager/spawner arm_trajectory_controller --controller-manager /controller_manager'
        arm_owner_identity 123 || exit 15
        COMMAND='/usr/bin/python3 /opt/ros/humble/lib/controller_manager/spawner unrelated_controller'
        arm_owner_identity 123 && exit 16
        COMMAND='/usr/bin/python3 /home/robot/ws/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge/stm32_state_republisher.py --ros-args -r __node:=robot_feedback_republisher'
        arm_owner_identity 123 || exit 17
        COMMAND='/home/robot/ws/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge/stm32_state_republisher.py --ros-args -r __node:=robot_feedback_republisher'
        arm_owner_identity 123 || exit 18
        OWNER=1001; arm_owner_identity 123 && exit 19
        OWNER=1000
        COMMAND='/usr/bin/python3 /home/robot/ws/install/other/lib/other/stm32_state_republisher.py'
        arm_owner_identity 123 && exit 20
        COMMAND='/usr/bin/python3 /home/robot/ws/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge/stm32_state_republisher.py.unrelated'
        arm_owner_identity 123 && exit 21
        COMMAND='/usr/bin/python3 /home/robot/ws/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge/stm32_state_republisherXpy'
        arm_owner_identity 123 && exit 22
        exit 0'''
        result, _, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("123456", result.stdout)

    def test_bare_python_republisher_identity_is_exact_and_same_user(self):
        script = '/home/robot/ws/install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge/stm32_state_republisher.py'
        for command, owner, accepted in (
            (f'python3 {script} --ros-args -r __node:=stm32_state_republisher', 1000, True),
            (f'python3 {script} --ros-args -r __node:=robot_feedback_republisher', 1000, True),
            (f'python3 {script}', 1001, False),
            (f'python3 {script}.unrelated', 1000, False),
            (f'python3 {script.replace("microros_stm32h723_bridge/", "other/")}', 1000, False),
            (f'python3 -c {script}', 1000, False),
        ):
            body = r'''ps() {
                if [[ "$*" == *args=* ]]; then echo "$COMMAND"; else echo "$OWNER"; fi
            }
            id() { echo 1000; }
            awk() { echo 123456; }
            COMMAND='COMMAND_VALUE'; OWNER=OWNER_VALUE
            arm_owner_identity 123
            '''.replace('COMMAND_VALUE', command).replace('OWNER_VALUE', str(owner))
            result, _, _ = self.run_shell(body)
            self.assertEqual(result.returncode == 0, accepted, (command, owner, result.stderr))

    def test_unverified_launch_child_reports_pid_without_signalling(self):
        body = r'''
            pgrep() { echo 40045; }
            ps() { echo S; }
            arm_owner_identity() { return 1; }
            arm_stop_launch_children 39930 parent-identity
        '''
        result, events, _ = self.run_shell(body)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Cannot verify arm launch child 40045 of parent 39930', result.stderr)
        self.assertNotIn('signal', events)

    ORPHAN_MOCK = r'''
        pgrep() {
            [[ "$1" != -P ]] || return 1
            [[ "$2" != '^/opt/ros/humble/lib/'* ]] || return 1
            [[ -f "$ROOT/gone" ]] || echo 39930
        }
        ps() { [[ -f "$ROOT/gone" ]] || echo S; }
        arm_owner_identity() {
            [[ ! -f "$ROOT/gone" ]] || return 1
            printf '123456\n/usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py\n'
        }
        arm_owner_signal() { echo INT; }
        kill() {
            echo "signal:$*" >> "$EVENTS"
            [[ "${HANG:-0}" == 1 ]] || touch "$ROOT/gone"
        }
    '''

    def test_orphan_launch_without_pid_file_is_cleaned_then_verified(self):
        body = self.ORPHAN_MOCK + r'''
            teleop_pid_file="$ROOT/missing-teleop"; traj_pid_file="$ROOT/missing-trajectory"
            alive_pid() { echo 0; }
            arm_clean_environment
        '''
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events.splitlines(), ["status:3"] * 4 + ["signal:-INT 39930"])
        self.assertIn("verified clean", result.stdout)

    def test_orphan_cleanup_rejects_active_fault_and_hanging_owner(self):
        for mode, fault, hang in ((1, 0, 0), (3, 11, 0), (3, 4, 0), (3, 0, 1)):
            result, events, _ = self.run_shell(self.ORPHAN_MOCK + f'HANG={hang}; arm_stop_orphans', mode=mode, fault=fault)
            self.assertNotEqual(result.returncode, 0, result.stderr)
            if hang:
                self.assertIn("no forced termination", result.stderr)
                self.assertEqual([line for line in events.splitlines() if line.startswith("signal:")], ["signal:-INT 39930"])
            else:
                self.assertNotIn("signal", events)

    def test_orphan_cleanup_preserves_other_domain_and_unreadable_owner(self):
        result, events, _ = self.run_shell(self.ORPHAN_MOCK + 'arm_controller_domain() { echo 225; }; arm_stop_orphans')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, "")
        result, events, _ = self.run_shell(self.ORPHAN_MOCK + 'arm_owner_identity() { return 1; }; arm_stop_orphans')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("signal", events)

    def test_orphan_changed_pid_or_domain_during_confirmation_is_not_signalled(self):
        for change in ("identity", "domain"):
            body = self.ORPHAN_MOCK + r'''
                arm_confirm_disabled() { touch "$ROOT/changed"; }
                arm_owner_identity() {
                    if [[ "$CHANGE" == identity && -f "$ROOT/changed" ]]; then echo reused; else echo original; fi
                }
                arm_controller_domain() {
                    if [[ "$CHANGE" == domain && -f "$ROOT/changed" ]]; then echo 225; else echo 0; fi
                }
                CHANGE=CHANGE_VALUE
                arm_stop_orphans
            '''.replace("CHANGE_VALUE", change)
            result, events, _ = self.run_shell(body)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn("signal", events)

    def test_orphan_that_exits_during_confirmation_needs_no_signal(self):
        body = self.ORPHAN_MOCK + 'arm_confirm_disabled() { touch "$ROOT/gone"; }; arm_stop_orphans'
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("signal", events)

    def test_orphan_supervisor_uses_existing_term_cleanup_trap(self):
        body = self.ORPHAN_MOCK + r'''
            arm_owner_identity() { printf '123456\nbash /home/jialiang/Project/rebotarm-ros2-stack/scripts/start_arm_teleop.sh --clean=true\n'; }
            arm_stop_orphans
        '''
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("signal:-TERM 39930", events)

    def test_ignored_sigint_uses_term_only_after_confirmed_disable(self):
        body = self.ORPHAN_MOCK + 'arm_owner_signal() { echo TERM; }; arm_stop_orphans'
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events.splitlines(), ["status:3"] * 3 + ["signal:-TERM 39930"])
        for ignored, expected in (("0000000001001007", "TERM"), ("0000000001001001", "INT")):
            result, _, _ = self.run_shell(f'awk() {{ echo {ignored}; }}; arm_owner_signal 123')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), expected)

    def test_launch_only_reaps_its_verified_same_domain_rsp_before_parent(self):
        body = self.ORPHAN_MOCK + r'''
            pgrep() { if [[ "$1" == -P ]]; then [[ -f "$ROOT/child-gone" ]] || echo 40045; else [[ -f "$ROOT/gone" ]] || echo 39930; fi; }
            ps() {
                if [[ "$*" == *ppid=* ]]; then echo 39930
                elif [[ "$*" == *40045* ]]; then [[ -f "$ROOT/child-gone" ]] || echo S
                else [[ -f "$ROOT/gone" ]] || echo S; fi
            }
            arm_owner_identity() {
                if [[ "$1" == 40045 ]]; then printf '1234\n/opt/ros/humble/lib/robot_state_publisher/robot_state_publisher --ros-args\n'
                else printf '123456\n/usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py\n'; fi
            }
            kill() {
                echo "signal:$*" >> "$EVENTS"
                if [[ "$2" == 40045 ]]; then touch "$ROOT/child-gone"; else touch "$ROOT/gone"; fi
            }
            arm_stop_orphans
        '''
        result, events, _ = self.run_shell(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([s for s in events.splitlines() if s.startswith('signal')], ["signal:-TERM 40045", "signal:-INT 39930"])
        for change in (
            'arm_controller_domain() { if [[ "$1" == 40045 ]]; then echo 225; else echo 0; fi; }',
            r'''arm_owner_identity() { if [[ "$1" == 40045 ]]; then echo unknown-child; else printf '123456\n/usr/bin/python3 /opt/ros/humble/bin/ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py\n'; fi; }''',
        ):
            result, events, _ = self.run_shell(body.rsplit('arm_stop_orphans', 1)[0] + change + '; arm_stop_orphans')
            self.assertNotEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('signal', events)



if __name__ == "__main__":
    unittest.main()

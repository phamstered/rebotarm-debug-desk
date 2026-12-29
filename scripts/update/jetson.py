"""Paired updater, sent over SSH together with the checkout's stdlib WebSocket client."""
import ctypes
import hashlib
import json
import math
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import sys
import time
import uuid

NAME = "easy_debug_bridge"
ROOT = Path.home() / NAME
SETUP = Path.home() / "Project/rebotarm-ros2-stack/install/setup.bash"
PARTS = [Path(area) / NAME for area in ("src", "build", "install")]
SRC, BUILD, INSTALL = PARTS
EXECUTABLE = INSTALL / "lib" / NAME / "bridge_node"
PORT = 8765
JOINTS = "/stm32/joint_states"
COMMAND = ["--ros-args", "-p", f"port:={PORT}", "-p", f"joint_state_topic:={JOINTS}",
           "-p", "command_topic:=/stm32/joint_commands", "-p", "status_topic:=/stm32/status"]
FEATURES = ("trajectory_action", "trajectory_task", "identification_action_v2")


def advertised(hello):
    features = [k for k in FEATURES[:-1] if hello.get(k + "_supported") is True]
    if hello.get("identification_action_version") == 2:
        features.append("identification_action_v2")
    return features


def identification_query(hello):
    # During the one-way upgrade, inspect the old Bridge without sending
    # any legacy goals. An unknown response is a blocker, never idle.
    return "identification_status" if hello.get("identification_action_version") == 2 else "gravity_id_status"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sockets():
    """Look at the server side only. Ignore connections already in TIME_WAIT."""
    listeners, clients = [], 0
    for table in ("tcp", "tcp6"):
        for line in (Path("/proc/net") / table).read_text().splitlines()[1:]:
            row = line.split()
            address, port = row[1].split(":")
            if int(port, 16) != PORT:
                continue
            if row[3] == "0A":
                listeners.append((address, row[9]))
            elif row[3] in ("01", "03", "08"):  # established, SYN received, CLOSE_WAIT
                clients += 1
    return listeners, clients


def identity():
    binary = ROOT / EXECUTABLE
    listeners, clients = sockets()
    require(len(listeners) == 1 and listeners[0][0] == "0100007F",
            f"需要唯一的 127.0.0.1:{PORT} 监听")
    inode = f"socket:[{listeners[0][1]}]"
    candidates = []
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if (proc / "comm").read_text().strip() != "bridge_node" or proc.stat().st_uid != os.getuid():
                continue
            args = (proc / "cmdline").read_bytes().decode().rstrip("\0").split("\0")
            if args[0] == str(binary):
                candidates.append((proc, args))
        except (FileNotFoundError, ProcessLookupError):
            continue
    require(len(candidates) == 1, "找不到唯一的在用安装版 Bridge")
    proc, args = candidates[0]
    require(args[1:] == COMMAND, "Bridge 端口、Topic 或自定义启动参数不匹配")
    require((proc / "exe").samefile(binary) and binary.samefile(ROOT / BUILD / "bridge_node"),
            "运行映像与 install / build 不一致")
    require(any(os.readlink(fd) == inode for fd in (proc / "fd").iterdir()), "监听端口属于其他进程")
    env = dict(v.split(b"=", 1) for v in (proc / "environ").read_bytes().split(b"\0") if b"=" in v)
    require(env.get(b"ROS_DOMAIN_ID") == b"0", "只支持现场 ROS_DOMAIN_ID=0")
    return dict(pid=int(proc.name), start=(proc / "stat").read_text().split()[21],
                binary=sha(binary), clients=clients)


def feedback(ws):
    reply = ws.request("subscribe", topic=JOINTS, type="sensor_msgs/msg/JointState")
    require(reply.get("op") == "subscribed", "无法订阅关节反馈")
    stamps = set()
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        msg = ws.receive()
        if msg.get("op") != "topic_message" or msg.get("topic") != JOINTS:
            continue
        data = msg["data"]
        for name in [f"joint{i}" for i in range(1, 7)] + ["gripper_finger_left_joint"]:
            i = data["name"].index(name)
            for key in ("position", "velocity", "effort"):
                value = data[key][i]
                require(type(value) in (int, float) and math.isfinite(value), f"{name} {key} 无效")
        stamp = data["header"]["stamp"]
        stamps.add(stamp["sec"] * 10**9 + stamp["nanosec"])
        if len(stamps) >= 5 and max(stamps) - min(stamps) > 60_000_000:
            return
    raise RuntimeError("七轴反馈未持续更新")


def blockers(motor, tasks, clients):
    reasons = []
    if clients:
        reasons.append(f"仍有 {clients} 条客户端连接，请先断开")
    if motor.get("fresh") is not True or motor.get("verified_joint_mask") != 127:
        reasons.append("七轴反馈不新鲜或未核验")
    if motor.get("disabled_verified") is not True or motor.get("enabled_joint_mask") != 0:
        reasons.append(f"尚未确认七轴失能 (enabled_joint_mask={motor.get('enabled_joint_mask')})")
    if (motor.get("switching") is not False or motor.get("operation_state") not in (0, 2)
            or any(motor.get(k) != 0 for k in ("lease_id", "fault_code", "error_code"))):
        reasons.append("存在租约、切换、操作或故障")
    for op, reply in tasks.items():
        if reply.get("busy") is not False:
            reasons.append(f"{op} 忙或状态未知")
    drive = tasks.get("position_motion_observe", {}).get("trajectory_drive", {})
    if drive.get("identification_busy") or drive.get("identification_locked") or drive.get("gravity_table_hold"):
        reasons.append("辨识仍在执行或保护保持未解除")
    if drive.get("hold_for_switch") is not False:
        reasons.append("轨迹交接保持未解除或状态未知")
    return reasons


def inspect():
    snapshot = identity()
    ws = WebSocket(PORT)  # supplied by update-all.mjs, never imported from the target
    try:
        hello = ws.request("hello")
        tasks = {}
        for op in ("position_motion_observe", "visual_pick_observe", identification_query(hello),
                   "trajectory_task_status", "joint4_task_status"):
            fields = {"command_id": str(uuid.uuid4())} if op in ("trajectory_task_status", "joint4_task_status") else {}
            tasks[op] = ws.request(op, **fields)
        feedback(ws)
        motor = ws.request("motor_capabilities")["motor_control"]
        snapshot.update(build=hello["bridge_build_id"], version=hello["bridge_version"],
                        features=advertised(hello),
                        device=[motor["boot_id"], motor["control_epoch"], motor["last_command_sequence"]],
                        blocked=blockers(motor, tasks, snapshot["clients"]))
    finally:
        ws.socket.close()
    return snapshot


def idle(snapshot):
    require(not snapshot["blocked"], " / ".join(snapshot["blocked"]))
    require(snapshot["device"][0] not in ("", "0", 0, None), "缺少硬件启动标识")


def wait_ready(pid, expected, device):
    deadline = time.monotonic() + 18
    reason = "无反馈"
    while time.monotonic() < deadline:
        try:
            snapshot = inspect()
            idle(snapshot)
            require(snapshot["pid"] == pid and snapshot["device"] == device, "PID 或硬件状态变化")
            for key in ("binary", "build", "version", "features"):
                require(snapshot[key] == expected[key], f"{key} 校验失败")
            return snapshot
        except (OSError, RuntimeError, KeyError, ValueError) as exc:
            reason = str(exc)
            time.sleep(.35)
    raise RuntimeError(f"新进程校验失败：{reason}")


def prepare(candidate, ready):
    """Publish only runtime artifacts. CMake caches contain absolute build paths."""
    source = candidate / SRC
    shutil.copytree(source, ready / SRC, symlinks=True)
    # Keep site-only extensions and backups. Never overwrite a local calibration.
    for old in (ROOT / SRC).rglob("*"):
        rel = old.relative_to(ROOT / SRC)
        if "__pycache__" in rel.parts or old.name.endswith(".pyc"):
            continue
        target = ready / SRC / rel
        if old.is_symlink():
            require(not target.exists(), f"源码有冲突的自定义链接：{rel}")
            target.symlink_to(os.readlink(old))
        elif old.is_dir():
            target.mkdir(exist_ok=True)
        elif not target.exists():
            shutil.copy2(old, target)
        elif rel.parts[0] == "config":
            require(sha(old) == sha(target), f"现场配置与新版不同，请先核对：{rel}")

    def copy_file(path):
        dest = ready / path.relative_to(candidate)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)
        if path.name != "bridge_node":
            data = dest.read_bytes()
            if os.fsencode(candidate) in data:
                require(b"\0" not in data, f"不支持重定位：{path.name}")
                dest.write_bytes(data.replace(os.fsencode(candidate), os.fsencode(ROOT)))

    for item in (candidate / INSTALL).rglob("*"):
        dest = ready / item.relative_to(candidate)
        if item.is_symlink():
            target = item.resolve(strict=True)
            if target.is_relative_to(candidate / BUILD):
                copy_file(target)
            elif target.is_relative_to("/opt/ros/humble"):
                dest.symlink_to(target)
                continue
            else:
                require(target.is_relative_to(source), f"不支持的安装链接：{target}")
            dest.symlink_to(ROOT / target.relative_to(candidate))
        elif item.is_dir():
            dest.mkdir(parents=True, exist_ok=True)
        else:
            copy_file(item)
    # Preserve site-only config files in the package share as well as in src.
    for config in (ready / SRC / "config").rglob("*"):
        rel = config.relative_to(ready / SRC)
        dest = ready / INSTALL / "share" / NAME / rel
        if config.is_file() and not dest.is_symlink() and not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.symlink_to(ROOT / SRC / rel)
    require((ready / BUILD / "bridge_node").is_file() and
            (ready / EXECUTABLE).readlink() == ROOT / BUILD / "bridge_node", "不支持的安装布局")


def exchange(a, b):
    # Both paths are on the same Jetson filesystem. Never leave a missing executable.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(a), -100, os.fsencode(b), 2) != 0:
        raise OSError(ctypes.get_errno(), f"交换目录失败：{a} 与 {b}")


def stop(snapshot):
    fd = os.pidfd_open(snapshot["pid"])
    try:
        state = identity()
        require(all(state[key] == snapshot[key] for key in ("binary", "pid", "start"))
                and state["clients"] == 0, "PID、二进制或会话已变化，拒绝停止")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        require(select.select([fd], [], [], 10)[0], "等待指定 Bridge 退出超时")
        require(sockets() == ([], 0), "切换时端口被占用")
    finally:
        os.close(fd)


def runtime_environment(pid):
    # Preserve only explicit transport settings. Do not log or inherit arbitrary
    # process secrets, executable search paths or old workspace overlays.
    keys = {"REBOTARM_LAN_BIND", "REBOTARM_LAN_PEER", "ROS_LOCALHOST_ONLY", "RMW_IMPLEMENTATION",
            "FASTRTPS_DEFAULT_PROFILES_FILE", "FASTDDS_DEFAULT_PROFILES_FILE", "CYCLONEDDS_URI"}
    fields = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    return {os.fsdecode(k): os.fsdecode(v) for field in fields if b"=" in field
            for k, v in [field.split(b"=", 1)] if os.fsdecode(k) in keys}


def launch(log, transport):
    require(sockets() == ([], 0), "监听端口不空闲")
    prefix = subprocess.check_output(["ros2", "pkg", "prefix", NAME], text=True).strip()
    require(Path(prefix) == ROOT / INSTALL, f"ROS 解析到了其他安装：{prefix}")
    env = dict(os.environ, ROS_DOMAIN_ID="0", **transport)
    if not env.get("FASTRTPS_DEFAULT_PROFILES_FILE") and not env.get("FASTDDS_DEFAULT_PROFILES_FILE"):
        env["FASTRTPS_DEFAULT_PROFILES_FILE"] = str(ROOT / INSTALL / "share" / NAME / "config/fastdds_udp.xml")
    with log.open("a") as output:
        return subprocess.Popen([str(ROOT / EXECUTABLE), *COMMAND], cwd=Path.home(), env=env,
                                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                start_new_session=True)


def activate(slot, previous, target):
    current = inspect()
    idle(current)
    require(current == previous, "构建期间进程或硬件状态发生变化，请重新预检")
    require(sha(slot / "swap" / BUILD / "bridge_node") == target["binary"], "候选映像已改变")
    transport = runtime_environment(current["pid"])
    changed, child = [], None
    stop(current)
    try:
        for part in PARTS:
            exchange(ROOT / part, slot / "swap" / part)
            changed.append(part)
        child = launch(slot / "bridge.log", transport)
        result = wait_ready(child.pid, target, current["device"])
        return dict(state="activated", **result)
    except Exception as error:
        # Never kill an unrecognised listener, or stop a session that has since become active.
        if child is not None and child.poll() is None:
            state = inspect()
            idle(state)
            require(state["pid"] == child.pid and state["device"] == current["device"],
                    "新进程状态变化，保留现场并停止回退")
            stop(state)
        require(sockets() == ([], 0), "端口已被占用，停止回退")
        for part in reversed(changed):
            exchange(ROOT / part, slot / "swap" / part)
        restored = launch(slot / "restore.log", transport)
        wait_ready(restored.pid, current, current["device"])
        return dict(state="restored", reason=str(error), pid=restored.pid)


def begin(slot, lock):
    require(SETUP.is_file() and all((ROOT / p).is_dir() and not (ROOT / p).is_symlink()
            for p in PARTS), "需要现有的标准 Jetson 工作区和控制栈 overlay")
    headers = SETUP.parent / "microros_stm32h723_bridge/include/microros_stm32h723_bridge"
    interfaces = headers / "microros_stm32h723_bridge"
    require((interfaces / "action/identification.hpp").is_file()
            and (interfaces / "srv/identification_control.hpp").is_file()
            and all((headers / name).is_file() for name in (
                "identification_manager.hpp", "gravity_regressor.hpp", "friction_regression.hpp",
                "gravity_profiles.hpp", "gravity_table.hpp", "gravity_table_geometry.hpp"))
            and "TABLE_Z0_V2" in (headers / "gravity_table.hpp").read_text()
            and "b601-z-xy-j2-j6-v1" in (headers / "gravity_regressor.hpp").read_text(),
            "控制栈缺少配套的辨识接口，未开始更新")
    lock.mkdir()
    try:
        (lock / "owner").write_text(slot.name)
        (slot / "candidate" / SRC).mkdir(parents=True)
        (slot.parent / "COLCON_IGNORE").touch()
        current = inspect()
        idle(current)
        (slot / "before.json").write_text(json.dumps(current))
        (slot / "build.bash").write_text(
            'source "$HOME/Project/rebotarm-ros2-stack/install/setup.bash"\n'
            'export CMAKE_BUILD_PARALLEL_LEVEL=2 MAKEFLAGS=-j2 PYTHONNOUSERSITE=1\n'
            'export COLCON_DEFAULTS_FILE="$(dirname "$BASH_SOURCE")/defaults.yaml"\n'
            'renice -n 15 -p $$ >/dev/null\n')
        (slot / "defaults.yaml").write_text('{"build":{"cmake-args":["-DCMAKE_BUILD_TYPE=Release"]}}\n')
        return current
    except Exception:
        (lock / "owner").unlink(missing_ok=True)
        lock.rmdir()
        raise


def run(op, token, build, version):
    require(re.fullmatch("[a-f0-9]{32}", token), "无效更新 ID")
    slot = ROOT / ".console-releases" / token
    lock = ROOT / ".console-update-lock"
    if op == "preview":
        return dict(locked=lock.exists(), owner=lock.is_dir() and (lock / "owner").read_text() == token,
                    **inspect())
    if op == "begin":
        return begin(slot, lock)
    require((lock / "owner").read_text() == token, "更新锁与本次运行不一致")
    if op == "finish":
        (lock / "owner").unlink()
        lock.rmdir()
        return dict(state="unlocked")
    previous = json.loads((slot / "before.json").read_text())
    if op == "prepare":
        candidate = slot / "candidate"
        prepare(candidate, slot / "swap")
        target = dict(binary=sha(candidate / EXECUTABLE), build=build, version=version, features=list(FEATURES))
        (slot / "target.json").write_text(json.dumps(target))
        return dict(backup=str(slot / "swap"), **target)
    receipt = slot / "receipt.json"
    if op == "receipt":
        return json.loads(receipt.read_text())
    require(op == "activate" and not receipt.exists(), "未知阶段或重复切换")
    try:
        result = activate(slot, previous, json.loads((slot / "target.json").read_text()))
    except Exception as exc:
        still_old = False
        try:
            current = identity()
            still_old = all(current[k] == previous[k] for k in ("pid", "start", "binary"))
        except (OSError, RuntimeError):
            pass
        result = dict(state="unchanged" if still_old else "uncertain", reason=str(exc))
    receipt.write_text(json.dumps(result))
    return result


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    print("UPDATE_RESULT " + json.dumps(run(*sys.argv[1:]), ensure_ascii=False))

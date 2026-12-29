# Jetson Docker runtime (Humble)

Build the paired ROS stack runtime first (`rebotarm-stack:humble`, stack
`scripts/docker-runtime.sh build`). On the same Jetson, in this checkout:

```bash
npm run docker:bridge -- build
ROS_DOMAIN_ID=222 npm run docker:bridge -- run verify-bridge-runtime
BRIDGE_DOCKER_PORT=8766 npm run docker:bridge -- run
```

Jetson only needs Docker Engine for this path; Node.js/npm are optional helpers.
The equivalent Docker CLI commands are:

```bash
docker build -f docker/jetson/Dockerfile \
  --build-arg STACK_IMAGE=rebotarm-stack:humble -t rebotarm-bridge:humble .
docker run --rm --init --network host -e ROS_DOMAIN_ID=222 \
  rebotarm-bridge:humble verify-bridge-runtime
docker run --rm --init --network host -e ROS_DOMAIN_ID=0 \
  rebotarm-bridge:humble ros2 run easy_debug_bridge bridge_node \
  --ros-args -p port:=8766
```

Automatic friction identification requires a paired stack image that installs
`microros_stm32h723_bridge/friction_sweep.hpp`. Rebuild the stack first, then
the Bridge image. Docker CI pins the paired revision from
[stack PR 189](https://github.com/phamstered/rebotarm-ros2-stack/pull/189)
(`7f1dd643dee0eeeac65da96f3835118288f90b8d`). This revision includes the friction
interfaces, the V2 gravity path and the MoveIt worktable at `base_link` z=0.
The isolated trajectory test checks the Bridge hello capabilities against the
installed header and exercises single-axis requests and managed HOLD.
An older header can still support two-speed motion. The three-speed option also
requires `friction_triple_supported` and `trajectory_action_supported` in hello.
Without the header, automatic sweeps are unavailable. See
[辨识与运行时补偿](./gravity-identification) for deployment and controls.

All automatic gravity presets require the V2 path. The stack overlay must
include `gravity_profiles.hpp`, `gravity_table.hpp`, the generated geometry
and `rebotarm_moveit_config/config/worktable.urdf`. Rebuild the Bridge
against that overlay and check `gravity_profiles_supported` and
`gravity_table_supported` on the running Bridge. The desktop also checks
live mode and ownership from the paired plugin for managed presets.
Position planning checks the running MoveIt model for the fixed worktable.

The Bridge image includes the stack install and its resources, custom messages,
Boost, OpenCV and PCL. It builds a separate `/opt/easy_debug_bridge` workspace;
no host build/install directories are overwritten. `STACK_DOCKER_IMAGE` selects
the stack base, and `BRIDGE_DOCKER_IMAGE` selects the output/runtime image.

The runner uses host networking; Bridge still binds only `127.0.0.1`. No Docker
port publishing is needed. Use a separate port when retaining a host Bridge.
Access through an SSH tunnel as before, for example:

```bash
ssh -N -L 18766:127.0.0.1:8766 TARGET_JETSON
node scripts/smoke-bridge.mjs 18766
```

`ROS_DOMAIN_ID` must match the intended stack. Default runtime domain is 0;
the verification entrypoint requires a reserved domain 220–232 and forces localhost discovery. Individual CTest fixtures select their own isolated domains 213–226; reserve that range too.
Never validate motion by connecting test nodes to the production arm domain.
The container runs in the foreground; Ctrl-C stops only this container. It does
not stop a host Bridge, launch controllers or issue motor commands. Its PID
namespace is separate and it needs no device privileges.

For external resources, set `ROBOT_EXTERNAL_ROOT` and `ROBOT_EXTERNAL_SETUP`.
The directory is mounted read-only at the original absolute path; include all
source targets used by symlink-install. The stack runtime has a separate
privileged device opt-in for camera/serial/CAN nodes.

Host parity: use the existing `npm run deploy:bridge` workflow, then run the same
Bridge colcon suite on Jetson:

```bash
BRIDGE_WORKSPACE="$HOME/easy_debug_bridge" \
STACK_SETUP="$HOME/Project/rebotarm-ros2-stack/install/setup.bash" \
ROS_DOMAIN_ID=222 bash docker/jetson/verify.sh
```

Record source revisions, architecture, build IDs, colcon results, runtime port
and actual WebSocket smoke output for each path. The Docker files alone are not
evidence of successful Jetson execution. The existing desktop's automatic
Bridge start/upgrade and stack systemd operations still execute on the SSH host;
these stack commands must not be used to manage a container runtime. In the
connection profile advanced settings, clear “连接时启动 host Bridge” before
connecting to the container port. This opens only the SSH tunnel and leaves
the managed Bridge running. Host upgrade is rejected in this mode; rebuild
and restart the container explicitly. Existing profiles retain host auto-start.

Release images keep C++ test assertions enabled and enforce bounded CTest
timeouts. `assertions_enabled` fails if a test build removes assertions.

## Verification scope

CI builds and tests the same Humble runtime on Linux amd64 and ARM64, alongside
the existing host CI. The automatic merge gate requires all three checks on the
same commit. Bridge CTest exercises real ROS and WebSocket paths with mock
feedback; stack smokes exercise the real JTC and hardware plugin against a mock
MCU. These checks do not certify physical motor motion or camera calibration.

For on-device comparison, build from the same source revisions in a separate
host workspace and in Docker, reserve independent loopback Bridge ports, and
publish only an isolated test Topic. Compare `hello.bridge_build_id`, actual DDS
samples, binary `package://` mesh bytes, and traversal/missing-resource rejection.
Leave production services and domain 0 untouched during verification.

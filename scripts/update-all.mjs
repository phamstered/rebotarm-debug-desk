#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  buildSshCommandArgs, deployBridge, projectRoot, resolveConfig, runCommand, shellQuote,
} from "./deploy-bridge.mjs";
import { assertBridgeBuildIdFresh, generateBridgeBuildId } from "./generate-bridge-build-id.mjs";
import { installMacApp } from "./install-macos-app.mjs";

const APP = "Robot Console.app";
const BIN = "Contents/MacOS/easy-debug";
const BUILT = join(projectRoot, "src-tauri/target/release/bundle/macos", APP);
const TESTS = ["trajectory_task_protocol", "trajectory_task_core", "identification_range_ros",
  "trajectory_drive_ros", "trajectory_task_ros", "jtc_receipt_timing_ros", "fastsam_masks", "object_detection_core"];

export function options(args, env = process.env) {
  let host = env.BRIDGE_DEPLOY_HOST || "jetson", dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") dryRun = true;
    else if (args[i] === "--host") host = args[++i];
    else throw new Error(`不支持的参数：${args[i]}`);
  }
  if (!host || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(host)) throw new Error("请指定有效的 SSH 主机别名");
  return { host, dryRun };
}

async function checked(command, args, progress = false) {
  const result = await runCommand(command, args, progress ? { onProgress: console.log } : {});
  if (result.code !== 0) throw new Error(`${command} 退出码 ${result.code}：${(result.stderr || result.stdout).trim().slice(-1700)}`);
  return result.stdout.trim();
}

function ssh(config, script, progress = false) {
  return checked("ssh", [...buildSshCommandArgs(config), "-o", "StrictHostKeyChecking=yes",
    "-o", "ServerAliveInterval=15", "-T", config.host, "bash", "-c", shellQuote("set -eo pipefail\n" + script)], progress);
}

export function candidateTestScript(relative, buildId) {
  return `source /opt/ros/humble/setup.bash
source "$HOME/Project/rebotarm-ros2-stack/install/setup.bash"
cd "$HOME/${relative}/candidate"
source install/setup.bash
bin="$(ros2 pkg prefix easy_debug_bridge)/lib/easy_debug_bridge/bridge_node"
test "$bin" = "$PWD/install/easy_debug_bridge/lib/easy_debug_bridge/bridge_node"
test "$bin" -ef build/easy_debug_bridge/bridge_node
grep -aFq '${buildId}' "$bin"
ldd "$bin" > ../ldd.txt
if grep 'not found' ../ldd.txt; then exit 1; fi
ldd "$HOME/easy_debug_bridge/build/easy_debug_bridge/bridge_node" > ../previous-ldd.txt
for lib in libnvinfer libcudart libpcl_common libmsquic; do
  if grep -Fq "$lib." ../previous-ldd.txt && ! grep -Fq "$lib." ../ldd.txt; then
    echo "候选版缺少现有依赖 $lib" >&2
    exit 1
  fi
done
export HOME="$PWD/../test-home" ROS_DOMAIN_ID=189 ROS_LOCALHOST_ONLY=1 PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1
export ROS_HOME="$HOME/.ros"
unset FASTRTPS_DEFAULT_PROFILES_FILE FASTDDS_DEFAULT_PROFILES_FILE ROS_DISCOVERY_SERVER
mkdir -p "$ROS_HOME"
ctest --test-dir build/easy_debug_bridge -j1 --no-tests=error --output-on-failure -R '^(${TESTS.join("|")})$' | tee ../ctest.log
for test_name in ${TESTS.join(" ")}; do
  grep -Eq ": $test_name +[.]+ +Passed" ../ctest.log || { echo "缺少通过记录 $test_name" >&2; exit 1; }
done`;
}

export async function jetson(config, token, expected) {
  const base = `easy_debug_bridge/.console-releases/${token}`;
  const files = ["bridge/easy_debug_bridge/test/ros_test_websocket.py", "scripts/update/jetson.py"];
  const python = (await Promise.all(files.map(path => readFile(join(projectRoot, path), "utf8")))).join("\n");
  async function request(op) {
    const setup = op === "activate" ? `source /opt/ros/humble/setup.bash
source "$HOME/Project/rebotarm-ros2-stack/install/setup.bash"
source "$HOME/easy_debug_bridge/install/setup.bash"` : "";
    const output = await ssh(config, `${setup}
timeout 100 python3 -IB - ${op} ${token} ${expected.buildId} ${expected.version} <<'PYTHON_UPDATE'
${python}
PYTHON_UPDATE`);
    const reply = output.split("\n").find(line => line.startsWith("UPDATE_RESULT "));
    if (!reply) throw new Error(`Jetson 未返回 ${op} 结果`);
    return JSON.parse(reply.slice("UPDATE_RESULT ".length));
  }
  return {
    request,
    compare: () => deployBridge({ ...config, dryRun: true }),
    async stage() {
      await deployBridge(resolveConfig({
        host: config.host, remoteRoot: base + "/candidate", rosSetup: base + "/build.bash",
        statusTopic: "/stm32/status", skipVerify: true,
      }, {}));
      await ssh(config, candidateTestScript(base, expected.buildId), true);
      return request("prepare");
    },
  };
}

async function hash(app) {
  return createHash("sha256").update(await readFile(join(app, BIN))).digest("hex");
}

export async function desktop(token, apps = "/Applications", run = checked) {
  const app = join(apps, APP);
  const lock = join(apps, ".robot-console-update-lock");
  const owner = join(lock, "owner");
  const dir = join(apps, ".robot-console-releases", token);
  const backup = join(dir, "previous.app");
  const staged = join(dir, APP);
  const processIds = async () => (await run("ps", ["-ax", "-o", "pid=,comm="])).split("\n")
    .map(line => line.trim().match(/^(\d+)\s+(.+)$/)).filter(m => m?.[2] === join(app, BIN)).map(m => m[1]);
  const verify = async bundle => {
    if (!(await lstat(bundle)).isDirectory()) throw new Error(`需要已有完整应用：${bundle}`);
    await run("codesign", ["--verify", "--deep", "--strict", bundle]);
    if (await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", join(bundle, "Contents/Info.plist")])
        !== "dev.easydebug.desktop") throw new Error("应用标识不匹配");
    return hash(bundle);
  };
  const oldHash = await verify(app);
  let newHash;
  async function checkClosed() {
    if ((await processIds()).length) throw new Error("请先保存样本并退出 Robot Console，脚本不会强制退出");
  }
  async function exchange(from, keep, expected) {
    await checkClosed();
    if (await verify(app) !== expected) throw new Error("安装版本已被其他进程更改");
    await rename(app, keep);
    try {
      await rename(from, app);
    } catch (error) {
      await rename(keep, app);
      throw error;
    }
  }
  return {
    backup, processIds, checkClosed,
    async lock() {
      await mkdir(lock, { mode: 0o700 });
      try {
        await writeFile(owner, token, { flag: "wx", mode: 0o600 });
      } catch (error) {
        await rmdir(lock);
        throw error;
      }
    },
    async unlock() {
      if (await readFile(owner, "utf8") !== token) throw new Error("本机更新锁已变化，保留其他更新的锁");
      await unlink(owner);
      await rmdir(lock);
    },
    async build() {
      await run("npm", ["run", "tauri", "build"], true);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // Same installer and resource checks as install:mac, but no live replacement yet.
      await installMacApp(BUILT, dir);
      newHash = await verify(staged);
      if (newHash !== await hash(BUILT)) throw new Error("应用预装内容不一致");
    },
    async install() {
      await exchange(staged, backup, oldHash);
    },
    async restore() {
      await exchange(backup, staged, newHash);
    },
    async launch() {
      if (await verify(app) !== newHash) throw new Error("安装版与预装版不一致");
      await run("open", [app]);
      for (let i = 0; i < 30; ++i) {
        await sleep(400);
        const pids = await processIds();
        if (pids.length === 1) {
          await sleep(1200);
          if ((await processIds()).join() === pids[0]) return pids[0];
        }
      }
      throw new Error("未确认新应用持续运行");
    },
  };
}

export async function update({ local, remote, dryRun, expected, signal, log = console.log }) {
  let phase = "预检", owned = false, remoteLocked = false, uncertain = false;
  const step = name => { phase = name; log(`[更新] ${name}`); };
  try {
    const preview = await remote.request("preview");
    const pids = await local.processIds();
    const blocked = [...preview.blocked];
    if (preview.locked) blocked.push("Jetson 已有更新锁");
    if (pids.length) blocked.push("请先保存样本并退出 Robot Console");
    log(`[预检] Bridge PID ${preview.pid} · ${preview.build} → ${expected.buildId} · 已连接 ${preview.clients}`);
    if (dryRun) {
      await remote.compare();
      log(blocked.length ? `[预览] 暂不可切换：${blocked.join(" / ")}` : "[预览] 当前可更新，正式运行会再次核验");
      return { blocked, dryRun: true };
    }
    if (blocked.length) throw new Error(blocked.join(" / "));
    signal?.throwIfAborted();
    step("获取两端更新锁");
    await local.lock();
    owned = true;
    const previous = await remote.request("begin");
    remoteLocked = true;
    signal?.throwIfAborted();
    step("构建并核验 macOS 应用");
    await local.build();
    signal?.throwIfAborted();
    step("隔离构建 Bridge 并运行 ROS 测试");
    const target = await remote.stage();
    log(`[备份位置] 本机 ${local.backup}\n[备份位置] Jetson ${target.backup}`);
    step("复查现场并替换已退出的应用");
    const current = await remote.request("preview");
    if (current.blocked.length || !current.locked || !current.owner || previous.pid !== current.pid ||
        previous.start !== current.start || previous.binary !== current.binary) {
      throw new Error(current.blocked.join(" / ") || "进程或更新锁变化");
    }
    // Cancellation is safe up to this boundary. Afterwards finish the handover
    // or verify the rollback before releasing either lock.
    signal?.throwIfAborted();
    await local.install();
    step("按 PID 切换 Bridge 并验证实际进程");
    uncertain = true;
    let receipt;
    try {
      receipt = await remote.request("activate");
    } catch (error) {
      log(`[核验] 切换响应中断，读取远端回执：${error.message}`);
      receipt = await remote.request("receipt");
    }
    if (["unchanged", "restored"].includes(receipt.state)) {
      await local.restore();
      uncertain = false;
      throw new Error(`已恢复配套旧版：${receipt.reason}`);
    }
    if (receipt.state !== "activated" || receipt.build !== expected.buildId ||
        receipt.version !== expected.version || receipt.binary !== target.binary ||
        !Number.isInteger(receipt.pid) || receipt.pid === previous.pid) {
      throw new Error(receipt.reason || "切换回执与目标不一致");
    }
    uncertain = false;
    log(`[已验证] 127.0.0.1:8765 · PID ${previous.pid} → ${receipt.pid} · ${receipt.build} · 七轴反馈有效`);
    step("两端已更新，启动并确认 Robot Console");
    const pid = await local.launch();
    log(`[完成] Robot Console PID ${pid}。请自行连接，未恢复使能或下发运动。`);
    return { bridge: receipt, pid };
  } catch (error) {
    const status = uncertain ? "。无法确认两端状态，保留备份和更新锁，请先核验进程及回执" : "";
    const detail = error.detail ? "\n" + error.detail.slice(-1200) : "";
    throw new Error(`[${phase}] ${error.message}${status}${detail}`, { cause: error });
  } finally {
    if (!uncertain) {
      try {
        if (remoteLocked) await remote.request("finish");
      } finally {
        if (owned) await local.unlock();
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("npm run update:all -- [--host SSH别名] [--dry-run]\n更新当前干净提交的 macOS 应用及已运行的 Jetson Bridge。先保存样本、确认七轴失能并退出应用。");
    return;
  }
  if (process.platform !== "darwin") throw new Error("仅支持在 macOS 上更新");
  process.chdir(projectRoot);
  const { host, dryRun } = options(args);
  const config = resolveConfig({ host, statusTopic: "/stm32/status" }, {});
  const expected = await generateBridgeBuildId({ write: false });
  await assertBridgeBuildIdFresh(expected);
  const token = randomUUID().replaceAll("-", "");
  const revision = await checked("git", ["rev-parse", "--short=12", "HEAD"]);
  if (!dryRun && await checked("git", ["status", "--porcelain"])) {
    throw new Error("当前工作区有改动，请用 scripts/update-latest.command 在独立工作区更新 main");
  }
  console.log(`[${dryRun ? "只读预览" : "配套更新"}] ${host} · Git ${revision} · ID ${token}`);
  const local = await desktop(token);
  const remote = await jetson(config, token, expected);
  const controller = new AbortController();
  const cancel = () => {
    controller.abort(new Error("收到取消请求"));
    console.error("收到中断，正在核对当前阶段和更新锁，请勿重复启动。");
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await update({ local, remote, dryRun, expected, signal: controller.signal });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

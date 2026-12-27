import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { candidateTestScript, desktop, options, update } from "./update-all.mjs";

const expected = { version: "0.1.0", buildId: "abcd12345678" };
const base = { pid: 30, start: "100", binary: "old", build: "old", clients: 0, blocked: [] };
const ok = { state: "activated", pid: 31, binary: "new", version: expected.version, build: expected.buildId };
function fixture({ preview = base, again = { ...base, locked: true, owner: true }, pids = [], fail, receipt = ok } = {}) {
  const calls = [];
  const task = (name, result) => async () => {
    calls.push(name);
    if (name === fail) throw new Error(name + " failed");
    return result;
  };
  const local = { processIds: task("pids", pids), backup: "previous.app" };
  for (const key of ["lock", "unlock", "build", "install", "restore", "launch"]) local[key] = task(key);
  const remote = {
    request: key => task(key, ({
      preview: calls.includes("begin") ? again : preview,
      begin: base, activate: receipt, receipt,
    })[key])(),
    compare: task("compare"), stage: task("stage", { binary: "new", backup: "swap" }),
  };
  return { calls, local, remote, log: () => {}, expected };
}

test("update has no implicit force, path override, or generic restart", () => {
  assert.deepEqual(options([], {}), { dryRun: false, host: "jetson" });
  assert.deepEqual(options(["--host", "lab-local", "--dry-run"], { BRIDGE_DEPLOY_HOST: "old" }),
    { dryRun: true, host: "lab-local" });
  for (const args of [["--force"], ["--remote", "/tmp/a"], ["--restart"], ["--host"], ["--host", "-x"],
    ["--host", "a;id"], ["--host", "a\nb"]]) assert.throws(() => options(args));
  const script = candidateTestScript("desk/releases/test", expected.buildId);
  assert.match(script, /ROS_DOMAIN_ID=189 ROS_LOCALHOST_ONLY=1/);
  assert.match(script, /--no-tests=error/);
  assert.match(script, /identification_range_ros/);
  assert.doesNotMatch(script, /pkill|joint_command|sudo/);
  execFileSync("bash", ["-n"], { input: script });
  execFileSync("bash", ["-n", "scripts/update-latest.command"]);
});

test("dry run reports disqualifiers without locking, building, or replacing", async () => {
  const f = fixture({ pids: ["99"], preview: { ...base, blocked: ["enabled"], locked: true } });
  const result = await update({ ...f, dryRun: true });
  assert.equal(result.blocked.length, 3);
  assert.deepEqual(f.calls, ["preview", "pids", "compare"]);
});

test("never replace with a busy device, another updater, or an open application", async () => {
  for (const options of [{ pids: ["2"] }, { preview: { ...base, blocked: ["busy"] } },
    { preview: { ...base, locked: true, owner: true } }]) {
    const f = fixture(options);
    await assert.rejects(update(f), /预检/);
    assert.deepEqual(f.calls, ["preview", "pids"]);
  }
});

test("acquisition failure does not release another owner's lock", async () => {
  for (const fail of ["lock", "begin"]) {
    const f = fixture({ fail });
    await assert.rejects(update(f), /更新锁/);
    assert.equal(f.calls.includes("unlock"), fail === "begin");
    assert(!f.calls.includes("finish"));
  }
});

test("a build failure or process change preserves the running version", async () => {
  for (const input of [{ fail: "build" }, { fail: "stage" }, { again: { ...base, locked: true, owner: true, start: "101" } },
    { again: { ...base, locked: true, owner: true, blocked: ["client"] } }, { again: base }, { again: { ...base, locked: true, owner: false } }]) {
    const f = fixture(input);
    await assert.rejects(update(f));
    assert(!f.calls.includes("install"));
    assert(!f.calls.includes("activate"));
    assert.deepEqual(f.calls.slice(-2), ["finish", "unlock"]);
  }
});

test("a failed local switch never stops the Bridge", async () => {
  const f = fixture({ fail: "install" });
  await assert.rejects(update(f), /install failed/);
  assert(!f.calls.includes("activate"));
  assert.deepEqual(f.calls.slice(-2), ["finish", "unlock"]);
});

test("the running version is verified before opening the app, even after a lost reply", async () => {
  for (const fail of [undefined, "activate"]) {
    const f = fixture({ fail });
    assert.equal((await update(f)).bridge.pid, 31);
    assert.deepEqual(f.calls, ["preview", "pids", "lock", "begin", "build", "stage", "preview", "install",
      "activate", ...(fail ? ["receipt"] : []), "launch", "finish", "unlock"]);
  }
});

test("guard rejection or confirmed remote recovery restores the previous desktop", async () => {
  for (const state of ["unchanged", "restored"]) {
    const f = fixture({ receipt: { state, reason: "changed" } });
    await assert.rejects(update(f), /已恢复配套旧版/);
    assert.deepEqual(f.calls.slice(-4), ["activate", "restore", "finish", "unlock"]);
  }
});

test("ambiguous or stale responses preserve both backups and locks for investigation", async () => {
  for (const change of [{ state: "uncertain" }, { pid: base.pid }, { binary: "old" }, { build: "bad" }]) {
    const f = fixture({ receipt: { ...ok, ...change } });
    await assert.rejects(update(f), /保留备份和更新锁/);
    assert.equal(f.calls.at(-1), "activate");
  }
});

test("launch failure is distinct from installation failure", async () => {
  const f = fixture({ fail: "launch" });
  await assert.rejects(update(f), /两端已更新/);
  assert(!f.calls.includes("restore"));
  assert.deepEqual(f.calls.slice(-2), ["finish", "unlock"]);
});

test("installation refuses a late launch, and restores the old directory on a failed rename", async t => {
  const apps = await mkdtemp(join(tmpdir(), "update-mac-"));
  t.after(() => rm(apps, { recursive: true, force: true }));
  const binary = join(apps, "Robot Console.app/Contents/MacOS/easy-debug");
  await mkdir(join(binary, ".."), { recursive: true });
  await writeFile(binary, "old");
  let running = true;
  const local = await desktop("test", apps, async command => command === "ps" ?
    (running ? "  42 " + binary : "42 /other/easy-debug") : "dev.easydebug.desktop");
  await local.lock();
  await assert.rejects(local.lock(), { code: "EEXIST" });
  const other = await desktop("other", apps, async () => "dev.easydebug.desktop");
  await assert.rejects(other.unlock(), /保留其他更新/);
  await local.unlock();
  await assert.rejects(local.install(), /退出/);
  running = false;
  await mkdir(join(local.backup, ".."), { recursive: true });
  await assert.rejects(local.install(), { code: "ENOENT" });
  assert.equal(await readFile(binary, "utf8"), "old");
  await writeFile(binary, "another");
  await assert.rejects(local.install(), /已被其他进程更改/);
});

test("cancellation during staging releases the locks before touching either installation", async () => {
  const controller = new AbortController();
  const f = fixture();
  f.local.build = async () => controller.abort(new Error("cancelled"));
  await assert.rejects(update({ ...f, signal: controller.signal }), /cancelled/);
  assert.deepEqual(f.calls.slice(-2), ["finish", "unlock"]);
  assert(!f.calls.includes("stage"));
});

test("once the file switch starts, finish verifying the handover even on interrupt", async () => {
  const controller = new AbortController();
  const f = fixture();
  f.local.install = async () => controller.abort();
  assert.equal((await update({ ...f, signal: controller.signal })).bridge.pid, 31);
  assert.deepEqual(f.calls.slice(-4), ["activate", "launch", "finish", "unlock"]);
});

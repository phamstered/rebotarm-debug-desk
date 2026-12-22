import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectRoot } from "./generate-bridge-build-id.mjs";
import { installMacApp } from "./install-macos-app.mjs";

const deployRoot = "Contents/Resources/bridge-deploy";
const script = "scripts/deploy-bridge.mjs";
const pkg = "bridge/easy_debug_bridge";

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), "robot-console-install-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const applications = join(root, "Applications");
  const source = join(root, "Robot Console.app");
  const installed = join(applications, "Robot Console.app");
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, "version"), "old");
  return { source, applications, installed };
}

async function stageBundle(source) {
  const root = join(source, deployRoot);
  for (const path of [script, pkg]) {
    await cp(join(projectRoot, path), join(root, path), { recursive: true });
  }
  await writeFile(join(source, "version"), "new");
  return root;
}

test("installs a release bundle and replaces an existing app", async (context) => {
  const { source, applications, installed } = await fixture(context);
  await stageBundle(source);
  assert.equal(await installMacApp(source, applications), installed);
  assert.equal(await readFile(join(installed, "version"), "utf8"), "new");
  const deploy = await realpath(join(installed, deployRoot, script));
  const help = execFileSync(process.execPath, [deploy, "--help"], {
    cwd: applications,
    encoding: "utf8",
    env: {},
  });
  assert.match(help, /Usage: node scripts\/deploy-bridge\.mjs/);
});

test("missing release bundle leaves the installed app untouched", async (context) => {
  const { source, applications, installed } = await fixture(context);
  await assert.rejects(installMacApp(source, applications), { code: "ENOENT" });
  assert.equal(await readFile(join(installed, "version"), "utf8"), "old");
});

for (const [name, path, failure, missing = { code: "ENOENT" }] of [
  ["deployment script", script, /deploy-bridge\.mjs does not match/],
  ["Bridge sources", join(pkg, "CMakeLists.txt"), /Bridge build id mismatch/, /Bridge build id mismatch/],
  ["generated header", join(pkg, "include/easy_debug_bridge/bridge_build_id.hpp"),
    /bridge_build_id\.hpp does not match/],
]) {
  test(`missing or stale ${name} leaves the installed app untouched`, async (context) => {
    const { source, applications, installed } = await fixture(context);
    const file = join(await stageBundle(source), path);
    await rm(file);
    await assert.rejects(installMacApp(source, applications), missing);
    await writeFile(file, "stale");
    await assert.rejects(installMacApp(source, applications), failure);
    assert.equal(await readFile(join(installed, "version"), "utf8"), "old");
    assert.deepEqual(await readdir(applications), ["Robot Console.app"]);
  });
}

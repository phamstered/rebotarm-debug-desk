import { cp, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertBridgeBuildIdFresh,
  generateBridgeBuildId,
  projectRoot,
  readBridgeBuildId,
} from "./generate-bridge-build-id.mjs";

const appName = "Robot Console.app";
const builtApp = join(projectRoot, "src-tauri", "target", "release", "bundle", "macos", appName);

async function verifyBridgeResources(app) {
  const root = join(app, "Contents", "Resources", "bridge-deploy");
  const script = "scripts/deploy-bridge.mjs";
  const bundled = await readFile(join(root, script));
  if (!bundled.equals(await readFile(join(projectRoot, script)))) {
    throw new Error(`Bundled ${script} does not match this release`);
  }

  const expected = await generateBridgeBuildId({ write: false });
  await assertBridgeBuildIdFresh(expected);
  const pkg = join(root, "bridge", "easy_debug_bridge");
  const actual = await readBridgeBuildId(pkg);
  if (actual !== expected.buildId) {
    throw new Error(`Bundled Bridge build id mismatch: expected ${expected.buildId}, got ${actual}`);
  }
  // The generated header itself is excluded from the source hash.
  const header = join(pkg, "include", "easy_debug_bridge", "bridge_build_id.hpp");
  if (await readFile(header, "utf8") !== expected.header) {
    throw new Error("Bundled bridge_build_id.hpp does not match this release");
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function installMacApp(source = builtApp, applicationsDir = "/Applications") {
  if (basename(source) !== appName) throw new Error(`Unexpected app bundle: ${source}`);
  if (!(await stat(source)).isDirectory()) throw new Error(`Not an app bundle: ${source}`);
  if (!(await stat(applicationsDir)).isDirectory()) {
    throw new Error(`Applications directory does not exist: ${applicationsDir}`);
  }

  const installation = join(applicationsDir, appName);
  const stagingDir = await mkdtemp(join(applicationsDir, ".robot-console-install-"));
  const stagedApp = join(stagingDir, appName);
  const previousApp = join(stagingDir, "previous.app");
  let previousMoved = false;
  let installed = false;
  let preserveStaging = false;

  try {
    await cp(source, stagedApp, { recursive: true, preserveTimestamps: true });
    await verifyBridgeResources(stagedApp);
    if (await exists(installation)) {
      await rename(installation, previousApp);
      previousMoved = true;
    }
    await rename(stagedApp, installation);
    installed = true;
    return installation;
  } catch (error) {
    if (previousMoved && !installed) {
      try {
        await rename(previousApp, installation);
        previousMoved = false;
      } catch (rollbackError) {
        preserveStaging = true;
        throw new AggregateError(
          [error, rollbackError],
          `Installation and rollback failed; previous app remains at ${previousApp}`,
        );
      }
    }
    throw error;
  } finally {
    if (!preserveStaging) await rm(stagingDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.platform !== "darwin") {
    console.error("install:mac can only run on macOS");
    process.exitCode = 1;
  } else {
    try {
      const installed = await installMacApp();
      console.log(`Installed ${installed}`);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
}

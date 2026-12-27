import { DefaultArtifactClient } from "@actions/artifact";
import * as core from "@actions/core";
import * as tc from "@actions/tool-cache";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assetName, logBlock, parsePort, parsePublishLogs, parseVersion, startServer, stopServer, verifyChecksum } from "./lib.js";

const REPO = "mokksy/mokksy";

async function latestVersion(token) {
  const headers = { accept: "application/vnd.github+json", ...(token && { authorization: `Bearer ${token}` }) };
  const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers });
  if (!response.ok) throw new Error(`Cannot find the latest mokksy release: HTTP ${response.status}`);
  return (await response.json()).tag_name;
}

async function install(version) {
  const asset = assetName(version, process.platform, process.arch);
  const cached = tc.find("mokksy", version, process.arch);
  if (cached) return cached;
  const url = `https://github.com/${REPO}/releases/download/${version}/${asset}`;
  const archive = await tc.downloadTool(url);
  await verifyChecksum(archive, await readFile(await tc.downloadTool(`${url}.sha256`), "utf8"));
  // PowerShell's Expand-Archive insists on the .zip extension, which downloadTool does not add
  let extracted;
  if (asset.endsWith(".zip")) {
    await rename(archive, `${archive}.zip`);
    extracted = await tc.extractZip(`${archive}.zip`);
  } else {
    extracted = await tc.extractTar(archive);
  }
  return tc.cacheDir(extracted, "mokksy", version, process.arch);
}

async function uploadLog(logFile) {
  // names must be unique in a run, and every matrix leg has the same job id
  const name = `mokksy-log-${process.env.GITHUB_JOB}-${process.env.GITHUB_RUN_ATTEMPT}-${randomUUID().slice(0, 8)}`;
  try {
    await new DefaultArtifactClient().uploadArtifact(name, [logFile], dirname(logFile));
  } catch (error) {
    core.warning(`Could not upload the server log: ${error.message}`);
  }
}

async function main() {
  const requested = core.getInput("version") || "latest";
  const version = parseVersion(requested === "latest" ? await latestVersion(core.getInput("token")) : requested);
  const directory = await install(version);
  const bin = join(directory, process.platform === "win32" ? "mokksy.exe" : "mokksy");
  if (process.platform !== "win32") await chmod(bin, 0o755);
  core.addPath(directory);
  core.exportVariable("MOKKSY_BIN", bin);
  core.info(`Installed mokksy ${version}`);

  if (!core.getBooleanInput("start-server")) return;
  const port = parsePort(core.getInput("port") || "0");
  const timeout = Number(core.getInput("startup-timeout") || "30");
  if (!(timeout > 0)) throw new Error("startup-timeout must be a positive number of seconds");
  const publishLogs = parsePublishLogs(core.getInput("publish-logs") || "on-failure");
  const logFile = join(await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "mokksy-")), "server.log");
  core.saveState("logFile", logFile);
  let server;
  try {
    server = await startServer({
      bin,
      port,
      stubs: core.getInput("stubs"),
      logFile,
      timeoutMs: timeout * 1000,
      onSpawn: (pid) => core.saveState("pid", pid),
    });
  } catch (error) {
    // already killed; the OS may give its pid to another process before the post step
    core.saveState("pid", "");
    // the post step stays quiet if the workflow ignores this failure
    if (publishLogs !== "never") process.stdout.write(logBlock(await readFile(logFile, "utf8").catch(() => "")));
    throw error;
  }
  core.exportVariable("MOKKSY_PORT", server.port);
  core.setOutput("port", server.port);
  core.info(`mokksy is listening on port ${server.port}`);
}

if (core.getState("isPost")) {
  stopServer({
    pid: Number(core.getState("pid")),
    logFile: core.getState("logFile"),
    publishLogs: core.getInput("publish-logs") || "on-failure",
    jobStatus: core.getInput("job-status"),
    upload: uploadLog,
  }).catch((error) => core.warning(error.message));
} else {
  core.saveState("isPost", "true");
  main().catch((error) => core.setFailed(error.message));
}

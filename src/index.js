import { DefaultArtifactClient } from "@actions/artifact";
import * as core from "@actions/core";
import * as tc from "@actions/tool-cache";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assetName, parsePort, parsePublishLogs, parseStartupTimeout, parseVersion, processIdentity, startServer, stopServer, verifyChecksum } from "./lib.js";

const REPO = "mokksy/mokksy";

async function latestVersion(token) {
  const headers = { accept: "application/vnd.github+json", ...(token && { authorization: `Bearer ${token}` }) };
  const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers });
  if (!response.ok) throw new Error(`Cannot find the latest mokksy release: HTTP ${response.status}`);
  return (await response.json()).tag_name;
}

// (ACT-4) Reuse cached releases and cache verified downloads.
async function install(version) {
  const asset = assetName(version, process.platform, process.arch);
  // The tool cache strips SemVer build metadata from its version key.
  const [cacheVersion, metadata] = version.split("+");
  const tool = metadata ? `mokksy+${metadata}` : "mokksy";
  const cached = tc.find(tool, cacheVersion, process.arch);
  if (cached) return { directory: cached, source: "from tool cache" };
  const url = `https://github.com/${REPO}/releases/download/${encodeURIComponent(version)}/${encodeURIComponent(asset)}`;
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
  return { directory: await tc.cacheDir(extracted, tool, cacheVersion, process.arch), source: "downloaded" };
}

async function uploadLog(logFile) {
  const { GITHUB_JOB, RUNNER_OS, RUNNER_ARCH, GITHUB_RUN_ATTEMPT } = process.env;
  // the random part keeps names unique when a job uses the action more than once
  const name = `mokksy-log-${GITHUB_JOB}-${RUNNER_OS}-${RUNNER_ARCH}-${GITHUB_RUN_ATTEMPT}-${randomUUID().slice(0, 8)}`;
  let failure;
  // the artifact library is chatty
  core.startGroup("📤 Uploading server log");
  try {
    await new DefaultArtifactClient().uploadArtifact(name, [logFile], dirname(logFile));
  } catch (error) {
    failure = error;
  }
  core.endGroup();
  if (failure) core.warning(`⚠️ Could not upload the server log: ${failure.message}`);
  else core.info(`📎 Server log saved as artifact ${name} (see the run summary)`);
}

async function main() {
  const requested = core.getInput("version") || "latest";
  const version = parseVersion(requested === "latest" ? await latestVersion(core.getInput("token")) : requested);
  if (requested === "latest") core.info(`The latest release is ${version}`);
  const { directory, source } = await install(version);
  const bin = join(directory, process.platform === "win32" ? "mokksy.exe" : "mokksy");
  if (process.platform !== "win32") await chmod(bin, 0o755);
  // (ACT-4) Expose the installed binary to subsequent steps.
  core.addPath(directory);
  core.exportVariable("MOKKSY_BIN", bin);
  core.info(`✅ mokksy ${version} ready (${source})`);

  // (ACT-5) Start the server only when requested.
  if (!core.getBooleanInput("start-server")) return;
  const port = parsePort(core.getInput("port") || "0");
  const timeoutMs = parseStartupTimeout(core.getInput("startup-timeout") || "30");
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
      timeoutMs,
      includeLogInError: publishLogs !== "never",
      onSpawn: (pid) => {
        core.saveState("pid", pid);
        core.saveState("identity", processIdentity(pid));
      },
    });
  } catch (error) {
    // already killed; the OS may give its pid to another process before the post step
    core.saveState("pid", "");
    throw error;
  }
  core.exportVariable("MOKKSY_PORT", server.port);
  core.setOutput("port", server.port);
  core.info(`🚀 Mokksy is listening on http://127.0.0.1:${server.port} (MOKKSY_PORT=${server.port})`);
}

if (core.getState("isPost")) {
  stopServer({
    pid: Number(core.getState("pid")),
    identity: core.getState("identity"),
    logFile: core.getState("logFile"),
    publishLogs: core.getInput("publish-logs") || "on-failure",
    jobStatus: core.getInput("job-status"),
    upload: uploadLog,
  }).catch((error) => core.warning(error.message));
} else {
  core.saveState("isPost", "true");
  main().catch((error) => core.setFailed(`❌ ${error.message}`));
}

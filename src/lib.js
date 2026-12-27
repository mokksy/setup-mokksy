import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const PLATFORMS = {
  "linux-x64": "linux-x86_64.tar.gz",
  "linux-arm64": "linux-aarch64.tar.gz",
  "darwin-arm64": "macos-aarch64.tar.gz",
  "win32-x64": "windows-x86_64.zip",
};

export function assetName(version, platform, arch) {
  const suffix = PLATFORMS[`${platform}-${arch}`];
  if (!suffix) throw new Error(`There is no mokksy binary for ${platform}-${arch}`);
  return `mokksy-${version}-${suffix}`;
}

export function parseVersion(input) {
  const version = input.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid version '${input}': use 'latest' or a full version such as 1.0.0`);
  }
  return version;
}

export function parsePort(input) {
  const port = Number(input);
  if (!/^\d+$/.test(input) || port > 65535) throw new Error(`Invalid port '${input}': use 0 to 65535`);
  return port;
}

export function parsePublishLogs(input) {
  if (!["always", "never", "on-failure"].includes(input)) {
    throw new Error(`Invalid publish-logs '${input}': use always, never or on-failure`);
  }
  return input;
}

export async function verifyChecksum(file, published) {
  const actual = createHash("sha256").update(await readFile(file)).digest("hex");
  const expected = published.trim().split(/\s+/)[0].toLowerCase();
  if (actual !== expected) throw new Error(`Bad checksum for the download: expected ${expected}, got ${actual}`);
}

export function listeningPort(log) {
  const match = log.match(/^MOKKSY_LISTENING http:\/\/\S+:(\d+)\r?\n/m);
  return match ? Number(match[1]) : null;
}

function readLog(logFile) {
  try {
    return readFileSync(logFile, "utf8");
  } catch {
    return "";
  }
}

/** The log may hold request content, which must not run as workflow commands. */
export function logBlock(log, token = randomUUID().replaceAll("-", "")) {
  const end = log.endsWith("\n") ? "" : "\n";
  return `::group::Mokksy server log\n::stop-commands::${token}\n${log}${end}::${token}::\n::endgroup::\n`;
}

function kill(pid) {
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

export async function stopServer({ pid, logFile, publishLogs, jobStatus, write = (s) => process.stdout.write(s), upload }) {
  if (pid) kill(pid);
  if (!logFile || publishLogs === "never" || (publishLogs !== "always" && jobStatus === "success")) return;
  write(logBlock(readLog(logFile)));
  await upload?.(logFile);
}

async function healthy(port, timeoutMs) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__mokksy/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Starts a server that outlives this process and resolves once it is healthy. */
export async function startServer({ bin, port, stubs, logFile, timeoutMs, onSpawn }) {
  const args = ["--port", String(port), ...(stubs ? ["--config", stubs] : [])];
  const log = openSync(logFile, "w");
  const child = spawn(bin, args, { detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  let failure;
  child.once("error", (e) => (failure = e));
  child.once("exit", (code) => (failure ??= new Error(`mokksy exited before it was ready (code ${code})`)));
  child.unref();
  if (child.pid) onSpawn?.(child.pid);

  const deadline = Date.now() + timeoutMs;
  while (!failure && Date.now() < deadline) {
    const actual = listeningPort(readLog(logFile));
    // a healthy answer from another process on a taken port does not count once ours has exited
    if (actual !== null && (await healthy(actual, deadline - Date.now())) && !failure) {
      return { port: actual, logFile };
    }
    await sleep(100);
  }
  if (child.pid) kill(child.pid);
  throw failure ?? new Error(`mokksy was not healthy within ${timeoutMs / 1000}s`);
}

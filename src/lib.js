import { execFileSync, spawn } from "node:child_process";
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
  const identifier = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
  const semver = new RegExp(`^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(${identifier}))?(?:\\+${identifier})?$`);
  const match = semver.exec(version);
  if (!match || match[1]?.split(".").some((id) => /^0\d+$/.test(id))) {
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

export function parseStartupTimeout(input) {
  const ms = Math.ceil(Number(input) * 1000);
  if (!Number.isFinite(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new Error("startup-timeout must be a positive number of seconds up to 2147483.647");
  }
  return ms;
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
  return `::group::📋 Mokksy server log\n::stop-commands::${token}\n${log}${end}::${token}::\n::endgroup::\n`;
}

function kill(pid) {
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/** The process start time, which tells the server apart from a later process with the same pid. */
export function processIdentity(pid) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // the fields follow the process name, which may itself hold spaces
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    }
    const [command, args] = process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${Number(pid)}).StartTime.ToFileTimeUtc()`]]
      : ["ps", ["-o", "lstart=", "-p", String(pid)]];
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function terminate(pid, identity) {
  if (identity) {
    const current = processIdentity(pid);
    if (current !== identity) return !current && alive(pid) ? "unconfirmed" : "gone";
  }
  if (!alive(pid)) return "gone";
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(pid, signal);
    } catch {
      // alive() below tells whether it matters
    }
    for (let i = 0; i < 20; i++) {
      if (!alive(pid)) return "stopped";
      await sleep(100);
    }
  }
  return "unconfirmed";
}

export async function stopServer({ pid, identity, logFile, publishLogs, jobStatus, write = (s) => process.stdout.write(s), upload }) {
  if (pid) {
    const messages = {
      stopped: "🛑 Mokksy server stopped",
      gone: "Mokksy server had already exited",
      unconfirmed: `::warning::⚠️ Could not confirm that the Mokksy server (pid ${pid}) stopped`,
    };
    write(`${messages[await terminate(pid, identity)]}\n`);
  }
  if (!logFile) return;
  if (publishLogs === "never" || (publishLogs !== "always" && jobStatus === "success")) {
    const why = publishLogs === "never" ? "" : ", the job succeeded";
    write(`Server log not published (publish-logs: ${publishLogs}${why})\n`);
    return;
  }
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
export async function startServer({ bin, port, stubs, logFile, timeoutMs, includeLogInError = true, onSpawn }) {
  const args = ["--port", String(port), ...(stubs ? ["--config", stubs] : [])];
  const log = openSync(logFile, "w");
  const child = spawn(bin, args, { detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  let failure;
  child.once("error", (e) => (failure = e));
  child.once("exit", (code, signal) => (failure ??= new Error(code === null ? `killed by ${signal}` : `exited with code ${code}`)));
  child.unref();
  if (child.pid) onSpawn?.(child.pid);

  const deadline = Date.now() + timeoutMs;
  while (!failure && Date.now() < deadline) {
    const actual = listeningPort(readLog(logFile));
    // a healthy answer from another process on a taken port does not count once ours has exited
    if (actual !== null && (await healthy(actual, deadline - Date.now())) && !failure) {
      return { port: actual, logFile };
    }
    await sleep(Math.max(0, Math.min(100, deadline - Date.now())));
  }
  if (child.pid) kill(child.pid);
  const what = failure?.message ?? `not healthy within ${timeoutMs / 1000}s`;
  const reason = includeLogInError
    ? readLog(logFile).split(/\r?\n/).filter((line) => line && !line.startsWith("MOKKSY_LISTENING ")).at(-1)
    : undefined;
  throw new Error(`Mokksy did not start: ${what}${reason ? `: ${reason.slice(0, 500)}` : ""}`);
}

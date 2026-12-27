import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assetName, listeningPort, logBlock, parsePort, parsePublishLogs, parseVersion, startServer, stopServer, verifyChecksum } from "../src/lib.js";

const dir = mkdtempSync(join(tmpdir(), "setup-mokksy-"));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
let n = 0;

// a node script standing in for the mokksy binary
function fake(body) {
  const path = join(dir, `fake-${n++}.cjs`);
  writeFileSync(path, `#!${process.execPath}\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

const server = (status) => fake(`
const s = require("node:http").createServer((q, r) => { r.statusCode = q.url === "/__mokksy/health" ? ${status} : 404; r.end("ok"); });
s.listen(0, "127.0.0.1", () => console.log("MOKKSY_LISTENING http://127.0.0.1:" + s.address().port));
`);

const start = (bin, extra = {}) => startServer({ bin, port: 0, logFile: join(dir, `log-${n++}`), timeoutMs: 5000, ...extra });

test("picks the archive of every released platform", () => {
  // [ACT-1]
  assert.equal(assetName("1.2.3", "linux", "x64"), "mokksy-1.2.3-linux-x86_64.tar.gz");
  assert.equal(assetName("1.2.3", "linux", "arm64"), "mokksy-1.2.3-linux-aarch64.tar.gz");
  assert.equal(assetName("1.2.3", "darwin", "arm64"), "mokksy-1.2.3-macos-aarch64.tar.gz");
  assert.equal(assetName("1.2.3", "win32", "x64"), "mokksy-1.2.3-windows-x86_64.zip");
  for (const [os, arch] of [["darwin", "x64"], ["win32", "arm64"], ["freebsd", "x64"]]) {
    assert.throws(() => assetName("1.2.3", os, arch), /no mokksy binary/);
  }
});

test("accepts full versions only", () => {
  // [ACT-2]
  assert.equal(parseVersion("v1.0.0-alpha.2"), "1.0.0-alpha.2");
  assert.equal(parseVersion("1.0.0"), "1.0.0");
  for (const bad of ["", "1", "1.0", "1.0.x", "1.0.0/../x"]) assert.throws(() => parseVersion(bad), /version/);
});

test("rejects a checksum mismatch", async () => {
  // [ACT-3]
  const file = join(dir, "archive");
  writeFileSync(file, "content");
  const sha = createHash("sha256").update("content").digest("hex");
  await verifyChecksum(file, `${sha}  archive\n`);
  await assert.rejects(verifyChecksum(file, `${"0".repeat(64)}  archive\n`), /checksum/);
});

test("validates the port", () => {
  // [ACT-6]
  assert.equal(parsePort("0"), 0);
  assert.equal(parsePort("65535"), 65535);
  for (const bad of ["", "-1", "65536", "1.5", "abc"]) assert.throws(() => parsePort(bad), /port/);
});

test("reads the port only from a complete listening line", () => {
  // [ACT-7]
  assert.equal(listeningPort("noise\nMOKKSY_LISTENING http://127.0.0.1:5123\r\n"), 5123);
  assert.equal(listeningPort("MOKKSY_LISTENING http://127.0.0.1:51"), null);
  assert.equal(listeningPort(""), null);
});

test("returns the port of a healthy server and stops it", { skip: process.platform === "win32" }, async () => {
  // [ACT-7, ACT-8, ACT-9]
  let pid;
  const started = await start(server(200), { onSpawn: (p) => (pid = p) });
  assert.ok(started.port > 0);
  let out = "";
  await stopServer({ pid, logFile: started.logFile, publishLogs: "on-failure", jobStatus: "success", write: (s) => (out += s) });
  assert.equal(out, "");
  await until(() => !alive(pid));
  assert.equal(alive(pid), false);
});

test("fails and kills a server that never gets healthy", { skip: process.platform === "win32" }, async () => {
  // [ACT-8]
  let pid;
  await assert.rejects(start(server(503), { timeoutMs: 1000, onSpawn: (p) => (pid = p) }), /not healthy within 1s/);
  await until(() => !alive(pid));
  assert.equal(alive(pid), false);
});

test("fails at once when the server exits", { skip: process.platform === "win32" }, async () => {
  // [ACT-8]
  await assert.rejects(start(fake(`console.error("bad stubs"); process.exit(1)`)), /exited before/);
  await assert.rejects(start(join(dir, "missing")), /ENOENT/);
});

test("accepts the three publish-logs values only", () => {
  // [ACT-9]
  for (const mode of ["always", "never", "on-failure"]) assert.equal(parsePublishLogs(mode), mode);
  assert.throws(() => parsePublishLogs("failure"), /publish-logs/);
});

test("publishes the log according to publish-logs and the job status", async () => {
  // [ACT-9]
  const logFile = join(dir, "server.log");
  writeFileSync(logFile, "line\n");
  const cases = [
    ["on-failure", "success", false],
    ["on-failure", "failure", true],
    ["on-failure", "cancelled", true],
    ["always", "success", true],
    ["never", "failure", false],
  ];
  for (const [publishLogs, jobStatus, published] of cases) {
    let out = "";
    const uploaded = [];
    await stopServer({ logFile, publishLogs, jobStatus, write: (s) => (out += s), upload: async (f) => uploaded.push(f) });
    assert.equal(out !== "", published, `${publishLogs}/${jobStatus}`);
    assert.deepEqual(uploaded, published ? [logFile] : [], `${publishLogs}/${jobStatus}`);
  }
});

test("prints the log with workflow commands disabled", async () => {
  // [ACT-10]
  const logFile = join(dir, "failed.log");
  writeFileSync(logFile, "::add-mask::x");
  let out = "";
  await stopServer({ logFile, publishLogs: "always", jobStatus: "success", write: (s) => (out += s) });
  const token = out.match(/::stop-commands::(\w+)\n/)[1];
  assert.ok(out.includes(`::add-mask::x\n::${token}::\n`));
  assert.equal(out, logBlock("::add-mask::x", token));
});

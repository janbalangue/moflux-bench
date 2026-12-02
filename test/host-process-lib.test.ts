import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  assertHostPortFree,
  childOutputTail,
  describeChildExit,
  fetchTextFresh,
  fetchWithTimeout,
  hostChildren,
  isHostPortFree,
  killChildTree,
  launchCommand,
  launchNode,
  probeHttp,
  sleep,
  stopHostChildren,
  stopHostChildrenSync,
  terminateHostChild,
  waitFor,
  waitForChildOutput,
} from "../demo/host-process-lib.ts";
import type { HostChild } from "../demo/host-process-lib.ts";

const node = process.execPath;
const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-host-"));
after(async () => {
  await stopHostChildren();
  rmSync(temp, { recursive: true, force: true });
});

/** Resolves once the child's output has closed. */
const closed = (child: HostChild) => new Promise<void>((resolve) => { if (child.hostClosed) resolve(); else child.once("close", () => resolve()); });
/** Starts a child that runs `script` with `node -e`. */
const launch = (label: string, script: string, options = {}) => launchCommand(label, node, ["-e", script], options);

describe("describeChildExit and childOutputTail", () => {
  test("a child that has not ended has no exit to describe", () => {
    for (const child of [null, undefined, {}, { exitCode: null, signalCode: null }, { exitCode: undefined, signalCode: undefined }]) {
      assert.equal(describeChildExit(child), null);
    }
  });

  test("a signal is reported before an exit code", () => {
    assert.equal(describeChildExit({ exitCode: 0 }), "exit code 0");
    assert.equal(describeChildExit({ exitCode: 3, signalCode: null }), "exit code 3");
    assert.equal(describeChildExit({ exitCode: null, signalCode: "SIGKILL" }), "killed by signal SIGKILL");
    assert.equal(describeChildExit({ exitCode: 1, signalCode: "SIGTERM" }), "killed by signal SIGTERM");
  });

  test("silence is reported as silence, and a long tail is cut to its end", () => {
    assert.equal(childOutputTail(null), "");
    assert.equal(childOutputTail(undefined), "");
    for (const child of [{}, { recentOutput: [] }, { recentOutput: null }]) assert.equal(childOutputTail(child), "; the process wrote nothing to stdout or stderr");
    assert.equal(childOutputTail({ recentOutput: ["stdout: a", "stderr: b"] }), "; last output: stdout: a | stderr: b");
    const long = childOutputTail({ recentOutput: Array.from({ length: 300 }, (_, i) => `stdout: line ${i} ${"x".repeat(20)}`) });
    assert.equal(long.length, "; last output: ".length + 2000);
    assert.ok(long.endsWith(`stdout: line 299 ${"x".repeat(20)}`));
  });
});

describe("launching and supervising a child", { skip: process.platform === "win32" }, () => {
  test("records what the child writes, redacted, and keeps it in a log file", async (t) => {
    const echoed = t.mock.method(process.stderr, "write", () => true);
    const logFile = path.join(temp, "logs", "child.log");
    // One write per stream at a time, 150 ms apart, so the two pipes arrive in a known order.
    const child = launch("fixture",
      "process.stdout.write('first secret-token line\\nsecond line\\n' + Array.from({ length: 14 }, (_, i) => 'row ' + i).join('\\n') + '\\n'); " +
      "setTimeout(() => { process.stderr.write('warning: secret-token\\n'); setTimeout(() => console.log('ready on port 1'), 150); }, 150)",
      { logFile, redactions: ["secret-token", "", null], cwd: temp });

    assert.deepEqual(
      [child.label, child.hostProcessGroup === child.pid, child.hostClosed, child.outputLogFile, child.outputLogError, child.outputRedactions, hostChildren.has(child)],
      ["fixture", true, false, logFile, null, ["secret-token"], true],
    );
    assert.deepEqual(await waitForChildOutput(child, "ready on port"), { marker: "ready on port", line: "stdout: ready on port 1" });
    await closed(child);

    // Only the last twelve lines are kept for error messages.
    const rows = Array.from({ length: 10 }, (_, i) => `stdout: row ${i + 4}`);
    assert.deepEqual(child.recentOutput, [...rows, "stderr: warning: [REDACTED]", "stdout: ready on port 1"]);
    assert.equal(childOutputTail(child), `; last output: ${[...rows, "stderr: warning: [REDACTED]", "stdout: ready on port 1"].join(" | ")}`);
    assert.deepEqual([child.hostClosed, describeChildExit(child), hostChildren.has(child), child.hostProcessGroup], [true, "exit code 0", false, null]);
    assert.equal(readFileSync(logFile, "utf8").replace(/# startedAt: \S+/, "# startedAt: <time>"), [
      "# fixture", `# command: ${node}`, "# startedAt: <time>",
      "stdout: first [REDACTED] line", "second line", ...Array.from({ length: 14 }, (_, i) => `row ${i}`),
      "stderr: warning: [REDACTED]", "stdout: ready on port 1", "",
    ].join("\n"));
    assert.deepEqual(echoed.mock.calls.map((call) => call.arguments[0]), ["\u001b[31m[fixture] warning: [REDACTED]\n\u001b[0m"]);

    // The marker is still found after the child has exited; a marker that never came is an early exit.
    assert.equal((await waitForChildOutput(child, "ready on port")).line, "stdout: ready on port 1");
    await assert.rejects(waitForChildOutput(child, "never printed", { label: "fixture two" }), {
      message: `fixture two process exited before readiness (exit code 0)${childOutputTail(child)}`,
    });
  });

  test("a log file that cannot be written is noted on the child and does not stop it", async () => {
    const logDir = path.join(temp, "vanishing");
    const child = launch("unlogged", "setTimeout(() => console.log('late line'), 200)", { logFile: path.join(logDir, "child.log") });
    rmSync(logDir, { recursive: true });
    await closed(child);
    assert.deepEqual(child.recentOutput, ["stdout: late line"]);
    assert.match(String(child.outputLogError), /^ENOENT: no such file or directory/);
  });

  test("waiting for a marker times out with what the child said, and stops the child on request", async () => {
    const quiet = launch("quiet", "setTimeout(() => {}, 5000)");
    await assert.rejects(waitForChildOutput(quiet, "ready", { timeoutMs: 120, pollMs: 20 }),
      { message: /^timed out waiting for quiet readiness marker after \d+ms; expected output containing "ready"; the process wrote nothing to stdout or stderr$/ });
    await assert.rejects(waitForChildOutput(quiet, ""), { message: "quiet readiness marker must be a non-empty string" });
    await assert.rejects(waitForChildOutput(null, "x"), { message: "child process child process is required" });
    await assert.rejects(waitForChildOutput(undefined, "x", { label: "named" }), { message: "named child process is required" });

    await terminateHostChild(quiet);
    assert.deepEqual([describeChildExit(quiet), hostChildren.has(quiet), quiet.hostProcessGroup], ["killed by signal SIGTERM", false, null]);
    // Stopping nothing, or a child that is already gone, is not an error.
    await terminateHostChild(null);
    await terminateHostChild(quiet);
  });

  test("a child that ignores SIGTERM is killed after the grace period", async () => {
    const stubborn = launch("stubborn", "process.on('SIGTERM', () => {}); console.log('armed'); setInterval(() => {}, 1000)");
    await waitForChildOutput(stubborn, "armed");
    await terminateHostChild(stubborn, 150);
    await closed(stubborn);
    assert.deepEqual([describeChildExit(stubborn), hostChildren.has(stubborn)], ["killed by signal SIGKILL", false]);
  });

  test("a child that has exited but has not been collected yet is stopped without an error", async () => {
    // `true` exits at once. Blocking this thread keeps Node from collecting it,
    // which is the state a probe can find a child in between its exit and the
    // next turn of the event loop. macOS answers EPERM for such a group.
    const exited = launchCommand("exited", "true", []);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    await terminateHostChild(exited);
    assert.deepEqual([describeChildExit(exited), hostChildren.has(exited), exited.hostProcessGroup], ["exit code 0", false, null]);
  });

  test("a group the kernel will not signal counts as gone, and any other probe failure is raised", async (t) => {
    const probes: unknown[][] = [];
    let code = "EPERM";
    t.mock.method(process, "kill", (pid: number, signal?: string | number): true => {
      probes.push([pid, signal]);
      throw Object.assign(new Error(`kill ${code}`), { code });
    });
    // No such process is started: only the probe's answer is under test.
    const ended = (): HostChild => ({
      label: "ended", pid: 4_000_000, hostProcessGroup: 4_000_000, hostClosed: true, exitCode: 0, signalCode: null,
      stdout: { destroy() {} }, stderr: { destroy() {} }, kill: () => true,
    }) as unknown as HostChild;

    const unsignalable = ended();
    await terminateHostChild(unsignalable);
    assert.deepEqual([probes, unsignalable.hostProcessGroup], [[[-4_000_000, 0]], null]);

    code = "EINVAL";
    const refused = ended();
    await assert.rejects(terminateHostChild(refused), { message: "kill EINVAL", code: "EINVAL" });
    assert.equal(refused.hostProcessGroup, 4_000_000);
  });

  test("stopHostChildren stops every child that is still running", async () => {
    const first = launch("sleeper", "setInterval(() => {}, 1000)");
    const second = launch("sleeper two", "setInterval(() => {}, 1000)");
    assert.ok(hostChildren.has(first) && hostChildren.has(second));
    await stopHostChildren();
    assert.deepEqual([hostChildren.size, describeChildExit(first), describeChildExit(second)], [0, "killed by signal SIGTERM", "killed by signal SIGTERM"]);
  });

  test("stopHostChildrenSync signals without waiting, and killChildTree ignores what is not a process", async () => {
    const sleeper = launch("sleeper", "setInterval(() => {}, 1000)");
    stopHostChildrenSync();
    await closed(sleeper);
    assert.equal(describeChildExit(sleeper), "killed by signal SIGTERM");
    killChildTree(null);
    killChildTree(undefined);
    killChildTree(sleeper, "SIGKILL");
  });

  test("launchNode runs a script from the repository root", async () => {
    const catalog = launchNode("catalog", "scripts/evidence-catalog.ts", ["--check"]);
    const { line } = await waitForChildOutput(catalog, "PASS", { timeoutMs: 20_000 });
    assert.match(line, /^stdout: PASS evidence catalog \(\d+ published summaries\)$/);
    await closed(catalog);
    assert.equal(describeChildExit(catalog), "exit code 0");
  });
});

describe("HTTP probes and ports", () => {
  const seen: { url: string | undefined; connection: string | undefined; custom: string | string[] | undefined }[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, connection: request.headers.connection, custom: request.headers["x-custom"] });
    if (request.url === "/slow") return;
    response.writeHead(request.url === "/teapot" ? 418 : 200, { "content-type": "text/plain" });
    response.end(`hello ${request.url}`);
  });
  let base = "";
  let port = 0;
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    port = address.port;
    base = `http://127.0.0.1:${port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test("probeHttp reports the status on a connection of its own", async () => {
    assert.deepEqual(await probeHttp(`${base}/ok`), { status: 200 });
    assert.deepEqual(await probeHttp(new URL(`${base}/teapot`)), { status: 418 });
    assert.equal(seen[seen.length - 1].connection, "close");
    await assert.rejects(probeHttp(`${base}/slow`, 80), { message: "HTTP probe timed out after 80ms" });
  });

  test("fetchTextFresh reads the body and sends the caller's headers", async () => {
    assert.deepEqual(await fetchTextFresh(`${base}/ok`, 2000, { "x-custom": "yes" }), { status: 200, text: "hello /ok" });
    assert.deepEqual(seen[seen.length - 1], { url: "/ok", connection: "close", custom: "yes" });
    assert.deepEqual(await fetchTextFresh(`${base}/teapot`), { status: 418, text: "hello /teapot" });
    await assert.rejects(fetchTextFresh(`${base}/slow`, 80), { message: `HTTP scrape of ${base}/slow timed out after 80ms` });
  });

  test("fetchWithTimeout gives up after its timeout, or when the caller's signal aborts", async () => {
    const response = await fetchWithTimeout(`${base}/ok`);
    assert.deepEqual([response.status, await response.text()], [200, "hello /ok"]);
    await assert.rejects(fetchWithTimeout(`${base}/slow`, {}, 80), { name: "TimeoutError" });
    await assert.rejects(fetchWithTimeout(`${base}/slow`, { signal: AbortSignal.abort(new Error("stopped by caller")) }), { message: "stopped by caller" });
  });

  test("waitFor returns once the endpoint answers with a status that counts", async () => {
    assert.deepEqual(await waitFor(`${base}/ok`), { status: 200 });
    assert.deepEqual(await waitFor(`${base}/teapot`, { statuses: [418, 200] }), { status: 418 });
  });

  test("waitFor says what it last saw, and whether the process behind the endpoint was alive", async () => {
    await assert.rejects(waitFor(`${base}/teapot`, { timeoutMs: 300, label: "teapot", child: { recentOutput: ["stdout: hi"] } }),
      { message: /^timed out waiting for teapot after \d+ms; last result: HTTP 418; the process was still running; last output: stdout: hi$/ });
    await assert.rejects(waitFor(`${base}/ok`, { timeoutMs: 0 }), { message: new RegExp(`^timed out waiting for ${base}/ok after \\d+ms; last result: no response$`) });
    await assert.rejects(waitFor(`${base}/ok`, { label: "fixture", child: { exitCode: 7, recentOutput: ["stderr: boom"] } }),
      { message: "fixture process exited early (exit code 7); last output: stderr: boom" });
    await assert.rejects(waitFor(`${base}/ok`, { signal: AbortSignal.abort(new Error("stopped by caller")) }), { message: "stopped by caller" });
  });

  test("a port that is listened on is not free, and the refusal says how to find its owner", async () => {
    assert.equal(await isHostPortFree(port, "127.0.0.1"), false);
    const inUse = (label: string) => ({
      message: `${label} (TCP ${port}) is already in use, so the demo cannot start its own process there. ` +
        `Find the owner with \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` (macOS/Linux) and stop it, ` +
        "then re-run. A stale process from an interrupted run is the usual cause; " +
        "`npm run demo:down` does not remove it because it runs on the host, not in Docker.",
    });
    await assert.rejects(assertHostPortFree(port, { host: "127.0.0.1", timeoutMs: 100 }), inUse(`port ${port}`));
    await assert.rejects(assertHostPortFree(port, { host: "127.0.0.1", timeoutMs: 0, label: "simulator" }), inUse("simulator"));
    await assert.rejects(assertHostPortFree(port, { host: "127.0.0.1", signal: AbortSignal.abort(new Error("stopped by caller")) }), { message: "stopped by caller" });
  });

  test("a port nobody listens on is free", async () => {
    const spare = createTcpServer();
    await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
    const address: AddressInfo | string | null = spare.address();
    assert.ok(address !== null && typeof address === "object");
    await new Promise((resolve) => spare.close(resolve));
    assert.equal(await isHostPortFree(address.port, "127.0.0.1"), true);
    await assertHostPortFree(address.port, { host: "127.0.0.1" });
    // Waiting on it reports the connection error as the last thing seen.
    await assert.rejects(waitFor(`http://127.0.0.1:${address.port}/ready`, { timeoutMs: 100, label: "nothing" }),
      { message: /^timed out waiting for nothing after \d+ms; last result: connect ECONNREFUSED 127\.0\.0\.1:\d+$/ });
    // An address that cannot be bound for another reason is an error, not an answer.
    await assert.rejects(isHostPortFree(address.port, "not-an-address.invalid"));
  });

  test("sleep waits about as long as it is asked to", async () => {
    const started = Date.now();
    await sleep(30);
    assert.ok(Date.now() - started >= 25);
  });
});

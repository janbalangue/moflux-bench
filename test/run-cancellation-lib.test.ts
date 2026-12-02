import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { installRunCancellation, runCooperativeChild } from "../demo/run-cancellation-lib.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const interruption = (name: string) => ({ name: "Error", message: `run interrupted by ${name}`, code: "RUN_INTERRUPTED" });

describe("installRunCancellation", () => {
  test("is quiet until a signal arrives", async () => {
    const target = new EventEmitter();
    const cancellation = installRunCancellation({ target });
    assert.deepEqual(target.eventNames().sort(), ["SIGHUP", "SIGINT", "SIGTERM"]);
    assert.deepEqual([cancellation.interrupted, cancellation.signalName, cancellation.exitCode], [false, null, null]);
    assert.equal(cancellation.signal.aborted, false);
    cancellation.throwIfInterrupted();
    await cancellation.waitForOwnedChildren();
    await cancellation.sleep(5);
    cancellation.dispose();
  });

  for (const [name, exitCode] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    test(`${name} interrupts the run once and reports exit status ${exitCode}`, async () => {
      const target = new EventEmitter();
      const seen: string[] = [];
      const cancellation = installRunCancellation({ target, onInterrupt: (signal) => { seen.push(signal); } });
      const sleeping = assert.rejects(cancellation.sleep(60_000), interruption(name));

      target.emit(name);
      // A second signal changes nothing: the first one is the one that is reported.
      target.emit(name === "SIGTERM" ? "SIGINT" : "SIGTERM");

      assert.deepEqual([cancellation.interrupted, cancellation.signalName, cancellation.exitCode], [true, name, exitCode]);
      assert.throws(() => cancellation.throwIfInterrupted(), interruption(name));
      assert.deepEqual(Object.keys(cancellation.signal.reason), ["code"]);
      await sleeping;
      await assert.rejects(cancellation.sleep(1), interruption(name));
      await cancellation.waitForOwnedChildren();
      assert.deepEqual(seen, [name]);

      cancellation.dispose();
      assert.deepEqual(SIGNALS.map((signal) => target.listenerCount(signal)), [0, 0, 0]);
    });
  }

  test("a cleanup that fails is reported to whoever waits for it", async () => {
    const target = new EventEmitter();
    const cancellation = installRunCancellation({ target, onInterrupt: async () => { throw new Error("cleanup failed"); } });
    await cancellation.waitForOwnedChildren();
    target.emit("SIGINT");
    await assert.rejects(cancellation.waitForOwnedChildren(), { message: "cleanup failed" });
  });

  test("listens on the process by default and stops when disposed", () => {
    const before = SIGNALS.map((signal) => process.listenerCount(signal));
    const cancellation = installRunCancellation();
    assert.deepEqual(SIGNALS.map((signal, index) => process.listenerCount(signal) - before[index]), [1, 1, 1]);
    cancellation.dispose();
    assert.deepEqual(SIGNALS.map((signal) => process.listenerCount(signal)), before);
  });
});

describe("runCooperativeChild", () => {
  const node = process.execPath;

  test("captures the child's output and exit status", async () => {
    const result = await runCooperativeChild(node, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"], { inherit: false });
    assert.deepEqual(result, { status: 3, signal: null, stdout: "out", stderr: "err" });
  });

  test("shares this process's output by default, so it captures none", async () => {
    assert.deepEqual(await runCooperativeChild(node, ["-e", "0"]), { status: 0, signal: null, stdout: "", stderr: "" });
    assert.deepEqual(await runCooperativeChild(node, ["-e", "0"], { inherit: false, cancellation: null }), { status: 0, signal: null, stdout: "", stderr: "" });
  });

  test("passes the working directory and environment to the child", async () => {
    const result = await runCooperativeChild(node, ["-e", "process.stdout.write(process.cwd() + '|' + process.env.MOFLUX_TEST_VALUE)"], {
      inherit: false, cwd: tmpdir(), env: { ...process.env, MOFLUX_TEST_VALUE: "set" },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /\|set$/);
  });

  test("a command that cannot start rejects", async () => {
    const missing = path.join(tmpdir(), "moflux-test-no-such-command");
    await assert.rejects(runCooperativeChild(missing, [], { inherit: false }), { code: "ENOENT", message: `spawn ${missing} ENOENT` });
  });

  test("forwards the interrupting signal to a running child", async () => {
    const target = new EventEmitter();
    const cancellation = installRunCancellation({ target });
    const running = runCooperativeChild(node, ["-e", "setInterval(() => {}, 1000)"], { inherit: false, cancellation });
    target.emit("SIGINT");
    const result = await running;
    assert.deepEqual([result.status, result.signal], [null, "SIGINT"]);
    cancellation.dispose();
  });

  test("does not start a child once the run is interrupted", () => {
    const target = new EventEmitter();
    const cancellation = installRunCancellation({ target });
    target.emit("SIGTERM");
    assert.throws(() => runCooperativeChild(node, ["-e", "0"], { inherit: false, cancellation }), interruption("SIGTERM"));
    cancellation.dispose();
  });
});

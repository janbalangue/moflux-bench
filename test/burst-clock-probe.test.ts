import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CONTAINER_CLOCK_PROGRAM, startContainerClockProbe } from "../demo/burst-clock-probe.ts";
import type { ProbeSpawn } from "../demo/burst-clock-probe.ts";
import type { ClockProbeRow } from "../types/burst-timing.ts";

/** A stand-in for the process `docker compose exec` would start. */
class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdout = new PassThrough();
  stderr: PassThrough | null = new PassThrough();
  stdin: Writable;
  kills: string[] = [];
  /** True for a process that ignores SIGTERM. */
  stubborn = false;

  constructor(respond: (id: number, child: FakeChild) => Error | void) {
    super();
    this.stdin = new Writable({ write: (chunk, _encoding, done) => {
      let failure: Error | undefined;
      for (const line of String(chunk).split("\n").filter(Boolean)) failure = respond(Number(line), this) ?? failure;
      done(failure);
    } });
  }

  kill(signal: string): boolean {
    this.kills.push(signal);
    if (this.stubborn && signal !== "SIGKILL") return true;
    this.exit(0);
    return true;
  }

  exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    queueMicrotask(() => this.emit("exit", code));
  }

  /** Writes the answer the container program would give to request `id`. */
  answer(id: number, reading: object = { epochMs: Date.now(), monotonicMs: performance.now(), readSpanMs: 0.02 }): void {
    this.stdout.write(`${JSON.stringify({ id, ...reading })}\n`);
  }
}

/** A `spawn` that hands out fake children and remembers how it was called. */
function fakeDocker(respond: (id: number, child: FakeChild) => Error | void = (id, child) => child.answer(id), prepare: (child: FakeChild) => void = () => {}) {
  const calls: { command: string; argv: string[]; options: Parameters<ProbeSpawn>[2] }[] = [];
  const children: FakeChild[] = [];
  const spawn: ProbeSpawn = (command, argv, options) => {
    calls.push({ command, argv, options });
    const child = new FakeChild(respond);
    prepare(child);
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}
const outcome = (row: ClockProbeRow) => [row.sampleId, row.error ?? "answered"];
const HOST_FIELDS = ["hostSentEpochMs", "hostSentMonotonicMs", "hostSentReadSpanMs", "hostReceivedEpochMs", "hostReceivedMonotonicMs", "hostReceivedReadSpanMs"] as const;

describe("the container program", () => {
  test("is the fixed text that has always been run", () => {
    assert.equal(createHash("sha256").update(CONTAINER_CLOCK_PROGRAM).digest("hex"), "efed313019c2424362a6974d7d696f70b6c70dac9a35546031e3db7a5e864be1");
    assert.equal(CONTAINER_CLOCK_PROGRAM.split("\n")[3], "  if (!/^\\d{1,12}$/.test(line)) return;", "a request is an integer id and nothing else");
  });

  test("answers each id with one paired reading when run locally", async () => {
    const probe = await startContainerClockProbe({ command: "env", args: [],
      env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` }, timeoutMs: 5000 });
    const rows = [];
    for (let i = 0; i < 4; i++) { rows.push(await probe.sample()); await delay(15); }
    await probe.stop();
    assert.deepEqual(rows.map(outcome), [[1, "answered"], [2, "answered"], [3, "answered"], [4, "answered"]]);
    for (const row of rows) {
      const remote = row.remoteEpochMs ?? NaN;
      assert.ok(remote >= row.hostSentEpochMs - 1 && remote <= row.hostReceivedEpochMs + 1, "this host is aligned with itself");
    }
    assert.deepEqual(outcome(await probe.sample()), [5, "stopped"]);
  });

  test("a program that cannot be started is a row, not an exception", async () => {
    const probe = await startContainerClockProbe({ command: path.join(import.meta.dirname, "no-such-program"), args: [], timeoutMs: 2000 });
    assert.deepEqual(outcome(await probe.sample()), [1, "spawn_error"]);
    await probe.stop();
  });
});

describe("startContainerClockProbe", () => {
  test("starts `docker compose exec -T <service> node -e <program>` with three pipes", async () => {
    const docker = fakeDocker();
    const env = { A: "1" };
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn, cwd: "/work", env });
    assert.deepEqual(Object.keys(probe), ["sample", "stop"]);
    assert.equal(docker.calls.length, 1);
    assert.equal(docker.calls[0].command, "docker");
    assert.deepEqual(docker.calls[0].argv, ["compose", "exec", "-T", "tyr-moflux", "node", "-e", CONTAINER_CLOCK_PROGRAM]);
    assert.deepEqual(docker.calls[0].options, { cwd: "/work", env, stdio: ["pipe", "pipe", "pipe"] });
    await probe.stop();
  });

  test("a command prefix replaces the compose arguments, and the environment defaults to this process's", async () => {
    const docker = fakeDocker();
    const probe = await startContainerClockProbe({ command: "podman", args: ["compose", "-p", "x", "exec", "-T", "svc"], service: "ignored", spawn: docker.spawn });
    assert.equal(docker.calls[0].command, "podman");
    assert.deepEqual(docker.calls[0].argv, ["compose", "-p", "x", "exec", "-T", "svc", "node", "-e", CONTAINER_CLOCK_PROGRAM]);
    assert.equal(docker.calls[0].options.env, process.env);
    await probe.stop();
    const bare = fakeDocker();
    await (await startContainerClockProbe({ args: [], spawn: bare.spawn })).stop();
    assert.deepEqual(bare.calls[0].argv, ["node", "-e", CONTAINER_CLOCK_PROGRAM]);
  });

  test("each sample is a remote reading between two host readings, matched by its id", async () => {
    const docker = fakeDocker();
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn });
    const first = await probe.sample();
    const pair = await Promise.all([probe.sample(), probe.sample()]);
    assert.deepEqual([first, ...pair].map(outcome), [[1, "answered"], [2, "answered"], [3, "answered"]]);
    assert.deepEqual(Object.keys(first), ["sampleId", ...HOST_FIELDS, "remoteEpochMs", "remoteMonotonicMs", "remoteReadSpanMs"]);
    for (const field of HOST_FIELDS) assert.ok(Number.isFinite(first[field]), field);
    assert.ok(first.hostSentEpochMs <= (first.remoteEpochMs ?? NaN) && (first.remoteEpochMs ?? NaN) <= first.hostReceivedEpochMs);
    assert.equal(first.remoteReadSpanMs, 0.02);
    await probe.stop();
  });

  test("an answer for another request is ignored, and an answer may arrive in pieces", async () => {
    const docker = fakeDocker((id, child) => { child.answer(999, { epochMs: 1, monotonicMs: 2, readSpanMs: 3 }); child.answer(id, { epochMs: 10, monotonicMs: 20, readSpanMs: 0.5, extra: "ignored" }); });
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn });
    const row = await probe.sample();
    assert.deepEqual([row.sampleId, row.error, row.remoteEpochMs, row.remoteMonotonicMs, row.remoteReadSpanMs], [1, undefined, 10, 20, 0.5]);
    await probe.stop();
    const split = fakeDocker((id, child) => {
      const text = JSON.stringify({ id, epochMs: 10, monotonicMs: 20, readSpanMs: 0.5 });
      child.stdout.write(text.slice(0, 9));
      setTimeout(() => child.stdout.write(`${text.slice(9)}\n`), 10);
    });
    const pieces = await startContainerClockProbe({ service: "tyr-moflux", spawn: split.spawn });
    assert.deepEqual(outcome(await pieces.sample()), [1, "answered"]);
    await pieces.stop();
  });

  test("stopping ends the process with SIGTERM, and later samples say the probe was stopped", async () => {
    const docker = fakeDocker();
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn });
    await probe.sample();
    assert.equal(await probe.stop(), undefined);
    assert.deepEqual(docker.children[0].kills, ["SIGTERM"]);
    const after = await probe.sample();
    assert.deepEqual(outcome(after), [2, "stopped"]);
    assert.deepEqual([after.remoteEpochMs, after.remoteMonotonicMs, after.remoteReadSpanMs], [null, null, null]);
    await probe.stop();
    assert.deepEqual(docker.children[0].kills, ["SIGTERM"], "a second stop does nothing more");
  });

  test("a process that ignores SIGTERM is killed half a second later", async () => {
    const docker = fakeDocker(undefined, (child) => { child.stubborn = true; });
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn });
    await probe.sample();
    const started = performance.now();
    await probe.stop();
    assert.deepEqual(docker.children[0].kills, ["SIGTERM", "SIGKILL"]);
    assert.ok(performance.now() - started >= 450);
  });

  test("a silent container times out, with its host readings kept", async () => {
    const docker = fakeDocker(() => {});
    const probe = await startContainerClockProbe({ service: "latchflo", spawn: docker.spawn, timeoutMs: 30 });
    const row = await probe.sample();
    assert.deepEqual(outcome(row), [1, "timeout"]);
    assert.deepEqual(Object.keys(row), ["sampleId", ...HOST_FIELDS, "remoteEpochMs", "remoteMonotonicMs", "remoteReadSpanMs", "error"]);
    assert.deepEqual([row.remoteEpochMs, row.remoteMonotonicMs, row.remoteReadSpanMs], [null, null, null]);
    assert.ok(row.hostReceivedMonotonicMs - row.hostSentMonotonicMs >= 25);
    await probe.stop();
  });

  test("output that is not a reading fails the probe for good and stops the process", async () => {
    const responders: ((id: number, child: FakeChild) => void)[] = [
      (_id, child) => { child.stdout.write("not json\n"); },
      (_id, child) => { child.stdout.write("null\n"); },
      (_id, child) => { child.stdout.write("5\n"); },
      (_id, child) => { child.stdout.write("[1,2]\n"); },
      (_id, child) => { child.stdout.write("\n"); },
      (id, child) => child.answer(id, { epochMs: 1, monotonicMs: 2 }),
      (id, child) => child.answer(id, { epochMs: "1", monotonicMs: 2, readSpanMs: 3 }),
      (id, child) => child.answer(id, { epochMs: 1, monotonicMs: 2, readSpanMs: null }),
      (id, child) => child.answer(id + 0.5),
      (_id, child) => { child.stdout.write(`${JSON.stringify({ epochMs: 1, monotonicMs: 2, readSpanMs: 3 })}\n`); },
      (_id, child) => { child.stdout.write("x".repeat(9000)); },
    ];
    for (const [index, respond] of responders.entries()) {
      const docker = fakeDocker(respond);
      const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn, timeoutMs: 500 });
      assert.deepEqual([outcome(await probe.sample()), outcome(await probe.sample())], [[1, "invalid_response"], [2, "invalid_response"]], `responder ${index}`);
      assert.deepEqual(docker.children[0].kills, ["SIGTERM"], `responder ${index}`);
      await probe.stop();
    }
  });

  test("a process that exits or fails is recorded as such from then on", async () => {
    const exits = fakeDocker((_id, child) => child.exit(1));
    const exited = await startContainerClockProbe({ service: "tyr-moflux", spawn: exits.spawn });
    assert.deepEqual([outcome(await exited.sample()), outcome(await exited.sample())], [[1, "process_exited"], [2, "process_exited"]]);
    await exited.stop();
    assert.deepEqual(exits.children[0].kills, [], "a process that has exited is not signaled");
    assert.deepEqual(outcome(await exited.sample()), [3, "process_exited"], "the first failure is the one that is kept");

    const errors = fakeDocker((_id, child) => { child.emit("error", new Error("ENOENT")); });
    const errored = await startContainerClockProbe({ service: "tyr-moflux", spawn: errors.spawn });
    assert.deepEqual([outcome(await errored.sample()), outcome(await errored.sample())], [[1, "spawn_error"], [2, "spawn_error"]]);
    await errored.stop();

    const pipes = fakeDocker(() => new Error("EPIPE"));
    const broken = await startContainerClockProbe({ service: "tyr-moflux", spawn: pipes.spawn });
    assert.deepEqual([outcome(await broken.sample()), outcome(await broken.sample())], [[1, "write_error"], [2, "write_error"]]);
    await broken.stop();
  });

  test("a spawn that throws is a failed probe, and a process without stderr is fine", async () => {
    let calls = 0;
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: () => { calls += 1; throw new Error("spawn failed"); } });
    assert.deepEqual(outcome(await probe.sample()), [1, "spawn_error"]);
    assert.equal(await probe.stop(), undefined);
    assert.deepEqual(outcome(await probe.sample()), [2, "spawn_error"]);
    assert.equal(calls, 1);
    const quiet = fakeDocker(undefined, (child) => { child.stderr = null; });
    const noStderr = await startContainerClockProbe({ service: "tyr-moflux", spawn: quiet.spawn });
    assert.deepEqual(outcome(await noStderr.sample()), [1, "answered"]);
    await noStderr.stop();
  });

  test("an abort fails pending and later samples, and a signal already aborted starts nothing", async () => {
    const docker = fakeDocker();
    const early = await startContainerClockProbe({ service: "tyr-moflux", spawn: docker.spawn, signal: AbortSignal.abort(new Error("stopped early")) });
    assert.deepEqual(outcome(await early.sample()), [1, "aborted"]);
    assert.equal(docker.calls.length, 0);
    await early.stop();
    assert.deepEqual(outcome(await early.sample()), [2, "aborted"]);

    const controller = new AbortController();
    const silent = fakeDocker(() => {});
    const probe = await startContainerClockProbe({ service: "tyr-moflux", spawn: silent.spawn, signal: controller.signal, timeoutMs: 5000 });
    const pending = probe.sample();
    setTimeout(() => controller.abort(new Error("interrupted")), 20);
    assert.deepEqual(outcome(await pending), [1, "aborted"]);
    assert.deepEqual(outcome(await probe.sample()), [2, "aborted"]);
    assert.deepEqual(silent.children[0].kills, ["SIGTERM"]);
    await probe.stop();
  });

  test("refuses to start without a service or prefix, or with a timeout that is not positive", async () => {
    const noTarget = { message: "Clock probe requires a service or command prefix" };
    await assert.rejects(startContainerClockProbe({}), noTarget);
    await assert.rejects(startContainerClockProbe(), noTarget);
    await assert.rejects(startContainerClockProbe({ service: "" }), noTarget);
    await assert.rejects(startContainerClockProbe({ service: null, args: null }), noTarget);
    for (const timeoutMs of [0, -1, NaN, Infinity]) {
      await assert.rejects(startContainerClockProbe({ service: "x", timeoutMs }), { message: "Clock probe timeout must be positive" });
    }
    await assert.rejects(startContainerClockProbe({ timeoutMs: 0 }), { message: "Clock probe timeout must be positive" }, "the timeout is checked first");
  });
});

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { captureClockSample } from "../demo/burst-clock-lib.ts";
import type { ClockProbeOptions, ContainerClockProbe } from "../demo/burst-clock-probe.ts";
import { waitForBurstHostReady } from "../demo/burst-host-preflight-lib.ts";
import { BURST_PROBE_SERVICES, startBurstRuntime } from "../demo/burst-runtime-lib.ts";
import type { BurstPreflight, BurstRuntime, BurstRuntimeOptions } from "../demo/burst-runtime-lib.ts";
import { burstV4Preflight } from "../demo/burst-v4-analysis-lib.ts";
import type { ClockProbeRow } from "../types/burst-timing.ts";

/** The clock preflight's length in these tests: long enough for two readings a quarter second apart. */
const PREFLIGHT_MS = 400;

let hostTime = 0;
const quietHost = await waitForBurstHostReady({ now: () => hostTime, sleep: async (ms) => { hostTime += ms; },
  readPressure: async () => ({ memory: { pressure: "normal" }, vm: { swapouts: 7, pageSizeBytes: 16_384 } }) });

type ProbeStart = Pick<ClockProbeOptions, "args" | "cwd" | "env" | "signal">;

/**
 * Stand-ins for the two container probes. They read this host's clock, shifted
 * by `shiftMs`. The first `startupErrors` samples of each time out, and
 * `breaks` says which sample of which service rejects.
 */
function fakeProbes({ shiftMs = 0, startupErrors = 0, breaks = () => false, failStart }: {
  shiftMs?: number;
  startupErrors?: number;
  breaks?: (service: string | undefined, sample: number) => boolean;
  failStart?: string;
} = {}) {
  const starts: ProbeStart[] = [];
  let stopped = 0;
  const start = async (options: ProbeStart): Promise<ContainerClockProbe> => {
    starts.push(options);
    const service = options.args?.at(-1);
    if (service === failStart) throw new Error("docker missing");
    let remaining = startupErrors, id = 0;
    return {
      async sample(): Promise<ClockProbeRow> {
        id += 1;
        if (breaks(service, id)) throw new Error("probe broke");
        const sent = captureClockSample(), remote = captureClockSample(), received = captureClockSample();
        const host = { sampleId: id, hostSentEpochMs: sent.epochMs, hostSentMonotonicMs: sent.monotonicMs, hostSentReadSpanMs: sent.readSpanMs,
          hostReceivedEpochMs: received.epochMs, hostReceivedMonotonicMs: received.monotonicMs, hostReceivedReadSpanMs: received.readSpanMs };
        if (remaining > 0) {
          remaining -= 1;
          return { ...host, remoteEpochMs: null, remoteMonotonicMs: null, remoteReadSpanMs: null, error: "timeout" };
        }
        return { ...host, remoteEpochMs: remote.epochMs + shiftMs, remoteMonotonicMs: remote.monotonicMs, remoteReadSpanMs: remote.readSpanMs };
      },
      async stop() { stopped += 1; },
    };
  };
  return { start, starts, stopped: () => stopped };
}

const READY_STATS = { admissionClasses: { classes: { batch: { inFlight: 0, limits: { protectedConcurrent: 1 } } } } };

// A runtime holds a listening endpoint and two capture loops. Every one that
// was started is stopped here, so a failed assertion cannot leave one running.
const everyStart: Promise<BurstRuntime>[] = [];
after(async () => {
  for (const started of everyStart) await started.then((active) => active.stop(), () => undefined);
});

/** Starts the runtime against stand-ins and records what it writes and reports. */
function run({ probes = fakeProbes(), ...options }: Partial<BurstRuntimeOptions> & { probes?: ReturnType<typeof fakeProbes> } = {}) {
  const written: BurstPreflight[] = [], progress: string[] = [];
  const signal = options.signal ?? undefined;
  const started = track(startBurstRuntime({
    dockerArgs: ["compose", "-p", "test"], cwd: "/work", env: { A: "1" },
    sleep: (ms) => delay(ms, undefined, { signal }),
    readPressure: async () => ({}),
    readPoolStats: async () => READY_STATS,
    writePreflight: (preflight) => { written.push(structuredClone(preflight)); },
    onProgress: (message) => { progress.push(message); },
    clockPreflightMs: PREFLIGHT_MS, startProbe: probes.start, waitForHost: async () => quietHost,
    ...options,
  }));
  return { started, written, progress, probes };
}

function track(started: Promise<BurstRuntime>): Promise<BurstRuntime> {
  everyStart.push(started);
  return started;
}

describe("startBurstRuntime", () => {
  test("probes the two services that keep their own clocks", () => {
    assert.deepEqual(BURST_PROBE_SERVICES, { tyr: "tyr-moflux", latchflo: "latchflo" });
    assert.equal(Object.isFrozen(BURST_PROBE_SERVICES), true);
  });

  test("checks the clocks, then the host, and saves the evidence after each", async () => {
    const hostCalls: string[][] = [];
    const { started, written, progress, probes } = run({ waitForHost: async (options) => { hostCalls.push(Object.keys(options)); return quietHost; } });
    const active = await started;
    try {
      assert.deepEqual(Object.keys(active), ["readinessUrl", "preflight", "stop"]);
      assert.deepEqual(probes.starts.map((start) => [start.args, start.cwd, start.env]), [
        [["compose", "-p", "test", "exec", "-T", "tyr-moflux"], "/work", { A: "1" }],
        [["compose", "-p", "test", "exec", "-T", "latchflo"], "/work", { A: "1" }],
      ]);
      assert.deepEqual(hostCalls, [["readPressure", "sleep", "signal"]]);
      assert.equal(written.length, 2);
      assert.equal(written[0].host, null, "the clock evidence is saved before the host check starts");
      assert.deepEqual(Object.keys(written[1]), ["schemaVersion", "host", "clock"]);
      assert.deepEqual(Object.keys(written[1].clock), ["requiredDurationMs", "durationMs", "clockSamples", "clockAlignment", "errors"]);
      assert.deepEqual([written[1].schemaVersion, written[1].clock.requiredDurationMs, written[1].clock.errors], [1, PREFLIGHT_MS, []]);
      assert.ok(written[1].clock.durationMs >= PREFLIGHT_MS);
      assert.ok(written[1].clock.clockSamples.length >= 3);
      assert.deepEqual(Object.keys(written[1].clock.clockAlignment), ["tyr", "latchflo"]);
      assert.ok(written[1].clock.clockAlignment.tyr.length >= 3 && written[1].clock.clockAlignment.latchflo.length >= 3);
      assert.deepEqual(written[1].host, quietHost);
      assert.equal(active.preflight.host, quietHost, "the runtime hands back the evidence it wrote");
      assert.equal(burstV4Preflight(written[1], { requiredClockDurationMs: PREFLIGHT_MS }).passed, true);
      assert.equal(burstV4Preflight(written[1]).passed, false, "a short preflight never satisfies the three minute protocol");
      assert.equal(progress[0], "checking host and container clocks for 0 s before collection");
      assert.match(progress[1], /^clock preflight passed: host slew -?\d+\.\d ppm, container alignment within \d+ ms$/);
      assert.deepEqual(progress.slice(2), ["waiting for 10 s of normal memory pressure with no new swap-outs",
        "host preflight passed: memory pressure normal and swap-outs flat"]);
    } finally { await active.stop(); }
  });

  test("answers readiness polls on a loopback URL that cannot be guessed", async () => {
    let stats: unknown = READY_STATS;
    const { started } = run({ readPoolStats: async () => { if (stats instanceof Error) throw stats; return stats; } });
    const active = await started;
    try {
      assert.match(active.readinessUrl, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
      const response = await fetch(active.readinessUrl);
      assert.deepEqual([response.status, response.headers.get("content-type"), response.headers.get("cache-control")], [200, "application/json", "no-store"]);
      const state: unknown = await response.json();
      assert.ok(typeof state === "object" && state !== null && "sampleStartedAtEpochMs" in state && "observedAtEpochMs" in state);
      assert.deepEqual(Object.keys(state), ["sampleStartedAtEpochMs", "observedAtEpochMs", "batchInFlight", "batchProtectedConcurrent"]);
      assert.ok(Number(state.sampleStartedAtEpochMs) <= Number(state.observedAtEpochMs));
      const poll = async (): Promise<unknown> => {
        const body: unknown = await (await fetch(active.readinessUrl)).json();
        return typeof body === "object" && body !== null && "batchInFlight" in body && "batchProtectedConcurrent" in body
          ? [body.batchInFlight, body.batchProtectedConcurrent] : body;
      };
      assert.deepEqual(await poll(), [0, 1]);
      for (stats of [null, undefined, 5, {}, { admissionClasses: { classes: {} } }, { admissionClasses: { classes: { batch: null } } }, { admissionClasses: { classes: { batch: "x" } } }]) {
        assert.deepEqual(await poll(), [null, null]);
      }
      stats = { admissionClasses: { classes: { batch: { inFlight: 2 } } } };
      assert.deepEqual(await poll(), [2, null]);
      stats = { admissionClasses: { classes: { batch: { inFlight: null, limits: { protectedConcurrent: 0 } } } } };
      assert.deepEqual(await poll(), [null, 0]);
      stats = new Error("tyr unavailable");
      const unavailable = await fetch(active.readinessUrl);
      assert.deepEqual([unavailable.status, await unavailable.text()], [503, '{"error":"readiness_unavailable"}']);
      for (const [url, method] of [[active.readinessUrl.replace(/.$/, "x"), "GET"], [`${active.readinessUrl}?q=1`, "GET"], [active.readinessUrl, "DELETE"], [active.readinessUrl, "HEAD"]]) {
        assert.equal((await fetch(url, { method })).status, 404, `${method} ${url.slice(-6)}`);
      }
    } finally { await active.stop(); }
    await assert.rejects(fetch(active.readinessUrl), "the endpoint closes with the runtime");
  });

  test("takes the load generator's checkpoint report, shows it at once and returns it with the timing", async () => {
    const { started, written, progress, probes } = run();
    const active = await started;
    const report = async (body: unknown) => (await fetch(active.readinessUrl, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })).status;
    assert.equal(await report({ status: "missed", reasons: ["prime_not_completed"] }), 204);
    assert.equal(await report({ status: "ready", reasons: [] }), 204);
    assert.equal(await report({ status: "READY", reasons: "none" }), 204);
    assert.equal(await report({ reasons: ["a", 5, null, "b", ...Array.from({ length: 30 }, (_, index) => `r${index}`)] }), 204);
    assert.equal(await report(null), 204);
    const padded = (length: number) => JSON.stringify({ status: "ready", pad: "p".repeat(length - 27) });
    assert.equal(padded(4096).length, 4096);
    assert.equal(await report(padded(4096)), 204, "a report of exactly 4096 characters is read");
    assert.equal(await report(padded(4097)), 503, "a longer one is not");
    assert.equal(await report("{ not json"), 503);
    assert.equal(await report(""), 503);
    await delay(300);
    const timing = await active.stop();
    assert.equal(await active.stop(), timing, "stopping twice returns the same timing");
    assert.deepEqual(Object.keys(timing), ["clockSamples", "clockAlignment", "errors", "setupReports"]);
    assert.deepEqual(timing.setupReports.map((entry) => [entry.status, entry.reasons]), [
      ["missed", ["prime_not_completed"]], ["ready", []], ["missed", []],
      ["missed", ["a", "b", ...Array.from({ length: 14 }, (_, index) => `r${index}`)]], ["missed", []], ["ready", []],
    ]);
    assert.ok(timing.setupReports.every((entry) => Number.isFinite(entry.receivedAtEpochMs)));
    assert.deepEqual(progress.slice(4, 7), ["SETUP READINESS MISSED (prime_not_completed); this trial is invalid, arrivals continue unchanged",
      "setup readiness confirmed before setup request 1", "SETUP READINESS MISSED (unknown); this trial is invalid, arrivals continue unchanged"]);
    assert.deepEqual(timing.errors, []);
    assert.deepEqual(Object.keys(timing.clockAlignment), ["tyr", "latchflo"]);
    assert.ok(timing.clockSamples.length >= 2 && timing.clockAlignment.latchflo.length >= 2);
    assert.ok(timing.clockSamples[0].epochMs >= (written[1].clock.clockSamples.at(-1)?.epochMs ?? Infinity), "the measured capture holds no preflight rows");
    assert.equal(probes.stopped(), 2);
  });

  test("a misaligned container stops the trial before the host check", async () => {
    let hostChecked = false;
    const { started, written, progress, probes } = run({ probes: fakeProbes({ shiftMs: 40 }), waitForHost: async () => { hostChecked = true; return quietHost; } });
    await assert.rejects(started, { message: "burst clock preflight failed (tyr: alignment_uncertainty_exceeded, insufficient_samples, capture_coverage_incomplete; " +
      "latchflo: alignment_uncertainty_exceeded, insufficient_samples, capture_coverage_incomplete); trial not started" });
    assert.equal(hostChecked, false);
    assert.equal(written.length, 1, "the failing clock evidence is kept");
    assert.deepEqual(progress, ["checking host and container clocks for 0 s before collection"]);
    assert.equal(probes.stopped(), 2);
  });

  test("waits out a probe's slow start, and stops when a probe never answers", async () => {
    const slow = run({ probes: fakeProbes({ startupErrors: 3 }) });
    const active = await slow.started;
    assert.equal(slow.written[1].clock.clockAlignment.tyr.every((row) => !row.error), true, "start-up timeouts are not recorded as clock evidence");
    assert.deepEqual((await active.stop()).errors, []);
    const silent = run({ probes: fakeProbes({ startupErrors: Infinity }) });
    await assert.rejects(silent.started, { message: "burst clock probe for tyr did not answer; trial not started" });
    assert.deepEqual([silent.written.length, silent.progress, silent.probes.stopped()], [0, [], 2]);
  });

  test("a host that is not quiet stops the trial after its evidence is saved", async () => {
    const busy = run({ waitForHost: async () => ({ ...quietHost, status: "timeout", passed: false }) });
    await assert.rejects(busy.started, { message: "burst host preflight failed (preflight_did_not_finish_ready): no 10 s of normal memory pressure " +
      "without swap-out growth within 60 s; trial not started" });
    assert.deepEqual([busy.written.length, busy.written[1].host?.status, busy.probes.stopped()], [2, "timeout", 2]);
    const broken = run({ waitForHost: async () => { throw new Error("host check broke"); } });
    await assert.rejects(broken.started, { message: "host check broke" });
    assert.deepEqual([broken.written.length, broken.probes.stopped()], [1, 2]);
  });

  test("a probe read that fails during the capture is recorded and fails the clock check", async () => {
    const once = run({ probes: fakeProbes({ breaks: (service, sample) => service === "latchflo" && sample === 3 }) });
    await assert.rejects(once.started, /^Error: burst clock preflight failed \(.*capture: clock_capture_failed\); trial not started$/);
    assert.deepEqual([once.written.length, once.written[0].clock.errors, once.probes.stopped()], [1, ["clock_capture_failed"], 2]);
    const dead = run({ probes: fakeProbes({ breaks: (service, sample) => service === "latchflo" && sample >= 3 }) });
    await assert.rejects(dead.started, { message: "probe broke" }, "the closing read fails too, so there is no evidence to judge");
    assert.deepEqual([dead.written.length, dead.probes.stopped()], [0, 2]);
  });

  test("whatever stops the start also stops the probes that were started", async () => {
    const noDocker = run({ probes: fakeProbes({ failStart: "latchflo" }) });
    await assert.rejects(noDocker.started, { message: "docker missing" });
    assert.deepEqual([noDocker.probes.starts.length, noDocker.probes.stopped(), noDocker.written.length], [2, 1, 0]);
    const noSleep = run({ sleep: async () => { throw new Error("sleep broke"); } });
    await assert.rejects(noSleep.started, { message: "sleep broke" });
    assert.deepEqual([noSleep.written.length, noSleep.probes.stopped()], [0, 2]);
    const diskFull = run({ writePreflight: async () => { throw new Error("disk full"); } });
    await assert.rejects(diskFull.started, { message: "disk full" });
    assert.equal(diskFull.probes.stopped(), 2);
  });

  test("an abort ends the start with the reason it was given", async () => {
    const controller = new AbortController();
    const interrupted = run({ signal: controller.signal });
    setTimeout(() => controller.abort(new Error("interrupted")), 150);
    await assert.rejects(interrupted.started, { name: "AbortError" }, "the sleep that was interrupted says so");
    assert.deepEqual([interrupted.written.length, interrupted.probes.stopped()], [0, 2]);
    const early = run({ signal: AbortSignal.abort(new Error("stopped before start")) });
    await assert.rejects(early.started, { message: "stopped before start" });
    assert.deepEqual([early.written.length, early.probes.stopped()], [0, 2]);
    const unexplained = new AbortController();
    unexplained.abort(null);
    await assert.rejects(run({ signal: unexplained.signal }).started, { message: "burst preflight canceled" });
  });

  test("progress messages are optional", async () => {
    const probes = fakeProbes();
    const active = await track(startBurstRuntime({ dockerArgs: [], sleep: (ms) => delay(ms), readPressure: async () => ({}), readPoolStats: () => READY_STATS,
      writePreflight: () => {}, clockPreflightMs: PREFLIGHT_MS, startProbe: probes.start, waitForHost: async () => quietHost }));
    assert.deepEqual(probes.starts.map((start) => start.args), [["exec", "-T", "tyr-moflux"], ["exec", "-T", "latchflo"]]);
    assert.equal((await fetch(active.readinessUrl, { method: "POST", body: '{"status":"ready"}' })).status, 204);
    assert.equal((await active.stop()).setupReports.length, 1);
  });
});

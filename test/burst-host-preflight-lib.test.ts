import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BURST_HOST_PREFLIGHT_POLICY, summarizeBurstHostPreflight, waitForBurstHostReady } from "../demo/burst-host-preflight-lib.ts";
import type { HostPreflightOptions, HostPreflightRun, HostPreflightSample } from "../demo/burst-host-preflight-lib.ts";

const pressure = (swapouts = 10, level = "normal") => ({
  memory: { pressure: level }, vm: { swapouts, pageSizeBytes: 16_384 },
  therm: { thermalWarning: false, performanceWarning: false },
});

/** Runs the preflight against a clock that only moves when the preflight sleeps. */
async function run({ sample = () => pressure(), advance = (ms) => ms, ...options }: HostPreflightOptions & {
  /** What the read with this index returns. */
  sample?: (index: number) => unknown;
  /** How far a sleep of `ms` really moves the clock. */
  advance?: (ms: number, index: number) => number;
} = {}): Promise<HostPreflightRun> {
  let time = 0, index = 0;
  const logged: HostPreflightSample[] = [];
  const result = await waitForBurstHostReady({
    now: () => time,
    sleep: async (ms) => { time += advance(ms, index); },
    readPressure: async () => sample(index++),
    onSample: (value) => { logged.push(structuredClone(value)); },
    ...options,
  });
  assert.deepEqual(logged, result.samples, "every sample is logged as it ends up");
  return result;
}

/** The outcome of a run in which only the fifth read was unusual. */
const outcome = (result: HostPreflightRun) => ({
  status: result.status, durationMs: result.durationMs, samples: result.samples.length,
  fifth: result.samples[4].reasons, quietFrom: result.validation.quietWindow?.startIndex,
});
const restarted = (fifth: string[]) => ({ status: "ready", durationMs: 15_000, samples: 16, fifth, quietFrom: 5 });
const everythingMissing = ["missing_memory_pressure", "invalid_swapout_counter", "invalid_page_size", "page_size_changed"];
const notFinished = [
  "invalid_schema_version", "policy_mismatch_timeoutMs", "policy_mismatch_quietWindowMs", "policy_mismatch_intervalMs",
  "policy_mismatch_maxSampleGapMs", "invalid_duration", "missing_samples", "preflight_did_not_finish_ready",
];

describe("waitForBurstHostReady", () => {
  test("is ready after ten quiet seconds", async () => {
    const clean = await run();
    assert.deepEqual(BURST_HOST_PREFLIGHT_POLICY, { timeoutMs: 60_000, quietWindowMs: 10_000, intervalMs: 1_000, maxSampleGapMs: 1_500 });
    assert.deepEqual(Object.keys(clean), [
      "schemaVersion", "timeoutMs", "quietWindowMs", "intervalMs", "maxSampleGapMs", "samples", "durationMs", "status", "passed", "validation",
    ]);
    assert.deepEqual([clean.schemaVersion, clean.status, clean.passed, clean.durationMs, clean.samples.length], [1, "ready", true, 10_000, 11]);
    assert.deepEqual(clean.samples[10], { ...pressure(), startedAtMs: 10_000, completedAtMs: 10_000, atMs: 10_000, reasons: [], quietForMs: 10_000 });
    assert.deepEqual(Object.keys(clean.samples[0]), ["memory", "vm", "therm", "startedAtMs", "completedAtMs", "atMs", "reasons", "quietForMs"]);
    assert.deepEqual(clean.validation, {
      passed: true,
      status: "ready",
      reason: "normal_pressure_and_no_swapout_growth",
      sampleCount: 11,
      quietWindow: { startMs: 0, endMs: 10_000, durationMs: 10_000, sampleCount: 11, startIndex: 0, endIndex: 10, swapouts: 10, pageSizeBytes: 16_384 },
      errors: [],
      observations: Array.from({ length: 11 }, (_, index) => ({ index, atMs: index * 1000, reasons: [], quietForMs: index * 1000 })),
    });
  });

  test("memory pressure, or a level it does not know, restarts the quiet window", async () => {
    assert.deepEqual(outcome(await run({ sample: (i) => pressure(10, i === 4 ? "warn" : "normal") })), restarted(["memory_pressure_warn"]));
    assert.deepEqual(outcome(await run({ sample: (i) => pressure(10, i === 4 ? "critical" : "normal") })), restarted(["memory_pressure_critical"]));
    assert.deepEqual(outcome(await run({ sample: (i) => pressure(10, i === 4 ? "unknown" : "normal") })), restarted(["missing_memory_pressure"]));
  });

  test("swapping that never stops times out; swapping that settles does not", async () => {
    const swapping = await run({ sample: (i) => pressure(i) });
    assert.deepEqual([swapping.status, swapping.passed, swapping.durationMs, swapping.samples.length], ["timeout", false, 60_000, 60]);
    assert.deepEqual([swapping.validation.reason, swapping.validation.errors], ["preflight_did_not_finish_ready", ["preflight_did_not_finish_ready"]]);
    assert.ok(swapping.samples.slice(1).every((s) => s.reasons?.includes("swapouts_increased")));
    assert.deepEqual(outcome(await run({ sample: (i) => pressure(i < 4 ? i : 4) })), restarted(["swapouts_increased"]));
    assert.deepEqual(outcome(await run({ sample: (i) => pressure(i < 4 ? 10 : 9) })), restarted(["swapout_counter_regression"]));
  });

  test("a reading that is missing or malformed counts against the sample", async () => {
    const fifth = async (reading: unknown) => outcome(await run({ sample: (i) => i === 4 ? reading : pressure() }));
    for (const reading of [null, {}, "text", 7, [], { memory: null, vm: null }]) assert.deepEqual(await fifth(reading), restarted(everythingMissing));
    assert.deepEqual(await fifth({ memory: { pressure: "normal" } }), restarted(["invalid_swapout_counter", "invalid_page_size", "page_size_changed"]));
    for (const swapouts of [NaN, Infinity, 10.5]) assert.deepEqual(await fifth(pressure(swapouts)), restarted(["invalid_swapout_counter"]));
    assert.deepEqual(await fifth({ ...pressure(), vm: { swapouts: 10, pageSizeBytes: NaN } }), restarted(["invalid_page_size", "page_size_changed"]));
    assert.deepEqual(await fifth({ ...pressure(), vm: { swapouts: -1, pageSizeBytes: 0 } }), restarted(["invalid_swapout_counter", "invalid_page_size", "page_size_changed"]));
    assert.deepEqual(await fifth({ ...pressure(), error: "from the reader" }), restarted(["read_error"]));
    // A changed page size also counts against the next sample, which sees it change back.
    assert.deepEqual(await fifth({ ...pressure(), vm: { swapouts: 10, pageSizeBytes: 4096 } }),
      { status: "ready", durationMs: 16_000, samples: 17, fifth: ["page_size_changed"], quietFrom: 6 });
  });

  test("a read that throws is recorded on the sample and does not end the wait", async () => {
    const failed = await run({ sample: (i) => { if (i === 4) throw new Error("missing vm_stat"); return pressure(); } });
    assert.deepEqual(failed.samples[4], {
      startedAtMs: 4000, completedAtMs: 4000, atMs: 4000, error: "missing vm_stat",
      reasons: ["read_error", ...everythingMissing], quietForMs: 0,
    });
    assert.deepEqual([failed.status, failed.durationMs], ["ready", 15_000]);
    const text = await run({ sample: (i) => { if (i === 2) throw "plain text"; return pressure(); } });
    assert.equal(text.samples[2].error, "plain text");
  });

  test("a gap between samples restarts the quiet window", async () => {
    const gaps = await run({ advance: (ms, index) => index === 4 ? 2_000 : ms });
    assert.deepEqual([gaps.durationMs, gaps.samples[4].reasons, gaps.samples[5].reasons], [16_000, ["sample_gap_or_clock_regression"], []]);
  });

  test("follows the timeout, quiet window and interval it is given", async () => {
    const short = await run({ timeoutMs: 5_000, quietWindowMs: 2_000, intervalMs: 500 });
    assert.deepEqual([short.status, short.durationMs, short.samples.length, short.quietWindowMs], ["ready", 2000, 5, 2000]);
    const never = await run({ timeoutMs: 3_000, quietWindowMs: 3_000, intervalMs: 1_000, sample: (i) => pressure(10, i % 2 ? "warn" : "normal") });
    assert.deepEqual([never.status, never.passed, never.durationMs, never.samples.length], ["timeout", false, 3000, 3]);
  });

  test("uses the real clock and sleep when none are given", async () => {
    const result = await waitForBurstHostReady({ readPressure: () => pressure(), timeoutMs: 2_000, quietWindowMs: 20, intervalMs: 10 });
    assert.deepEqual([result.status, result.passed], ["ready", true]);
    assert.ok(result.durationMs >= 20 && result.samples.length >= 2);
  });

  test("a read that never returns is cut off at the deadline", async () => {
    // The deadline is a real timer; the clock the samples are stamped with is a counter, so they do not vary.
    let ticks = 0;
    const blocked = await waitForBurstHostReady({
      readPressure: () => new Promise(() => {}), timeoutMs: 20, quietWindowMs: 10, intervalMs: 1, now: () => (ticks += 7),
    });
    assert.deepEqual([blocked.status, blocked.passed, blocked.samples.length], ["timeout", false, 1]);
    assert.equal(blocked.samples[0].error, "host pressure read exceeded preflight deadline");
    assert.deepEqual(blocked.samples[0].reasons, ["read_error", "missing_memory_pressure", "invalid_swapout_counter", "invalid_page_size"]);
  });

  test("stops when it is aborted, before a read, during one or during a sleep", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), signal: aborted.signal }), { name: "AbortError" });

    const withReason = new AbortController();
    withReason.abort(new Error("stop now"));
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), signal: withReason.signal }), { message: "stop now" });

    const withoutReason = new AbortController();
    withoutReason.abort(null);
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), signal: withoutReason.signal }),
      { name: "AbortError", message: "Burst host preflight canceled" });

    const duringRead = new AbortController();
    await assert.rejects(waitForBurstHostReady({
      readPressure: () => { queueMicrotask(() => duringRead.abort()); return new Promise(() => {}); },
      signal: duringRead.signal,
    }), { name: "AbortError" });

    const duringSleep = new AbortController();
    await assert.rejects(waitForBurstHostReady({
      readPressure: () => pressure(),
      sleep: () => { queueMicrotask(() => duringSleep.abort(null)); return new Promise(() => {}); },
      signal: duringSleep.signal,
    }), { name: "AbortError", message: "Burst host preflight canceled" });
  });

  test("a failure to log a sample reaches the caller", async () => {
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), onSample: () => { throw new Error("log failed"); } }), { message: "log failed" });
  });

  test("refuses a missing callback, an impossible policy and a clock that is not one", async () => {
    await assert.rejects(waitForBurstHostReady(), { name: "TypeError", message: "invalid preflight callback" });
    await assert.rejects(waitForBurstHostReady({}), { name: "TypeError", message: "invalid preflight callback" });
    for (const policy of [{ timeoutMs: -1 }, { quietWindowMs: 70_000 }, { intervalMs: 5_000 }]) {
      await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), ...policy }), { name: "TypeError", message: "invalid burst host preflight policy" });
    }
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), now: () => NaN }), { name: "TypeError", message: "preflight clock must be finite" });
    const times = [10, 20, 5];
    await assert.rejects(waitForBurstHostReady({ readPressure: () => pressure(), now: () => times.shift() ?? 5 }),
      { message: "preflight monotonic clock regressed or is invalid" });
  });
});

describe("summarizeBurstHostPreflight", () => {
  const verdict = (result: Parameters<typeof summarizeBurstHostPreflight>[0]) => {
    const { passed, status, reason, errors } = summarizeBurstHostPreflight(result);
    return { passed, status, reason, errors };
  };
  const failed = (reason: string, errors: string[] = []) => ({ passed: false, status: "not_ready", reason, errors });

  test("recomputes readiness from the samples", async () => {
    const clean = await run();
    assert.deepEqual(summarizeBurstHostPreflight(clean), clean.validation);
    assert.deepEqual(summarizeBurstHostPreflight(clean, {}), clean.validation);
    assert.deepEqual(summarizeBurstHostPreflight(clean, { ...BURST_HOST_PREFLIGHT_POLICY }), clean.validation);
  });

  test("a stored passed flag cannot override the samples", async () => {
    const clean = await run();
    const forged = structuredClone(clean);
    forged.samples[5].vm = { swapouts: 11, pageSizeBytes: 16_384 };
    assert.deepEqual(verdict(forged), failed("quiet_window_incomplete"));
    assert.equal(summarizeBurstHostPreflight(forged).quietWindow?.durationMs, 3000);
    const missingTiming = structuredClone(clean);
    delete missingTiming.samples[7].atMs;
    assert.deepEqual(verdict(missingTiming), failed("quiet_window_incomplete"));
    // The sample after the broken one cannot be placed either, so the window restarts one later.
    assert.equal(summarizeBurstHostPreflight(missingTiming).quietWindow?.startIndex, 9);
    const late = structuredClone(clean);
    late.samples[10].atMs = late.samples[10].completedAtMs = 70_000;
    assert.deepEqual(verdict(late), failed("slow_sample"));
  });

  test("a result that did not finish ready is not ready, whatever its samples say", async () => {
    const clean = await run();
    assert.deepEqual(verdict({ ...clean, status: "timeout" }), failed("preflight_did_not_finish_ready", ["preflight_did_not_finish_ready"]));
    assert.deepEqual(verdict({ ...clean, passed: false }), failed("preflight_did_not_finish_ready", ["preflight_did_not_finish_ready"]));
    for (const nothing of [null, undefined, {}]) assert.deepEqual(verdict(nothing), failed("preflight_did_not_finish_ready", notFinished));
    assert.deepEqual(verdict({ passed: true, status: "ready" }), failed("invalid_schema_version", notFinished.slice(0, -1)));
  });

  test("the result must match the policy it is checked against", async () => {
    const clean = await run();
    assert.deepEqual(verdict({ ...clean, quietWindowMs: 1 }), failed("policy_mismatch_quietWindowMs", ["policy_mismatch_quietWindowMs"]));
    assert.deepEqual(verdict({ ...clean, timeoutMs: 1 }), failed("policy_mismatch_timeoutMs", ["policy_mismatch_timeoutMs"]));
    assert.deepEqual(verdict({ ...clean, schemaVersion: 2 }), failed("invalid_schema_version", ["invalid_schema_version"]));
    const stricter = summarizeBurstHostPreflight(clean, { quietWindowMs: 5_000 });
    assert.deepEqual([stricter.passed, stricter.errors], [false, ["policy_mismatch_quietWindowMs"]]);
  });

  test("the evidence must be whole and fresh", async () => {
    const clean = await run();
    assert.deepEqual(verdict({ ...clean, durationMs: 12_000 }), failed("stale_final_sample", ["stale_final_sample"]));
    assert.deepEqual(verdict({ ...clean, durationMs: -1 }), failed("invalid_duration", ["invalid_duration"]));
    assert.deepEqual(verdict({ ...clean, samples: [] }), failed("missing_samples", ["missing_samples"]));
  });

  test("a policy that cannot be met is refused", async () => {
    const clean = await run();
    for (const policy of [{ timeoutMs: 0 }, { quietWindowMs: 70_000 }, { intervalMs: 2_000 }, { maxSampleGapMs: NaN }]) {
      assert.throws(() => summarizeBurstHostPreflight(clean, policy), { name: "TypeError", message: "invalid burst host preflight policy" });
    }
  });
});

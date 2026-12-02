import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AVAILABILITY_BURST,
  AVAILABILITY_MANAGED_INTERVAL_MS,
  AVAILABILITY_PROTOCOL,
  AVAILABILITY_PROTOCOLS,
  AVAILABILITY_RETURN_REQUEST,
  VALID_AVAILABILITY_STATUSES,
  availabilityDistribution,
  availabilityProtocol,
  availabilityTrace,
  backendAvailabilityEpisode,
  lendingReopenings,
} from "../demo/backend-availability-lib.ts";
import type { AvailabilityEpisode, AvailabilityStatus, GapBounds } from "../demo/backend-availability-lib.ts";
import { buildTrace, validateTrace } from "../load/trace-lib.ts";
import type { ManagedSample } from "../types/arm-telemetry.ts";
import type { BackendEvent } from "../types/backend-event.ts";
import type { AttemptSample } from "../types/summary.ts";
import type { RequestClass } from "../types/trace.ts";

const requestId = "moflux-bench-interactive-1-a1";
const selection = "first planned interactive return request, attempt 1; never replaced by a success";

/** Everything one episode is computed from, with every part free to change. */
interface Fixture {
  seed: number;
  arm: string;
  startedAtEpochMs: number;
  nominalFloor: number;
  pressureThreshold?: number;
  workload: { interactiveResumeStartMs: number; interactiveResumeDurationMs: number; maxAttempts: number; engine: { kvCacheBlocks: number; blockSize: number } | null };
  cacheConfig: { numGpuBlocks: number; blockSize: number } | null;
  trace: { entries: { id: string; class: RequestClass; arrivalMs: number }[] };
  loadgen: { startedAtEpochMs: number; backendClockErrorMs: number | null; generatorSaturated: number; classes: { interactive: { attemptSamples: Partial<AttemptSample>[] } } };
  demandReturn: { restorationWasNeeded: boolean; floorRestoredAtMs: number | null };
  samples: ManagedSample[];
  events: BackendEvent[];
}

// The floor is lent until the sample at 1,200 ms shows it back at 3. The return
// request is sent at 900 ms, reaches the engine at 950 ms under sustained KV
// pressure, and is first scheduled at 1,500 ms, 300 ms after restoration.
const fixture = (): Fixture => ({
  seed: 1, arm: "moflux", startedAtEpochMs: 10_000, nominalFloor: 3,
  workload: { interactiveResumeStartMs: 900, interactiveResumeDurationMs: 1000, maxAttempts: 1, engine: { kvCacheBlocks: 320, blockSize: 16 } },
  cacheConfig: { numGpuBlocks: 320, blockSize: 16 },
  trace: { entries: [{ id: "interactive-1", class: "interactive", arrivalMs: 900 }] },
  loadgen: { startedAtEpochMs: 10_000, backendClockErrorMs: 0, generatorSaturated: 0, classes: { interactive: { attemptSamples: [
    { requestId, sentAtMs: 900, endedAtMs: 2000, firstTokenAtMs: 1600, sentAtEpochMs: 10_900,
      firstTokenAtEpochMs: 11_600, endedAtEpochMs: 12_000, httpStatus: 200, outcome: "completed" },
  ] } } },
  demandReturn: { restorationWasNeeded: true, floorRestoredAtMs: 1200 },
  samples: [
    { sampleStartedAtMs: 990, offsetMs: 1000, clockErrorMs: 0, classes: { interactive: { limits: { protectedConcurrent: 1 } } } },
    { sampleStartedAtMs: 1190, offsetMs: 1200, clockErrorMs: 0, classes: { interactive: { limits: { protectedConcurrent: 3 } } } },
  ],
  events: [
    { event: "installed", atEpochMs: 10_000, clockErrorMs: 0, schemaVersion: 2, clockBasis: "realtime" },
    ...[10_800, 10_900, 11_000, 11_100, 11_200].map((atEpochMs) => ({ event: "pressure", atEpochMs, clockErrorMs: 0, kvUsage: 0.98 })),
    { event: "enqueued", requestId, atEpochMs: 10_950, clockErrorMs: 0 },
    { event: "first_scheduled", requestId, atEpochMs: 11_500, clockErrorMs: 0, scheduledTokens: 100 },
  ],
});

/** The episode of the fixture after one change to it. */
const change = (mutate: (f: Fixture) => void): AvailabilityEpisode => {
  const f = fixture();
  mutate(f);
  return backendAvailabilityEpisode(f);
};
const verdict = (episode: AvailabilityEpisode) => [episode.status, episode.reasons];
const scheduled = (f: Fixture) => f.events[f.events.length - 1];
const pressureEvents = (f: Fixture) => f.events.filter((e) => e.event === "pressure");
const attempt = (f: Fixture) => f.loadgen.classes.interactive.attemptSamples[0];
const withoutScheduling = (f: Fixture) => { f.events = f.events.slice(0, -1); };

describe("availability protocols", () => {
  test("v3 enlarges the return request and v2 leaves it at its class size", () => {
    assert.equal(AVAILABILITY_PROTOCOL, "fixed-burst-v3");
    assert.deepEqual(AVAILABILITY_BURST, { leadMs: 12_000, spacingMs: 100, requests: 3 });
    assert.deepEqual(AVAILABILITY_RETURN_REQUEST, { inputChars: 2_000 });
    assert.equal(AVAILABILITY_MANAGED_INTERVAL_MS, 250);
    assert.deepEqual(AVAILABILITY_PROTOCOLS, { "fixed-burst-v2": { returnRequest: null }, "fixed-burst-v3": { returnRequest: { inputChars: 2_000 } } });
    assert.deepEqual(VALID_AVAILABILITY_STATUSES, ["observed", "served_before_restoration", "failed", "right_censored"]);
    for (const constant of [AVAILABILITY_BURST, AVAILABILITY_RETURN_REQUEST, AVAILABILITY_PROTOCOLS, VALID_AVAILABILITY_STATUSES]) assert.ok(Object.isFrozen(constant));
    assert.equal(availabilityProtocol("fixed-burst-v2").returnRequest, null);
    assert.equal(availabilityProtocol("fixed-burst-v3").returnRequest, AVAILABILITY_RETURN_REQUEST);
  });

  test("an unknown protocol is refused, including a name every object has", () => {
    for (const name of ["fixed-burst-v1", "", "toString", "__proto__"]) {
      assert.throws(() => availabilityProtocol(name), { message: "--availability-protocol must be one of fixed-burst-v2, fixed-burst-v3" });
    }
  });
});

describe("availabilityTrace", () => {
  /** The trace fields of the Metal long-context workload in demo/vllm-contention-lib. */
  const LONG_CONTEXT = {
    durationMs: 105_000, interactiveRps: 0.25, interactiveStartMs: 0, interactiveDurationMs: 25_000, interactiveInputChars: 400,
    interactiveMaxTokens: 16, batchStartMs: 25_000, batchDurationMs: 60_000, batchRps: 0.15, batchInputChars: 7_100, batchMaxTokens: 64,
    interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000, interactiveResumeRps: 0.5, maxAttempts: 1, backoffBaseMs: 500,
    sizeDistribution: "uniform", interactiveSizeSigma: 0, batchSizeSigma: 0,
  };

  test("moves the first return to the resume instant, enlarges it, and adds a prime and a three-request burst", () => {
    const config = { ...LONG_CONTEXT, seed: 1 };
    const base = buildTrace(config);
    const trace = availabilityTrace(base, config);
    validateTrace(trace, config);
    assert.deepEqual(Object.keys(trace), ["version", "workload", "planned", "entries", "hash", "availabilityProtocol"]);
    assert.equal(trace.hash, "f2bd91c6e1e6cde97f3dc9558e3a1d066f432db1d3def6307ab33701d9bab149");
    assert.deepEqual([trace.planned, trace.availabilityProtocol], [{ interactive: 13, batch: 10, total: 23 }, "fixed-burst-v3"]);
    const sized = trace.entries.filter((e) => e.inputChars !== undefined);
    assert.deepEqual(sized.map((e) => [e.id, e.arrivalMs, e.inputChars]), [["interactive-resume-1", 60_000, 2_000]]);
    assert.deepEqual(Object.keys(sized[0]), ["id", "class", "arrivalMs", "retryJitter", "targetSlots", "providerSeeds", "inputChars"]);
    assert.deepEqual(trace.entries.filter((e) => e.id.startsWith("batch-p")).map((e) => [e.id, e.arrivalMs, e.providerSeeds]),
      [["batch-prime-1", 25_000, [1]], ["batch-pressure-1", 48_000, [1]], ["batch-pressure-2", 48_100, [2]], ["batch-pressure-3", 48_200, [3]]]);
    // The built trace is not changed, and the same inputs give the same trace.
    assert.ok(base.entries.every((e) => !("inputChars" in e)));
    assert.deepEqual(availabilityTrace(base, config, "fixed-burst-v3"), trace);
    assert.notEqual(trace.hash, base.hash);
  });

  test("the v2 control is the same trace without the size, and replays the pilot's hash", () => {
    const config = { ...LONG_CONTEXT, seed: 3 };
    const base = buildTrace(config);
    const control = availabilityTrace(base, config, "fixed-burst-v2");
    validateTrace(control, config);
    // Seed 3 is the hash the fixed-burst-v2 pilot recorded (20260927T212906Z).
    assert.equal(control.hash, "d67e425ba0c8d1880994ccf4b3886161ca0581876a8cd2b3228f28e966eebd1a");
    assert.equal(control.availabilityProtocol, "fixed-burst-v2");
    assert.ok(control.entries.every((e) => !Object.hasOwn(e, "inputChars")));
    const trace = availabilityTrace(base, config);
    assert.equal(trace.hash, "24805c105e6d5a5837f5c9376ee35f1d075f0dc812858f4e2b91e8ab91273ef5");
    assert.deepEqual(control.entries.map(({ id, arrivalMs }) => [id, arrivalMs]), trace.entries.map(({ id, arrivalMs }) => [id, arrivalMs]));
  });

  test("adds a return request when the trace has none", () => {
    const config = { ...LONG_CONTEXT, seed: 1 };
    const base = buildTrace(config);
    const earlyOnly = { ...base, entries: base.entries.filter((e) => e.class !== "interactive" || e.arrivalMs < 1_000) };
    const trace = availabilityTrace(earlyOnly, config);
    assert.equal(trace.hash, "fe6fcb39af3b86887f20391f15fcb6c81268eae9768cee9120c3cb3d532a8cc1");
    assert.deepEqual(trace.planned, { interactive: 1, batch: 10, total: 11 });
    const added = trace.entries.filter((e) => e.id === "interactive-resume-1");
    assert.deepEqual(added, [{ id: "interactive-resume-1", class: "interactive", arrivalMs: 60_000, inputChars: 2_000, retryJitter: [1], targetSlots: [0], providerSeeds: [1] }]);
    assert.deepEqual(Object.keys(added[0]), ["id", "class", "arrivalMs", "inputChars", "retryJitter", "targetSlots", "providerSeeds"]);
    assert.throws(() => availabilityTrace(base, config, "fixed-burst-v9"), { message: "--availability-protocol must be one of fixed-burst-v2, fixed-burst-v3" });
  });
});

describe("backendAvailabilityEpisode", () => {
  test("measures the gap from grant restoration to first scheduling, with both bounds", () => {
    const observed = backendAvailabilityEpisode(fixture());
    assert.deepEqual(observed, {
      seed: 1,
      arm: "moflux",
      status: "observed",
      reasons: [],
      pressureThreshold: 0.9,
      requestId,
      selection,
      clientClockErrorMs: 0,
      grantRestoration: { lowerEpochMs: 10_990, upperEpochMs: 11_200, uncertaintyMs: 210 },
      pressure: { samples: 5, min: 0.98, max: 0.98, latestAgeMs: 0, maxSampleGapMs: 100 },
      request: attempt(fixture()),
      enqueuedAtEpochMs: 10_950,
      scheduledAtEpochMs: 11_500,
      // 2% of 320 blocks, from a pressure sample 50 ms before the request arrived.
      freeBlocksBeforeEnqueue: { blocks: 6, sampleAgeMs: 50, waiting: null },
      clock: { basis: "realtime", stepLimitMs: 5, engineStepMs: 0, engineDriftMs: 0, samplerStepMs: 0, samplerDriftMs: 0 },
      dispatchAfterGrantMs: -300,
      clientFirstTokenAfterGrantMs: 400,
      dispatchToScheduleMs: 600,
      gapMs: { lower: 295, upper: 515 },
      serviceBeforeRestoration: false,
      engineQueueMs: 550,
      pendingInEngineAtRestoration: true,
    });
    assert.deepEqual(Object.keys(observed), [
      "seed", "arm", "status", "reasons", "pressureThreshold", "requestId", "selection", "clientClockErrorMs", "grantRestoration", "pressure",
      "request", "enqueuedAtEpochMs", "scheduledAtEpochMs", "freeBlocksBeforeEnqueue", "clock", "dispatchAfterGrantMs",
      "clientFirstTokenAfterGrantMs", "dispatchToScheduleMs", "gapMs", "serviceBeforeRestoration", "engineQueueMs", "pendingInEngineAtRestoration",
    ]);
  });

  test("selects the first planned return request, whatever else the trace holds", () => {
    const episode = change((f) => { f.trace.entries.push({ id: "interactive-0", class: "interactive", arrivalMs: 950 }, { id: "batch-1", class: "batch", arrivalMs: 900 }); });
    assert.deepEqual([episode.requestId, episode.status], [requestId, "observed"]);
    const none = change((f) => { f.trace.entries = []; });
    assert.deepEqual(none, { seed: 1, arm: "moflux", status: "inconclusive", reasons: ["no_return_request"], pressureThreshold: 0.9 });
  });

  test("service before restoration keeps its negative bounds, and an overlap is inconclusive", () => {
    const early = change((f) => { scheduled(f).atEpochMs = 10_960; });
    assert.deepEqual([early.status, early.gapMs, early.serviceBeforeRestoration, early.engineQueueMs, early.dispatchToScheduleMs],
      ["served_before_restoration", { lower: -245, upper: -25 }, true, 10, 60]);
    assert.deepEqual(verdict(change((f) => { scheduled(f).atEpochMs = 11_100; })), ["inconclusive", ["schedule_order_overlaps_grant_uncertainty"]]);
  });

  test("a request that failed or was censored is an outcome, not a missing measurement", () => {
    const failed = change((f) => { withoutScheduling(f); Object.assign(attempt(f), { httpStatus: 429, outcome: "failed" }); });
    assert.deepEqual([...verdict(failed), failed.scheduledAtEpochMs, failed.dispatchToScheduleMs], ["failed", ["selected_request_failed_without_scheduling"], null, null]);
    const censored = change((f) => {
      withoutScheduling(f);
      f.events.push({ event: "pressure", atEpochMs: 14_000, clockErrorMs: 0, kvUsage: 1 });
      attempt(f).outcome = "censored";
    });
    assert.deepEqual([...verdict(censored), censored.censorLowerMs], ["right_censored", [], 795]);
    // Observation ends with the client when the client gave up before the grant came back.
    const gaveUp = change((f) => { withoutScheduling(f); attempt(f).outcome = "censored"; attempt(f).endedAtEpochMs = 10_500; });
    assert.deepEqual(verdict(gaveUp), ["inconclusive", ["observation_ended_before_restoration"]]);
    assert.deepEqual(verdict(change(withoutScheduling)), ["inconclusive", ["selected_request_scheduler_event_missing"]]);
  });

  test("a static control without a restoration transition is not applicable", () => {
    const control = change((f) => { f.arm = "static"; f.demandReturn.restorationWasNeeded = false; });
    assert.deepEqual(control, {
      seed: 1, arm: "static", status: "not_applicable", reasons: ["static_control_has_no_restoration_transition"],
      pressureThreshold: 0.9, requestId, selection, clientClockErrorMs: 0,
    });
    const flawed = change((f) => { f.arm = "static"; f.demandReturn.restorationWasNeeded = false; f.workload.maxAttempts = 2; });
    assert.deepEqual(verdict(flawed), ["inconclusive", ["retries_not_supported", "static_control_has_no_restoration_transition"]]);
  });

  test("the grant transition must be bracketed by two samples", () => {
    const unbracketed = { seed: 1, arm: "moflux", status: "inconclusive", reasons: ["grant_transition_not_bracketed"], pressureThreshold: 0.9, requestId, selection, clientClockErrorMs: 0 };
    assert.deepEqual(change((f) => { f.demandReturn.floorRestoredAtMs = null; }), unbracketed);
    assert.deepEqual(change((f) => { delete f.samples[0].sampleStartedAtMs; }), unbracketed);
    assert.deepEqual(change((f) => { f.samples = []; }), unbracketed);
    assert.deepEqual(verdict(backendAvailabilityEpisode({ ...fixture(), demandReturn: null })), ["inconclusive", ["no_restoration_needed", "grant_transition_not_bracketed"]]);
  });

  test("KV pressure must be high and sustained around the restoration", () => {
    const unsustained = ["inconclusive", ["high_pressure_not_sustained_at_restoration"]];
    const fewer = change((f) => { f.events = f.events.filter((e) => e.event !== "pressure" || e.atEpochMs > 10_950); });
    assert.deepEqual([...verdict(fewer), fewer.pressure?.samples, fewer.freeBlocksBeforeEnqueue], [...unsustained, 3, null]);
    assert.deepEqual(verdict(change((f) => { pressureEvents(f)[0].kvUsage = 0.2; })), unsustained);
    assert.deepEqual(verdict(change((f) => { pressureEvents(f)[0].kvUsage = 1.5; })), unsustained);
    assert.deepEqual(verdict(change((f) => { f.pressureThreshold = 0.99; })), unsustained);
    const single = change((f) => { f.events = [...f.events.filter((e) => e.event !== "pressure"), { event: "pressure", atEpochMs: 10_800, clockErrorMs: 0, waiting: 2, kvUsage: 0.95 }]; });
    assert.deepEqual([...verdict(single), single.pressure, single.freeBlocksBeforeEnqueue], [
      ...unsustained, { samples: 1, min: 0.95, max: 0.95, latestAgeMs: 400, maxSampleGapMs: null }, { blocks: 16, sampleAgeMs: 150, waiting: 2 },
    ]);
  });

  test("the scheduler probe must be installed, recent enough and consistent", () => {
    assert.deepEqual(verdict(change((f) => { f.events = []; })), ["inconclusive", ["scheduler_hook_missing", "high_pressure_not_sustained_at_restoration"]]);
    assert.deepEqual(verdict(change((f) => { f.events[0].schemaVersion = 1; delete f.events[0].clockBasis; })), ["inconclusive", ["scheduler_probe_clock_basis_unsupported"]]);
    assert.deepEqual(verdict(change((f) => { delete f.events[0].schemaVersion; })), ["inconclusive", ["scheduler_probe_clock_basis_unsupported"]]);
    assert.deepEqual(verdict(change((f) => { f.events.push({ event: "first_scheduled", requestId, atEpochMs: 11_600, clockErrorMs: 0, scheduledTokens: 5 }); })), ["inconclusive", ["duplicate_first_schedule_event"]]);
    const disordered = ["inconclusive", ["invalid_scheduler_event_order"]];
    assert.deepEqual(verdict(change((f) => { scheduled(f).scheduledTokens = 0; })), disordered);
    assert.deepEqual(verdict(change((f) => { delete scheduled(f).scheduledTokens; })), disordered);
    assert.deepEqual(verdict(change((f) => { f.events = f.events.filter((e) => e.event !== "enqueued"); })), disordered);
    assert.deepEqual(verdict(change((f) => { f.events[6].atEpochMs = 11_600; })), disordered);
  });

  test("only a clock step inside the window invalidates it; an offset or a gradual slew does not", () => {
    assert.equal(change((f) => { for (const e of f.events) e.clockErrorMs = -18; for (const s of f.samples) s.clockErrorMs = -16; }).status, "observed");
    assert.equal(change((f) => { f.events.forEach((e, i) => { e.clockErrorMs = -0.5 * i; }); }).status, "observed");
    assert.deepEqual(verdict(change((f) => { scheduled(f).clockErrorMs = 20; })), ["inconclusive", ["engine_clock_step_exceeds_5ms_in_window"]]);
    assert.deepEqual(verdict(change((f) => { f.samples[0].clockErrorMs = 15; })), ["inconclusive", ["sampler_clock_step_missing_or_exceeds_5ms_in_window"]]);
    assert.deepEqual(verdict(change((f) => { f.samples[1].clockErrorMs = undefined; })), ["inconclusive", ["sampler_clock_step_missing_or_exceeds_5ms_in_window"]]);
    assert.deepEqual(verdict(change((f) => { pressureEvents(f)[0].clockErrorMs = NaN; })), ["inconclusive", ["engine_event_clock_missing"]]);
  });

  test("the client's clock and stamps are diagnostics only", () => {
    const unknownClock = change((f) => { f.loadgen.backendClockErrorMs = null; });
    assert.deepEqual([unknownClock.status, unknownClock.clientClockErrorMs], ["observed", null]);
    assert.equal(change((f) => { f.loadgen.backendClockErrorMs = 40; }).status, "observed");
    const unstamped = change((f) => { const a = attempt(f); delete a.endedAtEpochMs; delete a.sentAtEpochMs; a.firstTokenAtEpochMs = null; });
    assert.deepEqual([unstamped.status, unstamped.dispatchAfterGrantMs, unstamped.clientFirstTokenAfterGrantMs, unstamped.dispatchToScheduleMs], ["observed", null, null, null]);
  });

  test("the run itself must be sound: one attempt, an unsaturated generator, the expected KV pool", () => {
    assert.deepEqual(verdict(change((f) => { f.loadgen.generatorSaturated = 1; })), ["inconclusive", ["generator_saturated_or_unknown"]]);
    assert.deepEqual(verdict(backendAvailabilityEpisode({ ...fixture(), loadgen: null })), ["inconclusive", ["generator_saturated_or_unknown", "request_attempt_missing"]]);
    assert.deepEqual(verdict(change((f) => { f.loadgen.classes.interactive.attemptSamples = []; })), ["inconclusive", ["request_attempt_missing"]]);
    const unverified = ["inconclusive", ["kv_pool_not_verified"]];
    assert.deepEqual(verdict(change((f) => { if (f.cacheConfig) f.cacheConfig.numGpuBlocks = 321; })), unverified);
    assert.deepEqual(verdict(change((f) => { f.workload.engine = null; })), unverified);
    assert.deepEqual(verdict(change((f) => { f.cacheConfig = null; })), unverified);
  });
});

describe("lendingReopenings", () => {
  const note = "Floor reduction is an observed lending reopening. Borrowed occupancy is admission-side and does not identify a previous loan cohort or prove backend KV residency/recovery.";
  /** The fixture with the floor dropping again at 1,300 ms and at 1,500 ms. */
  const reopened = () => {
    const f = fixture();
    f.samples[1] = { ...f.samples[1], classes: { ...f.samples[1].classes, batch: { borrowedConcurrent: 2 } } };
    f.samples.push(
      { sampleStartedAtMs: 1290, offsetMs: 1300, classes: { interactive: { limits: { protectedConcurrent: 1 }, demandState: "idle" }, batch: { borrowedConcurrent: 2 } } },
      { offsetMs: 1400, classes: { interactive: { limits: { protectedConcurrent: 3 } }, batch: {} } },
      { offsetMs: 1500, classes: { interactive: { limits: { protectedConcurrent: 0 } } } },
      { offsetMs: 1600, classes: null },
      { offsetMs: 1700 },
    );
    return { samples: f.samples, events: f.events, startedAtEpochMs: f.startedAtEpochMs, nominalFloor: f.nominalFloor };
  };

  test("reports each time the restored floor drops again, with what was borrowed and the KV in use", () => {
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: 1200 }), [
      {
        lowerAtMs: 1190, upperAtMs: 1300, sinceRestorationMs: 100, interactiveDemandState: "idle",
        borrowedConcurrentBefore: 2, borrowedConcurrentAfter: 2, reopenedWithBorrowedOccupancyObserved: true,
        kvUsageBefore: 0.98, kvSampleAgeMs: 100, note,
      },
      {
        lowerAtMs: null, upperAtMs: 1500, sinceRestorationMs: 300, interactiveDemandState: null,
        borrowedConcurrentBefore: null, borrowedConcurrentAfter: null, reopenedWithBorrowedOccupancyObserved: null,
        kvUsageBefore: 0.98, kvSampleAgeMs: 300, note,
      },
    ]);
  });

  test("looks only at samples from the restoration on", () => {
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: 1300 }).map((row) => row.upperAtMs), [1500]);
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: 0 }).map((row) => row.upperAtMs), [1300, 1500]);
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: 1200, nominalFloor: 1 }).map((row) => row.upperAtMs), [1500]);
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: null }), []);
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: undefined }), []);
    assert.deepEqual(lendingReopenings({ ...reopened(), restoredAtMs: 1200, samples: [] }), []);
  });

  test("without a recent pressure sample the KV in use is unknown", () => {
    const none = lendingReopenings({ ...reopened(), restoredAtMs: 1200, events: [] });
    assert.deepEqual(none.map((row) => [row.kvUsageBefore, row.kvSampleAgeMs]), [[null, null], [null, null]]);
    const withoutUsage = lendingReopenings({ ...reopened(), restoredAtMs: 1200, events: [
      { event: "pressure", atEpochMs: 11_290, clockErrorMs: 0 }, { event: "pressure", atEpochMs: 9_000, clockErrorMs: 0, kvUsage: 0.5 }] });
    assert.deepEqual(withoutUsage.map((row) => [row.kvUsageBefore, row.kvSampleAgeMs]), [[undefined, 10], [undefined, 210]]);
  });
});

describe("availabilityDistribution", () => {
  const episode = (status: AvailabilityStatus, gapMs?: GapBounds): AvailabilityEpisode =>
    ({ seed: 7, arm: "moflux", status, reasons: [], pressureThreshold: 0.9, ...(gapMs ? { gapMs } : {}) });
  const note = "Percentiles and ECDF are conditional on observed episodes, with grant-sampling and 5ms clock bounds. Failures, inconclusive trials and censoring remain in counts and raw episodes; do not interpret conditional tails as all-trial latency. At least 1000 valid episodes gives only about 10 observations above p99. Bounds are measurement bounds, not confidence intervals.";

  test("counts every episode and describes the gap of the observed ones", () => {
    const episodes = [
      backendAvailabilityEpisode(fixture()),
      change((f) => { scheduled(f).atEpochMs = 10_960; }),
      change((f) => { withoutScheduling(f); Object.assign(attempt(f), { httpStatus: 429, outcome: "failed" }); }),
      change((f) => { withoutScheduling(f); f.events.push({ event: "pressure", atEpochMs: 14_000, clockErrorMs: 0, kvUsage: 1 }); attempt(f).outcome = "censored"; }),
    ];
    const distribution = availabilityDistribution(episodes);
    assert.deepEqual(distribution, {
      episodeCount: 4,
      counts: { observed: 1, right_censored: 1, failed: 1, inconclusive: 0, served_before_restoration: 1, not_applicable: 0 },
      observedCount: 1,
      unit: "one preregistered request per seed/arm; separate arms and configurations",
      conditionalOnObserved: true,
      percentilesMs: {
        p50: { lower: 295, upper: 515, nominalTailObservations: 0.5 },
        p90: { lower: 295, upper: 515, nominalTailObservations: 0.09999999999999998 },
        p95: { lower: 295, upper: 515, nominalTailObservations: 0.050000000000000044 },
        p99: { lower: 295, upper: 515, nominalTailObservations: 0.010000000000000009 },
      },
      minMs: 295,
      maxMs: 515,
      ecdf: [{ ms: 295, observedLower: 0, observedUpper: 1 }, { ms: 515, observedLower: 1, observedUpper: 1 }],
      p99NominalTailCountAtLeast10: false,
      note,
      episodes,
    });
    assert.equal(distribution.episodes, episodes);
  });

  test("percentiles and the ECDF come from the bounds of the observed episodes alone", () => {
    const distribution = availabilityDistribution([
      episode("observed", { lower: -5, upper: 5 }), episode("observed", { lower: 10, upper: 20 }), episode("observed", { lower: 10, upper: 30 }), episode("failed"),
    ]);
    assert.deepEqual([distribution.observedCount, distribution.minMs, distribution.maxMs], [3, -5, 30]);
    assert.deepEqual(distribution.percentilesMs.p50, { lower: 10, upper: 20, nominalTailObservations: 1.5 });
    assert.deepEqual([distribution.percentilesMs.p90.lower, distribution.percentilesMs.p90.upper], [10, 30]);
    assert.deepEqual(distribution.ecdf, [
      { ms: -5, observedLower: 0, observedUpper: 0.3333333333333333 },
      { ms: 5, observedLower: 0.3333333333333333, observedUpper: 0.3333333333333333 },
      { ms: 10, observedLower: 0.3333333333333333, observedUpper: 1 },
      { ms: 20, observedLower: 0.6666666666666666, observedUpper: 1 },
      { ms: 30, observedLower: 1, observedUpper: 1 },
    ]);
  });

  test("no observed episode means no percentiles", () => {
    const empty = availabilityDistribution([]);
    assert.deepEqual([empty.episodeCount, empty.observedCount, empty.minMs, empty.maxMs, empty.ecdf], [0, 0, null, null, []]);
    assert.deepEqual(empty.percentilesMs.p99, { lower: null, upper: null, nominalTailObservations: 0 });
    assert.equal(availabilityDistribution([episode("inconclusive"), episode("not_applicable")]).counts.inconclusive, 1);
  });

  test("an observed episode without its gap is refused by name", () => {
    assert.throws(() => availabilityDistribution([episode("observed")]), { name: "TypeError", message: "observed episode for seed 7, arm moflux has no gapMs" });
  });
});

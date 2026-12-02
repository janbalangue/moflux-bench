import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BURST_CLOCK_LIMITS } from "../demo/burst-clock-lib.ts";
import { waitForBurstHostReady } from "../demo/burst-host-preflight-lib.ts";
import {
  BURST_CLOCK_PREFLIGHT_MS,
  BURST_V4_UNCERTAINTY_MS,
  burstV4ClockGates,
  burstV4Preflight,
  burstV4Setup,
  widenBracket,
} from "../demo/burst-v4-analysis-lib.ts";
import type { BurstPreflightEvidence } from "../demo/burst-v4-analysis-lib.ts";
import { BURST_PRIME_REQUEST_ID, BURST_SETUP_REQUEST_ID } from "../load/burst-replay-lib.ts";
import type { BurstAttempt } from "../load/burst-replay-lib.ts";
import type { BurstSetupResult, ClockSample, ReadinessObservation } from "../types/summary.ts";

const EPOCH = 1_800_000_000_000;

/** A synthetic clock: wall = monotonic + error(t), read through Date.now's 1 ms floor. */
function series({ seconds = 180, error = () => 0 }: { seconds?: number; error?: (t: number) => number } = {}): ClockSample[] {
  const rows = [];
  for (let t = 0; t <= seconds * 1000; t += 250) rows.push({ epochMs: Math.floor(EPOCH + t + error(t)), monotonicMs: 40_000 + t, readSpanMs: 0.01 });
  return rows;
}
/** Probes every 250 ms, answered one millisecond later by a remote clock `offset` ms away and received a millisecond after that. */
function probes({ seconds = 180, offset = 0 }: { seconds?: number; offset?: number } = {}): object[] {
  const rows = [];
  for (let t = 0; t <= seconds * 1000; t += 250) {
    rows.push({ sampleId: rows.length + 1,
      hostSentEpochMs: EPOCH + t, hostSentMonotonicMs: 40_000 + t, hostSentReadSpanMs: 0.01,
      hostReceivedEpochMs: EPOCH + t + 2, hostReceivedMonotonicMs: 40_000 + t + 2, hostReceivedReadSpanMs: 0.01,
      remoteEpochMs: Math.floor(EPOCH + t + 1 + offset), remoteMonotonicMs: 900 + t + 1, remoteReadSpanMs: 0.02 });
  }
  return rows;
}
const rows = series();
const START = rows[0].epochMs, END = rows[rows.length - 1].epochMs;
const NO_SAMPLES = ["insufficient_samples", "capture_coverage_incomplete"];

describe("widenBracket", () => {
  test("the timing budget is the clock check's ten milliseconds, over a three minute preflight", () => {
    assert.equal(BURST_V4_UNCERTAINTY_MS, 10);
    assert.equal(BURST_CLOCK_PREFLIGHT_MS, 180_000);
  });

  test("widens both ends by the budget and keeps what was observed", () => {
    assert.deepEqual(widenBracket({ lowerEpochMs: 100, upperEpochMs: 360, grant: "g" }),
      { lowerEpochMs: 90, upperEpochMs: 370, grant: "g", observedLowerEpochMs: 100, observedUpperEpochMs: 360, timingUncertaintyMs: 10 });
    assert.deepEqual(widenBracket({ lowerEpochMs: 100, upperEpochMs: 360 }, 2.5),
      { lowerEpochMs: 97.5, upperEpochMs: 362.5, observedLowerEpochMs: 100, observedUpperEpochMs: 360, timingUncertaintyMs: 2.5 });
    assert.deepEqual(widenBracket({ lowerEpochMs: 100, upperEpochMs: 360 }, 0),
      { lowerEpochMs: 100, upperEpochMs: 360, observedLowerEpochMs: 100, observedUpperEpochMs: 360, timingUncertaintyMs: 0 });
  });

  test("no bracket stays no bracket", () => {
    assert.equal(widenBracket(null), null);
    assert.equal(widenBracket(undefined), null);
  });
});

describe("burstV4ClockGates", () => {
  const backend = (shift = 0) => series({ seconds: 240 }).map((reading) => ({ event: "pressure", atEpochMs: reading.epochMs - 30_000 + shift,
    monotonicMs: reading.monotonicMs, clockReadSpanMs: reading.readSpanMs, clockErrorMs: 0 }));
  const capture = (over: object = {}) => ({ burstTiming: { clockSamples: rows, clockAlignment: { tyr: probes(), latchflo: probes({ offset: -1.5 }) }, errors: [], ...over } });
  type Input = Parameters<typeof burstV4ClockGates>[0];
  const gates = (over: Partial<Input> = {}) => burstV4ClockGates({ managed: capture(), loadgen: { clockSamples: series({ seconds: 170 }) }, backendEvents: backend(),
    startEpochMs: START, endEpochMs: END, clientEndEpochMs: EPOCH + 170_000, ...over });
  /** Which sources failed, what stopped the capture, and why each failing source failed. */
  const outcome = (result: ReturnType<typeof burstV4ClockGates>) => ({ failed: result.failedSources, errors: result.captureErrors,
    reasons: Object.fromEntries(([["managed", result.managed], ["loadgen", result.loadgen], ["backend", result.backend], ["tyr", result.tyr],
      ["latchflo", result.latchflo]] as const).filter(([, source]) => source.reasons.length > 0).map(([name, source]) => [name, source.reasons])) });

  test("passes a trial whose five clock sources are stable and aligned", () => {
    const result = gates();
    assert.deepEqual(Object.keys(result), ["passed", "failedSources", "captureErrors", "method", "uncertaintyMs", "limits", "window",
      "managed", "loadgen", "backend", "tyr", "latchflo"]);
    assert.deepEqual([result.passed, result.failedSources, result.captureErrors], [true, [], []]);
    assert.equal(result.method, "paired wall/monotonic readings with bracketed container alignment; no offset is fitted or applied");
    assert.equal(result.uncertaintyMs, 10);
    assert.equal(result.limits, BURST_CLOCK_LIMITS);
    assert.deepEqual(result.window, { startEpochMs: EPOCH, endEpochMs: EPOCH + 180_000, clientEndEpochMs: EPOCH + 170_000 });
    assert.deepEqual([result.managed.sampleCount, result.managed.durationMs, result.managed.fittedSlewPpm], [721, 180_000, 0]);
    assert.deepEqual([result.loadgen.sampleCount, result.loadgen.durationMs], [681, 170_000], "the load generator vouches only up to its last request");
    assert.deepEqual([result.tyr.maxUncertaintyMs, result.tyr.offsetIntervalMs], [2, { lower: -2, upper: 2 }]);
    assert.deepEqual([result.latchflo.maxUncertaintyMs, result.latchflo.offsetIntervalMs], [4, { lower: -4, upper: 0 }]);
  });

  test("clips the scheduler's rows to the trial and reports its gaps without gating them", () => {
    const result = gates();
    assert.deepEqual([result.backend.sampleCount, result.backend.clippedSampleCount, result.backend.gapGated, result.backend.durationMs], [961, 232, false, 182_000]);
    assert.equal(gates({ backendEvents: backend(40) }).passed, true, "a constant offset is not drift");
    assert.deepEqual(outcome(gates({ backendEvents: [...backend(), { event: "installed" }] })), { failed: ["backend"], errors: [], reasons: { backend: ["invalid_samples"] } });
    for (const backendEvents of [null, undefined, []]) {
      assert.deepEqual(outcome(gates({ backendEvents })), { failed: ["backend"], errors: [], reasons: { backend: NO_SAMPLES } });
    }
    assert.deepEqual(outcome(gates({ backendEvents: "rows" })), { failed: ["backend"], errors: [], reasons: { backend: ["invalid_samples", ...NO_SAMPLES] } });
  });

  test("a capture that recorded an error fails, and so does one whose errors are missing", () => {
    assert.deepEqual(outcome(gates({ managed: capture({ errors: ["cancelled"] }) })), { failed: ["capture_errors"], errors: ["cancelled"], reasons: {} });
    assert.deepEqual(outcome(gates({ managed: capture({ errors: "none" }) })), { failed: ["capture_errors"], errors: ["missing_capture"], reasons: {} });
    assert.deepEqual(outcome(gates({ managed: capture({ errors: undefined }) })), { failed: ["capture_errors"], errors: ["missing_capture"], reasons: {} });
  });

  test("an arm without a capture fails every source the capture feeds", () => {
    for (const managed of [{}, null, undefined, { burstTiming: null }]) {
      assert.deepEqual(outcome(gates({ managed })), { failed: ["managed", "tyr", "latchflo", "capture_errors"], errors: ["missing_capture"],
        reasons: { managed: NO_SAMPLES, tyr: NO_SAMPLES, latchflo: NO_SAMPLES } });
    }
  });

  test("a misaligned container fails, and a container without rows fails as having none", () => {
    assert.deepEqual(outcome(gates({ managed: capture({ clockAlignment: { tyr: probes({ offset: 40 }) } }) })), { failed: ["tyr", "latchflo"], errors: [],
      reasons: { tyr: ["alignment_uncertainty_exceeded", ...NO_SAMPLES], latchflo: NO_SAMPLES } });
    for (const clockAlignment of [null, "rows", [probes(), probes()]]) {
      assert.deepEqual(outcome(gates({ managed: capture({ clockAlignment }) })), { failed: ["tyr", "latchflo"], errors: [], reasons: { tyr: NO_SAMPLES, latchflo: NO_SAMPLES } });
    }
  });

  test("a step in the runner's clock fails the runner's series", () => {
    assert.deepEqual(outcome(gates({ managed: capture({ clockSamples: series({ error: (t) => t >= 90_000 ? 6 : 0 }) }) })),
      { failed: ["managed"], errors: [], reasons: { managed: ["clock_step_exceeded"] } });
    assert.deepEqual(outcome(gates({ managed: capture({ clockSamples: "rows" }) })),
      { failed: ["managed"], errors: [], reasons: { managed: ["invalid_samples", ...NO_SAMPLES] } });
  });

  test("the load generator's series must reach the end of its last request", () => {
    for (const loadgen of [null, {}, { clockSamples: null }]) {
      assert.deepEqual(outcome(gates({ loadgen })), { failed: ["loadgen"], errors: [], reasons: { loadgen: NO_SAMPLES } });
    }
    assert.deepEqual(outcome(gates({ loadgen: { clockSamples: rows.slice(0, 40) } })),
      { failed: ["loadgen"], errors: [], reasons: { loadgen: ["capture_coverage_incomplete"] } });
  });

  test("a bound that is missing fails the gate, and the sources it was meant to bound", () => {
    const uncovered = ["capture_coverage_incomplete"];
    assert.deepEqual(outcome(gates({ startEpochMs: undefined })), { failed: ["capture_bounds"], errors: [], reasons: {} });
    assert.deepEqual(outcome(gates({ startEpochMs: null })), { failed: ["managed", "loadgen", "backend", "tyr", "latchflo", "capture_bounds"], errors: [],
      reasons: { managed: uncovered, loadgen: uncovered, backend: uncovered, tyr: uncovered, latchflo: uncovered } });
    assert.deepEqual(outcome(gates({ endEpochMs: NaN })), { failed: ["managed", "backend", "tyr", "latchflo", "capture_bounds"], errors: [],
      reasons: { managed: uncovered, backend: uncovered, tyr: uncovered, latchflo: uncovered } });
    assert.deepEqual(outcome(gates({ clientEndEpochMs: null })), { failed: ["loadgen", "capture_bounds"], errors: [], reasons: { loadgen: uncovered } });
  });

  test("a window the captures do not cover fails them", () => {
    const uncovered = ["capture_coverage_incomplete"];
    assert.deepEqual(outcome(gates({ endEpochMs: END + 5000 })), { failed: ["managed", "tyr", "latchflo"], errors: [],
      reasons: { managed: uncovered, tyr: uncovered, latchflo: uncovered } });
    assert.deepEqual(outcome(gates({ startEpochMs: END, endEpochMs: START })), { failed: ["managed", "loadgen", "backend", "tyr", "latchflo"], errors: [],
      reasons: { managed: uncovered, loadgen: uncovered, backend: NO_SAMPLES, tyr: uncovered, latchflo: uncovered } });
  });
});

describe("burstV4Preflight", async () => {
  let time = 0;
  const quietHost = await waitForBurstHostReady({ now: () => time, sleep: async (ms) => { time += ms; },
    readPressure: async () => ({ memory: { pressure: "normal" }, vm: { swapouts: 7, pageSizeBytes: 16_384 } }) });
  const clock = (over: object = {}) => ({ requiredDurationMs: 180_000, durationMs: 180_050, clockSamples: rows,
    clockAlignment: { tyr: probes(), latchflo: probes({ offset: -1.5 }) }, errors: [], ...over });
  const short = series({ seconds: 2 });
  const shortClock = (over: object = {}) => clock({ durationMs: 2000, clockSamples: short, clockAlignment: { tyr: probes({ seconds: 2 }), latchflo: probes({ seconds: 2 }) }, ...over });
  /** The verdict in brief: whether it passed, the clock's duration figures, why each part failed, and the host's reason. */
  const outcome = (preflight: BurstPreflightEvidence | null | undefined, options?: { requiredClockDurationMs?: number }) => {
    const result = burstV4Preflight(preflight, options);
    return { passed: result.passed, clockPassed: result.clock.passed, durationMs: result.clock.durationMs, durationValid: result.clock.durationValid,
      usableMs: result.clock.host.durationMs, failures: result.clock.failures, host: result.host.reason };
  };
  const READY = "normal_pressure_and_no_swapout_growth";
  const passes = { passed: true, clockPassed: true, durationMs: 180_050, durationValid: true, usableMs: 180_000, failures: {}, host: READY };
  const noClock = { passed: false, clockPassed: false, durationMs: null, durationValid: false, usableMs: null,
    failures: { host: ["insufficient_samples"], tyr: ["insufficient_samples"], latchflo: ["insufficient_samples"], duration: ["full_duration_not_covered"], capture: ["missing_capture"] } };

  test("passes a full clock capture followed by a quiet host", () => {
    const result = burstV4Preflight({ schemaVersion: 1, host: quietHost, clock: clock() });
    assert.deepEqual(Object.keys(result), ["passed", "clock", "host"]);
    assert.deepEqual(Object.keys(result.clock), ["passed", "requiredDurationMs", "durationMs", "durationValid", "failures", "host", "tyr", "latchflo"]);
    assert.equal(result.passed, true);
    assert.deepEqual(result.host, { passed: true, status: "ready", reason: READY, sampleCount: 11,
      quietWindow: { startMs: 0, endMs: 10_000, durationMs: 10_000, sampleCount: 11, startIndex: 0, endIndex: 10, swapouts: 7, pageSizeBytes: 16_384 }, errors: [] });
    assert.deepEqual([result.clock.passed, result.clock.requiredDurationMs, result.clock.durationMs, result.clock.durationValid, result.clock.failures],
      [true, 180_000, 180_050, true, {}]);
    assert.deepEqual([result.clock.host.passed, result.clock.host.durationMs, result.clock.tyr.maxUncertaintyMs, result.clock.latchflo.maxUncertaintyMs], [true, 180_000, 2, 4]);
    assert.deepEqual(outcome({ host: quietHost, clock: clock() }, {}), passes);
  });

  test("the host is judged from its own samples, whatever the clock did", () => {
    const unfinished = { ...passes, passed: false, host: "preflight_did_not_finish_ready" };
    assert.deepEqual(outcome({ host: null, clock: clock() }), unfinished);
    assert.deepEqual(outcome({ clock: clock() }), unfinished);
    assert.deepEqual(outcome({ host: { ...quietHost, status: "timeout", passed: false }, clock: clock() }), unfinished);
    assert.deepEqual(outcome({ host: { ...quietHost, samples: quietHost.samples.slice(0, 3) }, clock: clock() }), { ...passes, passed: false, host: "stale_final_sample" });
  });

  test("no clock capture fails every clock part", () => {
    assert.deepEqual(outcome({ host: quietHost }), { ...noClock, host: READY });
    assert.deepEqual(outcome({ host: quietHost, clock: null }), { ...noClock, host: READY });
    assert.deepEqual(outcome(null), { ...noClock, host: "preflight_did_not_finish_ready" });
    assert.deepEqual(outcome(undefined), { ...noClock, host: "preflight_did_not_finish_ready" });
  });

  test("the requested wait must be the full duration and be recorded as a number", () => {
    const tooShort = { ...passes, passed: false, clockPassed: false, durationValid: false, failures: { duration: ["full_duration_not_covered"] } };
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ durationMs: 179_999 }) }), { ...tooShort, durationMs: 179_999 });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ durationMs: "180000" }) }), { ...tooShort, durationMs: null });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ durationMs: undefined }) }), { ...tooShort, durationMs: null });
  });

  test("the usable readings must span the duration too, to within one sample gap", () => {
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: rows.slice(0, 600) }) }),
      { ...passes, passed: false, clockPassed: false, durationValid: false, usableMs: 149_750, failures: { duration: ["full_duration_not_covered"] } });
  });

  test("a capture error fails the clock check and is carried as it was recorded", () => {
    const failed = (capture: unknown[]) => ({ ...passes, passed: false, clockPassed: false, failures: { capture } });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ errors: ["clock_capture_failed"] }) }), failed(["clock_capture_failed"]));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ errors: [1, null] }) }), failed([1, null]));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ errors: undefined }) }), failed(["missing_capture"]));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ errors: "x" }) }), failed(["missing_capture"]));
  });

  test("host readings that are missing or malformed fail the host clock", () => {
    const none = { ...passes, passed: false, clockPassed: false, durationValid: false, usableMs: null,
      failures: { host: ["insufficient_samples"], duration: ["full_duration_not_covered"] } };
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: "rows" }) }), none);
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: [] }) }), none);
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: [5, ...rows.slice(1)] }) }),
      { ...passes, passed: false, clockPassed: false, usableMs: 179_750, failures: { host: ["invalid_samples"] } });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: [null, ...rows.slice(1, -1), "x"] }) }),
      { ...passes, passed: false, clockPassed: false, usableMs: 179_500, failures: { host: ["invalid_samples"] } });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockSamples: [{ ...rows[0], epochMs: String(rows[0].epochMs) }, ...rows.slice(1)] }) }),
      { ...passes, passed: false, clockPassed: false, usableMs: 179_750, failures: { host: ["invalid_samples", "capture_coverage_incomplete"],
        tyr: ["capture_coverage_incomplete"], latchflo: ["capture_coverage_incomplete"] } }, "the capture's own first reading sets the window every source must cover");
  });

  test("each container is judged on its own rows", () => {
    const failed = (failures: Record<string, string[]>) => ({ ...passes, passed: false, clockPassed: false, failures });
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockAlignment: { tyr: probes({ offset: 40 }), latchflo: probes() } }) }),
      failed({ tyr: ["alignment_uncertainty_exceeded", ...NO_SAMPLES] }));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockAlignment: { tyr: probes() } }) }), failed({ latchflo: NO_SAMPLES }));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockAlignment: undefined }) }), failed({ tyr: NO_SAMPLES, latchflo: NO_SAMPLES }));
    assert.deepEqual(outcome({ host: quietHost, clock: clock({ clockAlignment: "x" }) }), failed({ tyr: NO_SAMPLES, latchflo: NO_SAMPLES }));
  });

  test("a shorter protocol can be asked for, and a short capture never satisfies the default one", () => {
    const brief = { ...passes, durationMs: 2000, usableMs: 2000 };
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock() }, { requiredClockDurationMs: 2000 }), brief);
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock() }, { requiredClockDurationMs: 700 }), brief);
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock({ durationMs: 0 }) }, { requiredClockDurationMs: 0 }), { ...brief, durationMs: 0 });
    const notDefault = { ...brief, passed: false, clockPassed: false, durationValid: false, failures: { duration: ["full_duration_not_covered"] } };
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock() }), notDefault);
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock() }, { requiredClockDurationMs: undefined }), notDefault);
  });

  test("a capture without two usable readings spans nothing", () => {
    const empty = (required: number) => outcome({ host: quietHost, clock: shortClock({ clockSamples: [] }) }, { requiredClockDurationMs: required });
    const unusable = { ...passes, passed: false, clockPassed: false, durationMs: 2000, usableMs: null, failures: { host: ["insufficient_samples"] } };
    assert.deepEqual(empty(700), unusable, "within one sample gap of the requirement, the span is not what fails");
    assert.deepEqual(empty(1000), unusable);
    assert.deepEqual(empty(1001), { ...unusable, durationValid: false, failures: { host: ["insufficient_samples"], duration: ["full_duration_not_covered"] } });
    assert.deepEqual(outcome({ host: quietHost, clock: shortClock({ clockSamples: [short[0]] }) }, { requiredClockDurationMs: 2000 }),
      { ...unusable, usableMs: 0, durationValid: false, failures: { host: ["insufficient_samples"], duration: ["full_duration_not_covered"] } });
  });
});

describe("burstV4Setup", () => {
  const prime: BurstAttempt = { sentAtEpochMs: EPOCH + 1000, endedAtEpochMs: EPOCH + 3000, outcome: "completed", outputTokens: 1, outputTokensReported: true };
  const attempts = (primeAttempt: BurstAttempt | null = prime, setup: BurstAttempt | null = { sentAtEpochMs: EPOCH + 42_000 }) => {
    const byId = new Map<string, BurstAttempt>();
    if (primeAttempt) byId.set(BURST_PRIME_REQUEST_ID, primeAttempt);
    if (setup) byId.set(BURST_SETUP_REQUEST_ID, setup);
    return byId;
  };
  const observation = (over: Partial<ReadinessObservation> = {}): ReadinessObservation => ({ atMs: 41_800, requestedAtEpochMs: EPOCH + 41_790,
    receivedAtEpochMs: EPOCH + 41_900, sampleStartedAtEpochMs: EPOCH + 41_800, observedAtEpochMs: EPOCH + 41_850, batchInFlight: 0, batchProtectedConcurrent: 1, ...over });
  const checkpoint = (over: Partial<BurstSetupResult> = {}): { burstSetup: BurstSetupResult } => ({ burstSetup: { schemaVersion: 1, status: "ready", reasons: [],
    decidedAtMs: 41_950, decidedAtEpochMs: EPOCH + 41_950, setupSentAtEpochMs: EPOCH + 42_000, primeEndedAtEpochMs: EPOCH + 3000,
    observation: null, observations: [observation()], ...over } });
  const grant = (protectedConcurrent: unknown) => ({ limits: { admissionClasses: { batch: { protectedConcurrent } } } });
  const ready = { method: "checkpoint", ready: true, reasons: [], reportedStatus: "ready", primeDurationMs: 2000, primeEndedBeforeSetupMs: 39_000,
    observationAgeMs: 200, observationCount: 1, observation: observation(), admissionGrantBatchFloor: 1 };

  test("is ready when the checkpoint saw the required state and Tyr's grant carried a batch floor of one", () => {
    assert.deepEqual(burstV4Setup({ loadgen: checkpoint(), attemptById: attempts(), admission: grant(1) }), ready);
  });

  test("a reported miss is not overruled by a recomputed pass", () => {
    assert.deepEqual(burstV4Setup({ loadgen: checkpoint({ status: "missed", reasons: ["x"] }), attemptById: attempts(), admission: grant(1) }),
      { ...ready, ready: false, reasons: ["checkpoint_did_not_report_ready"], reportedStatus: "missed" });
  });

  test("the grant that admitted setup request 1 must carry a batch floor of exactly one", () => {
    const floor = (admission: unknown) => {
      const result = burstV4Setup({ loadgen: checkpoint(), attemptById: attempts(), admission });
      return [result.ready, result.reasons, result.admissionGrantBatchFloor];
    };
    assert.deepEqual(floor(grant(2)), [false, ["setup_admission_grant_floor_not_one"], 2]);
    assert.deepEqual(floor(grant("1")), [false, ["setup_admission_grant_floor_not_one"], "1"]);
    for (const admission of [grant(undefined), grant(null), null, undefined, "grant", { limits: null }, { limits: { admissionClasses: { batch: 5 } } }]) {
      assert.deepEqual(floor(admission), [false, ["setup_admission_grant_floor_not_one"], null]);
    }
  });

  test("a summary without a checkpoint has nothing to recompute from", () => {
    for (const loadgen of [null, undefined, {}, { burstSetup: null }]) {
      assert.deepEqual(burstV4Setup({ loadgen, attemptById: attempts(), admission: grant(1) }), { ...ready, ready: false,
        reasons: ["no_readiness_observation_before_setup", "checkpoint_did_not_report_ready"], reportedStatus: "missing",
        observationAgeMs: null, observationCount: 0, observation: null });
    }
  });

  test("the deciding observation is the last one received before the send, and it must show the required state", () => {
    const decide = (observations: ReadinessObservation[]) => {
      const result = burstV4Setup({ loadgen: checkpoint({ observations }), attemptById: attempts(), admission: grant(1) });
      return [result.reasons, result.observationAgeMs, result.observationCount, result.observation];
    };
    const busy = observation({ batchInFlight: 1 });
    assert.deepEqual(decide([busy, observation({ receivedAtEpochMs: EPOCH + 50_000 })]), [["batch_request_in_flight"], 200, 2, busy]);
    const early = observation({ sampleStartedAtEpochMs: EPOCH + 2000 });
    assert.deepEqual(decide([observation({ error: "fetch failed" }), early]),
      [["readiness_observation_stale", "readiness_observed_before_prime_completed"], 40_000, 2, early]);
    const unprotected = observation({ sampleStartedAtEpochMs: EPOCH + 41_000, batchProtectedConcurrent: 0 });
    assert.deepEqual(decide([unprotected]), [["readiness_observation_stale", "batch_protected_floor_not_one"], 1000, 1, unprotected]);
    assert.deepEqual(decide([]), [["no_readiness_observation_before_setup"], null, 0, null]);
  });

  test("the prime and the setup request must both be among the attempts", () => {
    const check = (attemptById: Map<string, BurstAttempt>) => {
      const result = burstV4Setup({ loadgen: checkpoint(), attemptById, admission: grant(1) });
      return [result.reasons, result.primeDurationMs, result.primeEndedBeforeSetupMs, result.observationAgeMs];
    };
    assert.deepEqual(check(attempts(null)), [["prime_attempt_missing"], null, null, 200]);
    assert.deepEqual(check(attempts(prime, null)), [["setup_send_missing", "no_readiness_observation_before_setup"], 2000, null, null]);
    assert.deepEqual(check(attempts(prime, {})), [["setup_send_missing", "no_readiness_observation_before_setup"], 2000, null, null]);
    assert.deepEqual(check(new Map()), [["prime_attempt_missing", "setup_send_missing", "no_readiness_observation_before_setup"], null, null, null]);
  });

  test("the prime must have completed with its one reported token before the setup request was sent", () => {
    const check = (primeAttempt: BurstAttempt) => {
      const result = burstV4Setup({ loadgen: checkpoint(), attemptById: attempts(primeAttempt), admission: grant(1) });
      return [result.ready, result.reasons, result.primeDurationMs, result.primeEndedBeforeSetupMs];
    };
    assert.deepEqual(check({ sentAtEpochMs: EPOCH + 1000, endedAtEpochMs: null, outcome: "failed" }), [false, ["prime_not_completed"], null, null]);
    assert.deepEqual(check({ ...prime, endedAtEpochMs: EPOCH + 43_000, outputTokens: 2 }), [false,
      ["prime_not_completed_with_one_reported_token", "prime_completed_after_setup_send", "readiness_observed_before_prime_completed"], 42_000, -1000]);
    assert.deepEqual(check({ ...prime, sentAtEpochMs: "soon" }), [true, [], null, 39_000], "its duration is reported only when both ends are numbers");
  });
});

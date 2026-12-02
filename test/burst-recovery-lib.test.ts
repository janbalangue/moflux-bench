import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BURST_PROTOCOL,
  BURST_PROTOCOLS,
  BURST_VARIANTS,
  BURST_WORKLOAD,
  analyzeBurstTrial,
  burstPairPlan,
  burstTrace,
  burstWorkload,
  normalizedBurstHash,
  summarizeBurstPairs,
} from "../demo/burst-recovery-lib.ts";
import type { BurstTrial } from "../demo/burst-recovery-lib.ts";
import { VLLM_METAL_LONG_CONTEXT_WORKLOAD } from "../demo/vllm-contention-lib.ts";
import { validateTrace } from "../load/trace-lib.ts";
import { EPOCH, burstFixture } from "./burst-support.ts";

const GATES_V4 = ["traceMatchesProtocol", "allAttemptsRecorded", "simultaneousBurst", "threeSetupRequestsRunning", "twoBorrowedSlotsOccupied",
  "batchFloorReadyBeforeSetup", "exactBorrowAttribution", "setupCompletionAndLength", "provenanceComplete", "clockStable", "preflightReady",
  "samplerIntegrity", "observerInstalled", "runtimeAndEngine", "generatorHeadroom", "healthyRequestPath", "allSuccessfulAdmissionsAttributed",
  "nativeUnlentFloor", "hostAndEngineTelemetry"];
const NO_MISSES = { total: 0, ttftOnly: 0, latencyOnly: 0, both: 0, missingTiming: 0 };

describe("the burst-recovery protocols and workload", () => {
  test("the current protocol is v4, and every earlier one can still be analyzed", () => {
    assert.equal(BURST_PROTOCOL, "burst-recovery-v4");
    assert.deepEqual(BURST_PROTOCOLS, ["burst-recovery-v1", "burst-recovery-v2", "burst-recovery-v3", "burst-recovery-v4"]);
    assert.deepEqual(BURST_VARIANTS, { short: 64, long: 192 });
    assert.ok(Object.isFrozen(BURST_PROTOCOLS) && Object.isFrozen(BURST_VARIANTS) && Object.isFrozen(BURST_WORKLOAD));
  });

  test("the workload is the Metal long-context one with a 90-second return at one request per second", () => {
    assert.deepEqual(BURST_WORKLOAD, { ...VLLM_METAL_LONG_CONTEXT_WORKLOAD, durationMs: 155_000,
      interactiveResumeDurationMs: 90_000, interactiveResumeRps: 1, batchDurationMs: 125_000, batchRps: 0.5 });
    assert.equal(BURST_WORKLOAD.profile, "metal-long-context-v1");
  });

  test("v3 and v4 share the workload, and v1 and v2 keep their shorter one", () => {
    assert.equal(burstWorkload(), BURST_WORKLOAD);
    assert.equal(burstWorkload("burst-recovery-v3"), BURST_WORKLOAD);
    for (const protocol of ["burst-recovery-v1", "burst-recovery-v2"]) {
      assert.deepEqual(burstWorkload(protocol), { ...BURST_WORKLOAD, durationMs: 105_000, interactiveResumeDurationMs: 40_000, batchDurationMs: 75_000 });
    }
  });

  test("an unknown protocol is refused", () => {
    assert.throws(() => burstWorkload("burst-recovery-v5"), { message: "unsupported burst recovery protocol" });
    assert.throws(() => burstTrace(1, "short", "burst-recovery-v5"), { message: "unsupported burst recovery protocol" });
  });
});

describe("burstTrace", () => {
  test("pins each protocol's trace for seed 3, and v4 replays v3's", () => {
    assert.equal(burstTrace(3, "short", "burst-recovery-v1").hash, "602c9e64a39bc9a3a2bff92e057eb4596818f5834d785bdd5262ac5c8bb71b21");
    assert.equal(burstTrace(3, "short", "burst-recovery-v2").hash, "1d5c58a5f6097d0fca107dd6c74ea786b82d4d93a60d214f8d6bedaf560afa22");
    assert.equal(burstTrace(3, "short", "burst-recovery-v3").hash, "2e1229243a1bab3b7c07a354eb1a398d02c0f2b59ee4cd1855ce3126568fdf86");
    for (const variant of ["short", "long"]) assert.equal(burstTrace(3, variant).hash, burstTrace(3, variant, "burst-recovery-v3").hash);
  });

  test("builds a valid trace of the burst workload for every seed", () => {
    for (let seed = 1; seed <= 5; seed += 1) {
      for (const variant of ["short", "long"]) assert.equal(validateTrace(burstTrace(seed, variant), { ...BURST_WORKLOAD, seed }).hash, burstTrace(seed, variant).hash);
    }
  });

  test("primes batch demand, staggers three setup requests, then sends two interactive requests at once", () => {
    const trace = burstTrace(3, "long");
    const entry = (id: string) => trace.entries.find((candidate) => candidate.id === id);
    assert.deepEqual(entry("batch-prime-1"), { id: "batch-prime-1", class: "batch", arrivalMs: 41_000, retryJitter: [1], targetSlots: [0], providerSeeds: [3],
      inputChars: 400, maxTokens: 1 });
    assert.deepEqual([1, 2, 3].map((i) => entry(`batch-setup-${i}`)?.arrivalMs), [42_000, 44_000, 46_000]);
    assert.deepEqual(trace.entries.filter((candidate) => candidate.arrivalMs === 60_000).map((candidate) => candidate.id),
      ["interactive-burst-1", "interactive-burst-2"]);
    assert.deepEqual(trace.planned, { interactive: 99, batch: 48, total: 147 });
    assert.equal(trace.entries.filter((candidate) => candidate.id.startsWith("interactive-steady-")).length, 89);
    assert.equal(trace.entries.filter((candidate) => candidate.id.startsWith("batch-steady-")).length, 44);
    assert.ok(trace.entries.filter((candidate) => candidate.id.startsWith("batch-steady-")).every((candidate) => candidate.maxTokens === undefined));
    assert.ok(trace.entries.every((candidate, i) => i === 0 || trace.entries[i - 1].arrivalMs <= candidate.arrivalMs));
  });

  test("the variant changes only how long setup requests 2 and 3 run", () => {
    const short = burstTrace(2, "short"), long = burstTrace(2, "long");
    const tokens = (trace: typeof short) => [1, 2, 3].map((i) => trace.entries.find((candidate) => candidate.id === `batch-setup-${i}`)?.maxTokens);
    assert.deepEqual(tokens(short), [64, 64, 64]);
    assert.deepEqual(tokens(long), [64, 192, 192]);
    assert.notEqual(short.hash, long.hash);
    assert.equal(normalizedBurstHash(short), normalizedBurstHash(long));
    assert.equal(normalizedBurstHash(short), short.hash);
    assert.notEqual(normalizedBurstHash(long), long.hash);
  });

  test("the first protocol primed at 25 seconds and sent its setup requests 100 ms apart", () => {
    const trace = burstTrace(3, "short", "burst-recovery-v1");
    const entry = (id: string) => trace.entries.find((candidate) => candidate.id === id);
    assert.deepEqual([entry("batch-prime-1")?.arrivalMs, entry("batch-prime-1")?.inputChars, entry("batch-prime-1")?.maxTokens], [25_000, undefined, undefined]);
    assert.deepEqual([1, 2, 3].map((i) => entry(`batch-setup-${i}`)?.arrivalMs), [48_000, 48_100, 48_200]);
    assert.deepEqual(trace.planned, { interactive: 49, batch: 23, total: 72 });
  });

  test("a variant other than short or long is refused", () => {
    for (const variant of ["medium", "", "toString"]) assert.throws(() => burstTrace(1, variant), { message: "burst variant must be short or long" });
  });
});

describe("analyzeBurstTrial on a valid trial", () => {
  test("passes all nineteen gates of the current protocol and reports each part of the trial", () => {
    const result = analyzeBurstTrial(burstFixture());
    assert.deepEqual(Object.keys(result), ["protocol", "seed", "variant", "valid", "gates", "traceHash", "normalizedTraceHash", "returnedAtEpochMs",
      "horizonEpochMs", "remainingLifetimeMedianMs", "setup", "recognitionBracket", "restorationBracket", "timingUncertaintyMs",
      "borrowedAdmissionsAfterReturn", "borrowedAdmissionsByRecognition", "borrowedAdmissionsByRestoration", "sustainedZeroBorrowed", "initialBurst",
      "returnCohort", "diagnostics", "outcomes", "provenance"]);
    assert.deepEqual([result.protocol, result.seed, result.variant, result.valid], ["burst-recovery-v4", 1, "short", true]);
    assert.deepEqual(result.gates.map((gate) => gate.name), GATES_V4);
    assert.ok(result.gates.every((gate) => gate.passed));
    assert.equal(result.traceHash, "0d4d28ce390d67dfe125246fa2c7dd317a8a4b37c18a3d9e5114a740855acf81");
    assert.equal(result.normalizedTraceHash, result.traceHash);
    assert.deepEqual([result.returnedAtEpochMs, result.horizonEpochMs, result.remainingLifetimeMedianMs, result.timingUncertaintyMs],
      [EPOCH + 60_000, EPOCH + 150_000, 6_000, 10]);
  });

  test("widens every bracket by the timing budget and keeps what was observed", () => {
    const result = analyzeBurstTrial(burstFixture());
    const grant = { grantId: "grant" };
    assert.deepEqual(result.recognitionBracket, { lowerEpochMs: EPOCH + 59_989, upperEpochMs: EPOCH + 60_260, grant,
      observedLowerEpochMs: EPOCH + 59_999, observedUpperEpochMs: EPOCH + 60_250, timingUncertaintyMs: 10 });
    assert.deepEqual(result.restorationBracket, { lowerEpochMs: EPOCH + 60_489, upperEpochMs: EPOCH + 60_760, grant,
      observedLowerEpochMs: EPOCH + 60_499, observedUpperEpochMs: EPOCH + 60_750, timingUncertaintyMs: 10 });
    assert.deepEqual(result.sustainedZeroBorrowed, { status: "observed", bracket: { lowerEpochMs: EPOCH + 65_739, upperEpochMs: EPOCH + 66_010,
      observedLowerEpochMs: EPOCH + 65_749, observedUpperEpochMs: EPOCH + 66_000, timingUncertaintyMs: 10 }, upperDelayMs: 6_000 });
    assert.deepEqual(result.setup.map((request) => [request.requestId, request.remainingStreamMs, request.admission?.sequence, request.runningExitBracket]),
      [5, 6, 7].map((sequence, i) => [`moflux-bench-batch-setup-${i + 1}-a1`, 6_000, sequence, { lowerEpochMs: EPOCH + 65_890, upperEpochMs: EPOCH + 66_010,
        observedLowerEpochMs: EPOCH + 65_900, observedUpperEpochMs: EPOCH + 66_000, timingUncertaintyMs: 10 }]));
  });

  test("summarizes the simultaneous burst and the whole return cohort", () => {
    const result = analyzeBurstTrial(burstFixture());
    assert.deepEqual(result.initialBurst, { offered: 2, completed: 1, rejected: 1, censored: 0, failed: 0, missing: 0, sloMet: 1,
      rejectionReasons: { concurrency_limit: 1 }, sloMetShareOfCompleted: 1,
      sloMisses: { total: 1, rejected: 1, completed: NO_MISSES, failed: 0, censored: 0, missing: 0 } });
    assert.deepEqual(result.returnCohort, { offered: 91, completed: 90, rejected: 1, censored: 0, failed: 0, missing: 0, sloMet: 90,
      rejectionReasons: { concurrency_limit: 1 }, sloMetShareOfCompleted: 1,
      sloMisses: { total: 1, rejected: 1, completed: NO_MISSES, failed: 0, censored: 0, missing: 0 }, arrivalWindowMs: 90_000, sloGoodputRps: 1 });
    assert.equal(result.outcomes.length, 91);
    assert.deepEqual(result.outcomes[1], { requestId: "moflux-bench-interactive-burst-2-a1", plannedArrivalMs: 60_000, admissionId: null,
      sentAtMs: 60_000, sentAtEpochMs: EPOCH + 60_000, firstTokenAtMs: null, firstTokenAtEpochMs: null, endedAtMs: 60_200, endedAtEpochMs: EPOCH + 60_200,
      httpStatus: 429, outcome: "failed", outputTokensReported: true, outputTokens: 16, admissionReason: "concurrency_limit",
      ttftMs: null, latencyMs: 200, sloMet: false, admission: null, enqueued: null, firstScheduled: null });
    assert.deepEqual([result.outcomes[0].ttftMs, result.outcomes[0].latencyMs, result.outcomes[0].sloMet, result.outcomes[0].admission?.admissionId],
      [100, 200, true, "admission-8"]);
  });

  test("counts no borrowed admission after the return and attributes every admission", () => {
    const result = analyzeBurstTrial(burstFixture());
    assert.deepEqual(result.borrowedAdmissionsAfterReturn, []);
    assert.deepEqual(result.borrowedAdmissionsByRecognition, { definitelyBefore: 0, withinBracket: 0, definitelyAfter: 0 });
    assert.deepEqual(result.borrowedAdmissionsByRestoration, { definitelyBefore: 0, withinBracket: 0, definitelyAfter: 0 });
    const { events, firstEventsByReplica, ...provenance } = result.provenance;
    assert.deepEqual(provenance, { source: "tyr.stats.tyr.admissionProvenance", schema: "tyr.admission-provenance.v1", pool: "test-pool", complete: true,
      reason: null, replicas: [{ port: 8104, baselineNextSequence: 0, baselineDropped: 0, baselineCaptureFailures: 0, droppedDelta: 0, captureFailuresDelta: 0 }],
      droppedDelta: 0, captureFailuresDelta: 0, sequenceContinuous: true, baselineNextSequence: 0, finalNextSequence: 142 });
    assert.deepEqual([events.length, firstEventsByReplica.length], [142, 1]);
  });

  test("describes the setup checkpoint, the arrivals after borrowing ended and the original borrowers", () => {
    const { diagnostics } = analyzeBurstTrial(burstFixture());
    assert.equal(diagnostics.schemaVersion, 2);
    assert.deepEqual(diagnostics.setupReadiness, { method: "checkpoint", ready: true, reasons: [], reportedStatus: "ready", primeDurationMs: 200,
      primeEndedBeforeSetupMs: 800, observationAgeMs: 98, observationCount: 3,
      observation: { atMs: 41_900, requestedAtEpochMs: EPOCH + 41_900, sampleStartedAtEpochMs: EPOCH + 41_902, observedAtEpochMs: EPOCH + 41_908,
        receivedAtEpochMs: EPOCH + 41_910, batchInFlight: 0, batchProtectedConcurrent: 1 }, admissionGrantBatchFloor: 1 });
    const { outcomes, ...afterZero } = diagnostics.afterSustainedZeroBorrowed;
    assert.deepEqual(afterZero, { status: "observed",
      selection: "Return-cohort actual sends at or after the accounting-zero upper bound and before the arrival horizon.",
      missingSendCount: 0, startEpochMs: EPOCH + 66_000, endEpochMs: EPOCH + 150_000, arrivalWindowMs: 84_000 });
    assert.deepEqual([outcomes?.offered, outcomes?.completed, outcomes?.sloMet, outcomes?.rejectionReasons], [84, 84, 84, {}]);
    assert.deepEqual(diagnostics.originalBorrowers, { attributionComplete: true, borrowedRequestCount: 2, completedCount: 2, allStreamsCompleted: true,
      lastCompletedAtEpochMs: EPOCH + 66_000, lastCompletionDelayMs: 6_000, afterAccountingZeroMs: 0,
      borrowers: [2, 3].map((i) => ({ requestId: `moflux-bench-batch-setup-${i}-a1`, outcome: "completed", completedAtEpochMs: EPOCH + 66_000, remainingStreamMs: 6_000 })) });
    assert.deepEqual(diagnostics.enginePressure.originalBorrowerTransitions, { identitySampleCount: 900, runningToWaitingCount: 0, waitingToRunningCount: 0, transitions: [] });
  });

  test("the long variant keeps its borrowers streaming ten seconds longer", () => {
    const result = analyzeBurstTrial(burstFixture("long"));
    assert.equal(result.valid, true);
    assert.deepEqual([result.remainingLifetimeMedianMs, result.sustainedZeroBorrowed.upperDelayMs], [16_000, 16_000]);
    assert.notEqual(result.traceHash, result.normalizedTraceHash);
    assert.equal(result.normalizedTraceHash, analyzeBurstTrial(burstFixture()).normalizedTraceHash);
  });

  test("v3 has no preflight gate, reads readiness from the sampler and leaves its brackets as observed", () => {
    const result = analyzeBurstTrial(burstFixture("short", 1, "burst-recovery-v3"));
    assert.equal(result.valid, true);
    assert.deepEqual(result.gates.map((gate) => gate.name), GATES_V4.filter((name) => name !== "preflightReady"));
    assert.equal("timingUncertaintyMs" in result, false);
    assert.deepEqual(result.recognitionBracket, { lowerEpochMs: EPOCH + 59_999, upperEpochMs: EPOCH + 60_250, grant: { grantId: "grant" } });
    assert.deepEqual(result.sustainedZeroBorrowed, { status: "observed", bracket: { lowerEpochMs: EPOCH + 65_749, upperEpochMs: EPOCH + 66_000 }, upperDelayMs: 6_000 });
    assert.deepEqual(result.diagnostics.setupReadiness, { method: "sampler", ready: true, reasons: [], primeDurationMs: 200, primeEndedBeforeSetupMs: 800,
      sampledBatchInFlight: 0, sampledBatchFloor: 1, admissionGrantBatchFloor: 1 });
    assert.deepEqual(result.gates.find((gate) => gate.name === "batchFloorReadyBeforeSetup")?.observed,
      { primeEndedAtEpochMs: EPOCH + 41_200, setupAdmittedAtEpochMs: EPOCH + 42_000, sampledBatchFloor: 1 });
    const diagnostics = { nonFiniteCount: 0, minErrorMs: 0, maxErrorMs: 0, rangeMs: 0, maxRangeMs: 5 };
    assert.deepEqual(result.gates.find((gate) => gate.name === "clockStable")?.observed, {
      managed: { sampleCount: 603, ...diagnostics, timestampField: "epochMs", timedSampleCount: 603, captureDurationMs: 150_500, fittedDriftPpm: 0, residualRangeMs: 0, passed: true },
      backend: { sampleCount: 903, ...diagnostics, timestampField: "atEpochMs", timedSampleCount: 903, captureDurationMs: 90_200, fittedDriftPpm: 0, residualRangeMs: 0, passed: true },
      loadgen: { backendClockErrorMs: 0, maxAbsoluteErrorMs: 5, passed: true }, failedSources: [] });
  });

  test("v1 and v2 keep their 40-second return window, and v1 has no readiness gate", () => {
    const v2 = analyzeBurstTrial(burstFixture("short", 3, "burst-recovery-v2"));
    assert.deepEqual([v2.valid, v2.gates.length, v2.returnCohort.offered, v2.returnCohort.arrivalWindowMs, v2.returnCohort.sloGoodputRps, v2.horizonEpochMs],
      [true, 18, 41, 40_000, 1, EPOCH + 100_000]);
    assert.equal(v2.traceHash, "1d5c58a5f6097d0fca107dd6c74ea786b82d4d93a60d214f8d6bedaf560afa22");
    const v1 = analyzeBurstTrial(burstFixture("short", 3, "burst-recovery-v1"));
    assert.deepEqual([v1.valid, v1.gates.length, v1.returnCohort.offered, v1.diagnostics.setupReadiness], [true, 17, 41, null]);
    assert.equal(v1.gates.some((gate) => gate.name === "batchFloorReadyBeforeSetup"), false);
    assert.equal(v1.diagnostics.afterSustainedZeroBorrowed.arrivalWindowMs, 34_000);
  });

  test("a trial analyzed under another protocol or variant does not match its trace", () => {
    const failed = (trial: ReturnType<typeof burstFixture>) => analyzeBurstTrial(trial).gates.filter((gate) => !gate.passed).map((gate) => gate.name);
    assert.deepEqual(failed({ ...burstFixture("short", 1, "burst-recovery-v3"), variant: "long" }), ["traceMatchesProtocol", "setupCompletionAndLength"]);
    assert.ok(failed({ ...burstFixture("short", 1, "burst-recovery-v3"), protocol: "burst-recovery-v2" }).includes("traceMatchesProtocol"));
    assert.throws(() => analyzeBurstTrial({ ...burstFixture(), variant: "medium" }), { message: "burst variant must be short or long" });
    assert.throws(() => analyzeBurstTrial({ ...burstFixture(), protocol: "burst-recovery-v9" }), { message: "unsupported burst recovery protocol" });
  });
});

describe("burstPairPlan", () => {
  test("alternates which variant runs first", () => {
    assert.deepEqual(burstPairPlan([1, 2, 3]), [{ seed: 1, order: ["short", "long"] }, { seed: 2, order: ["long", "short"] }, { seed: 3, order: ["short", "long"] }]);
    assert.deepEqual(burstPairPlan([]), []);
  });
});

describe("summarizeBurstPairs", () => {
  const plan = burstPairPlan([1, 2, 3, 4, 5]);
  const trials: BurstTrial[] = plan.flatMap(({ seed }) => ["short", "long"].map((variant) => ({ seed, variant,
    runtime: { model: "pinned" }, analysis: analyzeBurstTrial(burstFixture(variant, seed)) })));
  const altered = (change: (copy: BurstTrial[]) => void) => { const copy = structuredClone(trials); change(copy); return copy; };

  test("five matched pairs whose long variant keeps borrowers running five seconds longer pass", () => {
    const summary = summarizeBurstPairs(plan, trials);
    assert.deepEqual(Object.keys(summary), ["protocol", "pilot", "pairs", "manipulation", "proof", "passed", "pairedMedians"]);
    assert.deepEqual([summary.protocol, summary.pilot, summary.passed], ["burst-recovery-v4", false, true]);
    assert.deepEqual(summary.manipulation, { passed: true, requiredRemainingLifetimeDeltaMs: 5_000, remainingLifetimeDeltaMedianMs: 10_000 });
    assert.deepEqual(summary.proof, { passed: true, status: "valid_exploratory_pairs", plannedPairs: 5, matchedPairs: 5, allPairsMatched: true, runtimeStable: true });
    assert.deepEqual(summary.pairedMedians, { sloGoodputDeltaRps: 0, recoveryDelayDeltaMs: 10_000 });
    assert.deepEqual(summary.pairs.map((pair) => [pair.seed, pair.order, pair.matched, pair.remainingLifetimeDeltaMs, pair.sloGoodputDeltaRps, pair.recoveryDelayDeltaMs]),
      plan.map(({ seed, order }) => [seed, order, true, 10_000, 0, 10_000]));
    assert.equal(summary.pairs[0].short, trials[0]);
    assert.equal(summary.pairs[0].long, trials[1]);
  });

  test("a pilot is reported as a pilot and never passes", () => {
    const summary = summarizeBurstPairs(plan, trials, { pilot: true });
    assert.deepEqual([summary.pilot, summary.passed, summary.proof.status, summary.manipulation.passed], [true, false, "pilot", true]);
  });

  test("fewer than five pairs are inconclusive even when each one matches", () => {
    const summary = summarizeBurstPairs(plan.slice(0, 4), trials.slice(0, 8));
    assert.deepEqual([summary.passed, summary.proof.status, summary.proof.allPairsMatched, summary.manipulation.passed], [false, "inconclusive", true, true]);
  });

  test("a missing trial leaves its pair unmatched and the run inconclusive", () => {
    const summary = summarizeBurstPairs(plan, trials.slice(1));
    assert.deepEqual([summary.passed, summary.proof.matchedPairs, summary.proof.allPairsMatched, summary.manipulation.passed], [false, 4, false, false]);
    assert.deepEqual([summary.pairs[0].matched, summary.pairs[0].short, summary.pairs[0].remainingLifetimeDeltaMs, summary.pairs[0].sloGoodputDeltaRps,
      summary.pairs[0].recoveryDelayDeltaMs], [false, null, null, null, null]);
    assert.equal(summary.manipulation.remainingLifetimeDeltaMedianMs, 10_000);
  });

  test("a pair does not match across protocols, runtimes, invalid analyses or stopped trials", () => {
    const unmatched = (change: (copy: BurstTrial[]) => void) => {
      const summary = summarizeBurstPairs(plan, altered(change));
      return [summary.passed, summary.pairs[0].matched, summary.proof.matchedPairs, summary.proof.runtimeStable];
    };
    assert.deepEqual(unmatched((copy) => { if (copy[1].analysis?.valid) copy[1].analysis.protocol = "burst-recovery-v1"; }), [false, false, 4, true]);
    assert.deepEqual(unmatched((copy) => { copy[1].runtime = { model: "changed" }; }), [false, false, 4, false]);
    assert.deepEqual(unmatched((copy) => { if (copy[0].analysis) copy[0].analysis.valid = false; }), [false, false, 4, true]);
    assert.deepEqual(unmatched((copy) => { copy[0].error = "run interrupted by SIGINT"; }), [false, false, 4, true]);
    assert.deepEqual(unmatched((copy) => { copy[0].analysis = null; }), [false, false, 4, true]);
    assert.deepEqual(unmatched((copy) => { copy[0].analysis = { valid: false, gates: [{ name: "rawTrialReadable", passed: false, observed: "ENOENT" }] }; }), [false, false, 4, true]);
    assert.deepEqual(unmatched((copy) => { if (copy[1].analysis?.valid) copy[1].analysis.normalizedTraceHash = "another trace"; }), [false, false, 4, true]);
  });

  test("the summary is read under the protocol it is given", () => {
    const summary = summarizeBurstPairs(plan, trials, { protocol: "burst-recovery-v3" });
    assert.deepEqual([summary.protocol, summary.passed, summary.proof.matchedPairs], ["burst-recovery-v3", false, 0]);
  });

  test("the manipulation fails when the long variant does not keep borrowers five seconds longer", () => {
    const weak = altered((copy) => { for (const trial of copy) if (trial.variant === "long" && trial.analysis?.valid) trial.analysis.remainingLifetimeMedianMs = 10_999; });
    const summary = summarizeBurstPairs(plan, weak);
    assert.deepEqual([summary.manipulation, summary.passed, summary.proof.allPairsMatched],
      [{ passed: false, requiredRemainingLifetimeDeltaMs: 5_000, remainingLifetimeDeltaMedianMs: 4_999 }, false, true]);
    const unknown = altered((copy) => { for (const trial of copy) if (trial.analysis?.valid) trial.analysis.remainingLifetimeMedianMs = null; });
    assert.deepEqual(summarizeBurstPairs(plan, unknown).manipulation, { passed: false, requiredRemainingLifetimeDeltaMs: 5_000, remainingLifetimeDeltaMedianMs: null });
  });

  test("a delay that was not observed in both variants has no difference", () => {
    const censored = altered((copy) => { if (copy[1].analysis?.valid) copy[1].analysis.sustainedZeroBorrowed.upperDelayMs = null; });
    const summary = summarizeBurstPairs(plan, censored);
    assert.deepEqual([summary.pairs[0].matched, summary.pairs[0].recoveryDelayDeltaMs, summary.pairedMedians.recoveryDelayDeltaMs], [true, null, 10_000]);
    // Goodput has no such check, so an unknown one reads as zero. A valid analysis always has a goodput.
    const partial = altered((copy) => { if (copy[1].analysis?.valid) copy[1].analysis.returnCohort.sloGoodputRps = null; });
    assert.equal(summarizeBurstPairs(plan, partial).pairs[0].sloGoodputDeltaRps, -1);
  });

  test("no trials and no pairs is inconclusive", () => {
    const summary = summarizeBurstPairs([], []);
    assert.deepEqual([summary.passed, summary.pairs, summary.proof, summary.pairedMedians, summary.manipulation.remainingLifetimeDeltaMedianMs],
      [false, [], { passed: false, status: "inconclusive", plannedPairs: 0, matchedPairs: 0, allPairsMatched: false, runtimeStable: false },
        { sloGoodputDeltaRps: null, recoveryDelayDeltaMs: null }, null]);
    assert.equal(summarizeBurstPairs(plan, altered((copy) => { for (const trial of copy) delete trial.runtime; })).proof.runtimeStable, false);
  });
});

/** Each validity gate of a burst-recovery trial, failed one at a time, and what the analysis reports when it fails. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { analyzeBurstTrial } from "../demo/burst-recovery-lib.ts";
import { EPOCH, attemptOf, burstFixture, changed, checkpointOf, failedGates, observedBy, recordOf, sampleAt } from "./burst-support.ts";
import type { BurstFixture } from "./burst-support.ts";

const v4 = burstFixture();
const v3 = burstFixture("short", 1, "burst-recovery-v3");
/** The gates a trial fails once `change` has been applied to it. */
const failing = (fixture: BurstFixture, change: (trial: BurstFixture) => void) => failedGates(analyzeBurstTrial(changed(fixture, change)));
const analyzed = (fixture: BurstFixture, change: (trial: BurstFixture) => void) => analyzeBurstTrial(changed(fixture, change));
const steady = (trial: BurstFixture) => trial.loadgen.classes.interactive.attemptSamples.filter((attempt) => attempt.requestId.includes("steady-"));

describe("gates on the trace and the requests", () => {
  test("the load generator must have replayed the protocol's own trace", () => {
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.trace = { hash: "another trace" }; }), ["traceMatchesProtocol"]);
    assert.deepEqual(failing(v4, (trial) => { trial.trace.hash = "edited"; }), ["traceMatchesProtocol"]);
    assert.deepEqual(failing(v4, (trial) => { trial.trace.entries[0].arrivalMs += 1; }), ["traceMatchesProtocol"]);
  });

  test("every planned request needs one attempt with both of its wall-clock times", () => {
    const dropped = analyzed(v4, (trial) => { trial.loadgen.classes.interactive.attemptSamples.pop(); });
    assert.deepEqual(failedGates(dropped), ["allAttemptsRecorded"]);
    assert.deepEqual([dropped.returnCohort.missing, dropped.returnCohort.sloGoodputRps, dropped.outcomes.at(-1)?.outcome], [1, null, "missing"]);
    assert.deepEqual(failing(v4, (trial) => { steady(trial)[0].endedAtEpochMs = null; }), ["allAttemptsRecorded"]);
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.classes.batch.attemptSamples.push(structuredClone(attemptOf(trial, "batch-steady-1"))); }),
      ["allAttemptsRecorded"]);
  });

  test("the two burst requests must be sent within 25 ms of each other, at the 60-second mark", () => {
    const late = analyzed(v4, (trial) => { attemptOf(trial, "interactive-burst-2").sentAtEpochMs += 26; });
    assert.deepEqual(failedGates(late), ["simultaneousBurst"]);
    assert.deepEqual(observedBy(late, "simultaneousBurst"), [EPOCH + 60_000, EPOCH + 60_026]);
    assert.deepEqual(failing(v4, (trial) => { attemptOf(trial, "interactive-burst-2").sentAtEpochMs += 25; }), []);
    assert.deepEqual(failing(v4, (trial) => { attemptOf(trial, "interactive-burst-1").sentAtMs = 60_251; }), ["simultaneousBurst"]);
  });

  test("without the burst nothing about the return can be judged", () => {
    const result = analyzed(v4, (trial) => { trial.loadgen.classes.interactive.attemptSamples = []; });
    assert.deepEqual(failedGates(result), ["allAttemptsRecorded", "simultaneousBurst", "threeSetupRequestsRunning", "twoBorrowedSlotsOccupied",
      "setupCompletionAndLength", "samplerIntegrity"]);
    assert.deepEqual([result.returnedAtEpochMs, result.recognitionBracket, result.restorationBracket, result.borrowedAdmissionsAfterReturn,
      result.remainingLifetimeMedianMs], [null, null, null, null, null]);
    assert.deepEqual(result.sustainedZeroBorrowed, { status: "inconclusive", bracket: null, upperDelayMs: null });
    assert.deepEqual([result.returnCohort.offered, result.returnCohort.missing, result.returnCohort.sloGoodputRps], [91, 91, null]);
    assert.deepEqual(observedBy(result, "simultaneousBurst"), [null, null]);
    assert.deepEqual(result.setup.map((request) => request.remainingStreamMs), [null, null, null]);
    assert.equal(result.diagnostics.afterSustainedZeroBorrowed.status, "inconclusive");
  });

  test("setup requests must complete at their fixed length and still be streaming at the return", () => {
    assert.deepEqual(failing(v4, (trial) => { attemptOf(trial, "batch-setup-1").outputTokensReported = false; }), ["setupCompletionAndLength"]);
    assert.deepEqual(failing(v4, (trial) => { attemptOf(trial, "batch-setup-2").outputTokens = 63; }), ["setupCompletionAndLength"]);
    assert.deepEqual(failing(v4, (trial) => { attemptOf(trial, "batch-setup-3").outcome = "censored"; }), ["setupCompletionAndLength"]);
    const early = analyzed(v4, (trial) => { attemptOf(trial, "batch-setup-3").endedAtEpochMs = EPOCH + 59_000; });
    assert.deepEqual(failedGates(early), ["setupCompletionAndLength"]);
    assert.deepEqual([early.setup[2].remainingStreamMs, early.remainingLifetimeMedianMs], [-1_000, 2_500]);
  });

  test("the generator must not have dropped arrivals, and neither class may see errors or a lost grant", () => {
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.generatorSaturated = 1; }), ["generatorHeadroom"]);
    assert.deepEqual(failing(v4, (trial) => { delete trial.loadgen.generatorSaturated; }), ["generatorHeadroom"]);
    for (const key of ["serverError", "transportError", "requestError", "upstreamReject"] as const) {
      assert.deepEqual(failing(v4, (trial) => { trial.loadgen.classes.batch[key] = 1; }), ["healthyRequestPath"], key);
    }
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.classes.interactive.localRejectGrantUnavailable = { "test-pool": 1 }; }), ["healthyRequestPath"]);
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.classes.interactive.localRejectGrantUnavailable = { "test-pool": 0 }; }), []);
    assert.deepEqual(failing(v4, (trial) => { trial.loadgen.classes.interactive.localRejectGrantUnavailable = null; }), ["healthyRequestPath"]);
  });

  test("every admitted request must have Tyr's record of its admission", () => {
    const unknown = analyzed(v4, (trial) => { steady(trial)[3].admissionId = "admission-unknown"; });
    assert.deepEqual(failedGates(unknown), ["allSuccessfulAdmissionsAttributed"]);
    assert.equal(unknown.outcomes[5].admission, null);
    assert.deepEqual(failing(v4, (trial) => { steady(trial)[3].admissionId = null; }), ["allSuccessfulAdmissionsAttributed"]);
    // A refused request has no admission to attribute.
    assert.deepEqual(failing(v4, (trial) => { Object.assign(steady(trial)[3], { admissionId: null, httpStatus: 429, outcome: "failed" }); }), []);
  });
});

describe("gates on the state at the return", () => {
  test("the engine must be seen running all three setup requests in the half second before the return", () => {
    const unseen = analyzed(v4, (trial) => {
      trial.backendEvents = trial.backendEvents.filter((event) => event.event !== "pressure" || event.atEpochMs >= EPOCH + 60_000 || event.atEpochMs < EPOCH + 59_500);
    });
    assert.deepEqual(failedGates(unseen), ["threeSetupRequestsRunning"]);
    assert.equal(observedBy(unseen, "threeSetupRequestsRunning"), null);
    const two = analyzed(v4, (trial) => { for (const event of trial.backendEvents) if (event.atEpochMs < EPOCH + 60_000) event.runningRequestIds?.pop(); });
    assert.deepEqual(failedGates(two), ["threeSetupRequestsRunning"]);
    assert.deepEqual(two.setup.map((request) => request.runningExitBracket?.lowerEpochMs), [EPOCH + 65_890, EPOCH + 65_890, EPOCH + 65_890]);
  });

  test("the sample just before the return must show two borrowed slots in use and the floor lent", () => {
    const lessBorrowed = changed(v4, (trial) => { sampleAt(trial, 59_750).classes.batch.borrowedConcurrent = 1; });
    const one = analyzeBurstTrial(lessBorrowed);
    assert.deepEqual(failedGates(one), ["twoBorrowedSlotsOccupied"]);
    assert.deepEqual(observedBy(one, "twoBorrowedSlotsOccupied"), { ...sampleAt(lessBorrowed, 59_750), epochMs: EPOCH + 59_750, sampleStartEpochMs: EPOCH + 59_749 });
    assert.deepEqual(failing(v4, (trial) => { sampleAt(trial, 59_750).classes.interactive.inFlight = 1; }), ["twoBorrowedSlotsOccupied"]);
    assert.deepEqual(failing(v4, (trial) => { sampleAt(trial, 59_750).classes.interactive.limits.protectedConcurrent = 2; }), ["twoBorrowedSlotsOccupied"]);
    const none = analyzed(v4, (trial) => { trial.managed.samples = trial.managed.samples.filter((sample) => sample.offsetMs < 59_500 || sample.offsetMs >= 60_000); });
    assert.deepEqual(failedGates(none), ["twoBorrowedSlotsOccupied"]);
    assert.equal(observedBy(none, "twoBorrowedSlotsOccupied"), null);
  });

  test("setup request 1 must hold the batch floor and requests 2 and 3 the borrowed slots", () => {
    const all = analyzed(v4, (trial) => { recordOf(trial, "batch-setup-1").resources.borrowedConcurrency = true; });
    assert.deepEqual(failedGates(all), ["exactBorrowAttribution"]);
    assert.equal(all.diagnostics.originalBorrowers.borrowedRequestCount, 3);
    assert.deepEqual(failing(v4, (trial) => { recordOf(trial, "batch-setup-3").resources.borrowedConcurrency = false; }), ["exactBorrowAttribution"]);
    const unsaid = analyzed(v4, (trial) => { Reflect.deleteProperty(recordOf(trial, "batch-setup-2").resources, "borrowedConcurrency"); });
    assert.deepEqual(failedGates(unsaid), ["exactBorrowAttribution", "provenanceComplete"]);
    assert.deepEqual([unsaid.diagnostics.originalBorrowers.attributionComplete, unsaid.remainingLifetimeMedianMs], [false, 6_000]);
  });

  test("Tyr must never lend the last interactive slot or exceed four in flight", () => {
    assert.deepEqual(failing(v4, (trial) => { sampleAt(trial, 10_000).classes.interactive.limits.protectedConcurrent = 0; }), ["nativeUnlentFloor"]);
    assert.deepEqual(failing(v4, (trial) => { sampleAt(trial, 10_000).classes.batch.inFlight = 4; }), ["nativeUnlentFloor"]);
    assert.deepEqual(failing(v4, (trial) => { sampleAt(trial, 10_000).pool.maxConcurrent = 3; }), ["nativeUnlentFloor"]);
  });
});

describe("the readiness gate before setup request 1", () => {
  test("v4 takes the load generator's checkpoint, and a stored verdict alone is not evidence", () => {
    const reasons = (change: (trial: BurstFixture) => void) => {
      const result = analyzed(v4, change);
      assert.deepEqual(failedGates(result), ["batchFloorReadyBeforeSetup"]);
      assert.equal(result.diagnostics.setupReadiness, observedBy(result, "batchFloorReadyBeforeSetup"));
      return result.diagnostics.setupReadiness?.reasons;
    };
    assert.deepEqual(reasons((trial) => { checkpointOf(trial).observations = []; }), ["no_readiness_observation_before_setup"]);
    assert.deepEqual(reasons((trial) => { checkpointOf(trial).observations[2].batchInFlight = 1; }), ["batch_request_in_flight"]);
    assert.deepEqual(reasons((trial) => { checkpointOf(trial).observations[2].batchProtectedConcurrent = 0; }), ["batch_protected_floor_not_one"]);
    assert.deepEqual(reasons((trial) => { checkpointOf(trial).status = "missed"; }), ["checkpoint_did_not_report_ready"]);
    assert.deepEqual(reasons((trial) => { delete trial.loadgen.burstSetup; }), ["no_readiness_observation_before_setup", "checkpoint_did_not_report_ready"]);
    assert.deepEqual(reasons((trial) => { recordOf(trial, "batch-setup-1").limits.admissionClasses.batch.protectedConcurrent = 0; }),
      ["setup_admission_grant_floor_not_one"]);
    assert.deepEqual(reasons((trial) => { attemptOf(trial, "batch-prime-1").endedAtEpochMs = EPOCH + 49_200; }),
      ["prime_completed_after_setup_send", "readiness_observed_before_prime_completed"]);
  });

  test("v3 takes the last sample in the half second before setup request 1 was admitted", () => {
    const readiness = (change: (trial: BurstFixture) => void, gates = ["batchFloorReadyBeforeSetup"]) => {
      const result = analyzed(v3, change);
      assert.deepEqual(failedGates(result), gates);
      return result.diagnostics.setupReadiness;
    };
    assert.deepEqual(readiness((trial) => { for (const sample of trial.managed.samples) if (sample.offsetMs < 42_000) sample.classes.batch.limits.protectedConcurrent = 0; }),
      { method: "sampler", ready: false, reasons: ["batch_protected_floor_not_one"], primeDurationMs: 200, primeEndedBeforeSetupMs: 800,
        sampledBatchInFlight: 0, sampledBatchFloor: 0, admissionGrantBatchFloor: 1 });
    assert.deepEqual(readiness((trial) => { sampleAt(trial, 41_750).classes.batch.inFlight = 1; })?.reasons, ["batch_request_in_flight"]);
    assert.deepEqual(readiness((trial) => { recordOf(trial, "batch-setup-1").limits.admissionClasses.batch.protectedConcurrent = 0; }),
      { method: "sampler", ready: false, reasons: ["setup_admission_grant_floor_not_one"], primeDurationMs: 200, primeEndedBeforeSetupMs: 800,
        sampledBatchInFlight: 0, sampledBatchFloor: 1, admissionGrantBatchFloor: 0 });
    assert.deepEqual(readiness((trial) => { attemptOf(trial, "batch-prime-1").outputTokens = 2; })?.reasons, ["prime_not_completed_with_one_reported_token"]);
    assert.deepEqual(readiness((trial) => { trial.managed.samples = trial.managed.samples.filter((sample) => sample.offsetMs < 41_500 || sample.offsetMs >= 42_000); }),
      { method: "sampler", ready: false, reasons: ["no_sample_within_500ms_before_setup_admission"], primeDurationMs: 200, primeEndedBeforeSetupMs: 800,
        sampledBatchInFlight: null, sampledBatchFloor: null, admissionGrantBatchFloor: 1 });
  });

  test("v3 names a prime that was still streaming when setup request 1 was sent", () => {
    // The 8.2 s prime of pilot 20261004T173611Z.
    const result = analyzed(v3, (trial) => { attemptOf(trial, "batch-prime-1").endedAtEpochMs = EPOCH + 49_200; });
    assert.deepEqual(failedGates(result), ["batchFloorReadyBeforeSetup"]);
    assert.deepEqual(result.diagnostics.setupReadiness, { method: "sampler", ready: false, reasons: ["prime_completed_after_setup_send"],
      primeDurationMs: 8_200, primeEndedBeforeSetupMs: -7_200, sampledBatchInFlight: 0, sampledBatchFloor: 1, admissionGrantBatchFloor: 1 });
    assert.deepEqual(observedBy(result, "batchFloorReadyBeforeSetup"), { primeEndedAtEpochMs: EPOCH + 49_200, setupAdmittedAtEpochMs: EPOCH + 42_000, sampledBatchFloor: 1 });
  });

  test("v3 says what is missing when the prime or the setup request left no attempt", () => {
    const noPrime = analyzed(v3, (trial) => { trial.loadgen.classes.batch.attemptSamples = trial.loadgen.classes.batch.attemptSamples.filter((attempt) => !attempt.requestId.includes("prime-1")); });
    assert.deepEqual(failedGates(noPrime), ["allAttemptsRecorded", "batchFloorReadyBeforeSetup"]);
    assert.deepEqual(noPrime.diagnostics.setupReadiness, { method: "sampler", ready: false, reasons: ["prime_attempt_missing"], primeDurationMs: null,
      primeEndedBeforeSetupMs: null, sampledBatchInFlight: 0, sampledBatchFloor: 1, admissionGrantBatchFloor: 1 });
    const noSetup = analyzed(v3, (trial) => { trial.loadgen.classes.batch.attemptSamples = trial.loadgen.classes.batch.attemptSamples.filter((attempt) => !attempt.requestId.includes("setup-1")); });
    assert.deepEqual(noSetup.diagnostics.setupReadiness, { method: "sampler", ready: false,
      reasons: ["setup_send_missing", "no_sample_within_500ms_before_setup_admission", "setup_admission_grant_floor_not_one"], primeDurationMs: 200,
      primeEndedBeforeSetupMs: null, sampledBatchInFlight: null, sampledBatchFloor: null, admissionGrantBatchFloor: null });
    assert.deepEqual(observedBy(noSetup, "batchFloorReadyBeforeSetup"), { primeEndedAtEpochMs: EPOCH + 41_200, setupAdmittedAtEpochMs: null, sampledBatchFloor: null });
  });
});

describe("gates on the evidence itself", () => {
  test("Tyr's provenance must be continuous and lose no record", () => {
    const skipped = analyzed(v4, (trial) => { trial.managed.samples[trial.managed.samples.length - 1].admissionProvenance.nextSequence += 1; });
    assert.deepEqual(failedGates(skipped), ["provenanceComplete"]);
    assert.deepEqual(observedBy(skipped, "provenanceComplete"), { complete: false, sequenceContinuous: false, reason: null });
    assert.deepEqual([skipped.borrowedAdmissionsAfterReturn, skipped.borrowedAdmissionsByRecognition, skipped.borrowedAdmissionsByRestoration, skipped.provenance.finalNextSequence],
      [null, null, null, 143]);
    const failedCapture = analyzed(v4, (trial) => { trial.managed.samples[trial.managed.samples.length - 1].admissionProvenance.captureFailures += 1; });
    assert.deepEqual(observedBy(failedCapture, "provenanceComplete"), { complete: false, sequenceContinuous: true, reason: "capture_failure" });
    const dropped = analyzed(v4, (trial) => { trial.managed.samples[trial.managed.samples.length - 1].admissionProvenance.dropped += 2; });
    assert.deepEqual(observedBy(dropped, "provenanceComplete"), { complete: false, sequenceContinuous: true, reason: "retention_loss" });
    const noGrant = analyzed(v4, (trial) => { recordOf(trial, "interactive-steady-9").grant.grantId = ""; });
    assert.deepEqual([failedGates(noGrant), observedBy(noGrant, "provenanceComplete")], [["provenanceComplete"], { complete: true, sequenceContinuous: true, reason: null }]);
    assert.deepEqual(failing(v4, (trial) => { recordOf(trial, "interactive-steady-9").admittedAt = "not a time"; }), ["provenanceComplete"]);
  });

  test("v3 bounds each clock's raw drift to five milliseconds", () => {
    const clocks = (change: (trial: BurstFixture) => void) => {
      const result = analyzed(v3, change);
      const observed = observedBy(result, "clockStable");
      assert.ok(observed !== null && typeof observed === "object" && "failedSources" in observed && "managed" in observed && "backend" in observed && "loadgen" in observed);
      return { failed: failedGates(result), ...observed };
    };
    const jump = clocks((trial) => { trial.managed.samples[trial.managed.samples.length - 1].clockErrorMs = 6; });
    assert.deepEqual([jump.failed, jump.failedSources], [["clockStable"], ["managed"]]);
    assert.deepEqual(jump.managed, { sampleCount: 603, nonFiniteCount: 0, minErrorMs: 0, maxErrorMs: 6, rangeMs: 6, maxRangeMs: 5, timestampField: "epochMs",
      timedSampleCount: 603, captureDurationMs: 150_500, fittedDriftPpm: 0.3953741227636651, residualRangeMs: 5.999901156469308, passed: false });
    // The gate bounds drift, not offset.
    assert.deepEqual(clocks((trial) => { for (const sample of trial.managed.samples) sample.clockErrorMs = 6; }).failed, []);
    assert.deepEqual(clocks((trial) => { trial.managed.samples[trial.managed.samples.length - 1].clockErrorMs = 5; }).failed, []);
    const lost = clocks((trial) => { Reflect.deleteProperty(trial.backendEvents[trial.backendEvents.length - 1], "clockErrorMs"); });
    assert.deepEqual([lost.failed, lost.failedSources], [["clockStable"], ["backend"]]);
    const offset = clocks((trial) => { trial.loadgen.backendClockErrorMs = -6; });
    assert.deepEqual([offset.failedSources, offset.loadgen], [["loadgen"], { backendClockErrorMs: -6, maxAbsoluteErrorMs: 5, passed: false }]);
    const unread = clocks((trial) => { delete trial.loadgen.backendClockErrorMs; });
    assert.deepEqual([unread.failedSources, unread.loadgen], [["loadgen"], { backendClockErrorMs: null, maxAbsoluteErrorMs: 5, passed: false }]);
  });

  test("v3 fits a smooth drift for description, and the fit cannot rescue the raw range", () => {
    const result = analyzed(v3, (trial) => { for (const sample of trial.managed.samples) sample.clockErrorMs = sample.offsetMs * 40 / 1_000_000; });
    const observed = observedBy(result, "clockStable");
    assert.ok(observed !== null && typeof observed === "object" && "managed" in observed);
    const managed = observed.managed;
    assert.ok(managed !== null && typeof managed === "object" && "fittedDriftPpm" in managed && "residualRangeMs" in managed && "rangeMs" in managed && "passed" in managed);
    assert.ok(Math.abs(Number(managed.fittedDriftPpm) - 40) < 0.000_01);
    assert.ok(Number(managed.residualRangeMs) < 0.000_01);
    assert.deepEqual([managed.rangeMs, managed.passed, failedGates(result)], [6.02, false, ["clockStable"]]);
  });

  test("v3 fails a clock source that left no readings", () => {
    const result = analyzed(v3, (trial) => { trial.backendEvents = [trial.backendEvents[0]]; });
    const observed = observedBy(result, "clockStable");
    assert.ok(observed !== null && typeof observed === "object" && "backend" in observed);
    assert.deepEqual(observed.backend, { sampleCount: 0, nonFiniteCount: 0, minErrorMs: null, maxErrorMs: null, rangeMs: null, maxRangeMs: 5,
      timestampField: "atEpochMs", timedSampleCount: 0, captureDurationMs: null, fittedDriftPpm: null, residualRangeMs: null, passed: false });
    assert.deepEqual(failedGates(result), ["threeSetupRequestsRunning", "clockStable"]);
  });

  test("v4 needs its clock capture and both preflights", () => {
    const uncaptured = analyzed(v4, (trial) => { delete trial.managed.burstTiming; });
    assert.deepEqual(failedGates(uncaptured), ["clockStable"]);
    const observed = observedBy(uncaptured, "clockStable");
    assert.ok(observed !== null && typeof observed === "object" && "failedSources" in observed && "captureErrors" in observed);
    assert.deepEqual([observed.failedSources, observed.captureErrors], [["managed", "tyr", "latchflo", "capture_errors"], ["missing_capture"]]);
    assert.deepEqual(failing(v4, (trial) => { delete trial.preflight; }), ["preflightReady"]);
    assert.deepEqual(failing(v4, (trial) => { trial.backendEvents[0].schemaVersion = 3; }), ["observerInstalled"]);
    assert.deepEqual(failing(v3, (trial) => { delete trial.backendEvents[0].schedulerSourceSha256; }), ["observerInstalled"]);
  });

  test("the sampler must cover the return window to its end with no gap over 750 ms", () => {
    const gapped = analyzed(v4, (trial) => { trial.managed.samples = trial.managed.samples.filter((sample) => sample.offsetMs < 148_000 || sample.offsetMs > 150_000); });
    assert.deepEqual(failedGates(gapped), ["samplerIntegrity"]);
    assert.deepEqual(observedBy(gapped, "samplerIntegrity"), { sampleCount: 594, returnWindowSampleCount: 352, endpointObserved: true, errorCount: 0,
      maxAllowedGapMs: 750, maxGapMs: 2_500, gapsOverLimit: [{ lowerEpochMs: EPOCH + 147_750, upperEpochMs: EPOCH + 150_250, gapMs: 2_500 }] });
    assert.deepEqual([gapped.sustainedZeroBorrowed.status, gapped.diagnostics.afterSustainedZeroBorrowed.status, gapped.diagnostics.afterSustainedZeroBorrowed.outcomes],
      ["observed", "inconclusive", null]);
    const short = analyzed(v4, (trial) => { trial.managed.samples = trial.managed.samples.filter((sample) => sample.offsetMs < 150_000); });
    assert.deepEqual(failedGates(short), ["samplerIntegrity"]);
    assert.deepEqual([short.sustainedZeroBorrowed, observedBy(short, "samplerIntegrity")], [{ status: "inconclusive", bracket: null, upperDelayMs: null },
      { sampleCount: 600, returnWindowSampleCount: 360, endpointObserved: false, errorCount: 0, maxAllowedGapMs: 750, maxGapMs: 250, gapsOverLimit: [] }]);
    assert.deepEqual(failing(v4, (trial) => { trial.managed.errors = ["poll failed"]; }), ["samplerIntegrity"]);
    assert.deepEqual(failedGates(analyzeBurstTrial({ ...v4, managed: { samples: v4.managed.samples, burstTiming: v4.managed.burstTiming } })), ["samplerIntegrity"]);
  });

  test("the arm must have run vLLM's priority scheduler on the pinned KV pool, with complete telemetry", () => {
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.runtimeIdentity = { schedulingPolicy: "fcfs" }; }), ["runtimeAndEngine"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.vllm = { ...trial.armSummary.vllm, cacheConfig: { numGpuBlocks: 321, blockSize: 16 } }; }), ["runtimeAndEngine"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.vllm = { ...trial.armSummary.vllm, cacheConfig: { numGpuBlocks: 320, blockSize: 32 } }; }), ["runtimeAndEngine"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.vllm = { ...trial.armSummary.vllm, scrapeErrors: ["timeout"] }; }), ["hostAndEngineTelemetry"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.vllm = { ...trial.armSummary.vllm, missingRequiredMetrics: ["ttft"] }; }), ["hostAndEngineTelemetry"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.hostProcess = { sampleCount: 0, errors: [] }; }), ["hostAndEngineTelemetry"]);
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.hostProcess = { sampleCount: 1, errors: ["ps failed"] }; }), ["hostAndEngineTelemetry"]);
    for (const pressure of [{ sampleCount: 0 }, { errors: ["vm_stat failed"] }, { pressureSamples: { critical: 1 } }, { swapoutMiBDuringArm: 257 }, { swapoutMiBDuringArm: null }]) {
      assert.deepEqual(failing(v4, (trial) => { trial.armSummary.hostPressure = { ...trial.armSummary.hostPressure, ...pressure }; }), ["hostAndEngineTelemetry"], JSON.stringify(pressure));
    }
    assert.deepEqual(failing(v4, (trial) => { trial.armSummary.hostPressure = { ...trial.armSummary.hostPressure, swapoutMiBDuringArm: 256 }; }), []);
    assert.deepEqual(failedGates(analyzeBurstTrial({ ...v4, armSummary: null })), ["runtimeAndEngine", "hostAndEngineTelemetry"]);
    assert.deepEqual(failedGates(analyzeBurstTrial({ ...v4, armSummary: { runtimeIdentity: { schedulingPolicy: "priority" } } })), ["runtimeAndEngine", "hostAndEngineTelemetry"]);
  });
});

describe("what a valid trial observed", () => {
  test("separates each way a returning request can miss the SLO", () => {
    const result = analyzed(v4, (trial) => {
      const requests = steady(trial);
      requests[0].firstTokenAtMs = requests[0].sentAtMs + 5_001;
      requests[0].endedAtMs = requests[0].sentAtMs + 6_000;
      requests[1].endedAtMs = requests[1].sentAtMs + 30_001;
      requests[2].firstTokenAtMs = requests[2].sentAtMs + 5_001;
      requests[2].endedAtMs = requests[2].sentAtMs + 30_001;
      requests[3].firstTokenAtMs = null;
      requests[4].outcome = "censored";
      Object.assign(requests[5], { outcome: "failed", httpStatus: 500 });
      Object.assign(requests[6], { outcome: "failed", httpStatus: 504, admissionReason: "timeout" });
      // Exactly on both limits still meets the SLO.
      requests[7].firstTokenAtMs = requests[7].sentAtMs + 5_000;
      requests[7].endedAtMs = requests[7].sentAtMs + 30_000;
      trial.loadgen.classes.interactive.attemptSamples = trial.loadgen.classes.interactive.attemptSamples.filter((attempt) => attempt !== requests[8]);
    });
    assert.deepEqual(result.returnCohort, { offered: 91, completed: 86, rejected: 2, censored: 1, failed: 1, missing: 1, sloMet: 82,
      rejectionReasons: { concurrency_limit: 1, timeout: 1 }, sloMetShareOfCompleted: 82 / 86,
      sloMisses: { total: 9, rejected: 2, completed: { total: 4, ttftOnly: 1, latencyOnly: 1, both: 1, missingTiming: 1 }, failed: 1, censored: 1, missing: 1 },
      arrivalWindowMs: 90_000, sloGoodputRps: null });
    assert.deepEqual([result.diagnostics.afterSustainedZeroBorrowed.status, result.diagnostics.afterSustainedZeroBorrowed.missingSendCount,
      result.diagnostics.afterSustainedZeroBorrowed.outcomes], ["inconclusive", 1, null]);
  });

  test("a refusal without a stated reason is counted as unknown", () => {
    const result = analyzed(v4, (trial) => { Object.assign(steady(trial)[0], { outcome: "failed", httpStatus: 429, admissionId: null, admissionReason: undefined }); });
    assert.deepEqual(result.returnCohort.rejectionReasons, { concurrency_limit: 1, unknown: 1 });
  });

  test("borrowing that never ends is right-censored, and the trial stays valid", () => {
    const result = analyzed(v4, (trial) => { for (const sample of trial.managed.samples) sample.classes.batch.borrowedConcurrent = 2; });
    assert.equal(result.valid, true);
    assert.deepEqual(result.sustainedZeroBorrowed, { status: "right_censored", bracket: null, upperDelayMs: null });
    assert.deepEqual([result.diagnostics.afterSustainedZeroBorrowed.status, result.diagnostics.afterSustainedZeroBorrowed.startEpochMs,
      result.diagnostics.afterSustainedZeroBorrowed.arrivalWindowMs, result.diagnostics.afterSustainedZeroBorrowed.outcomes, result.diagnostics.originalBorrowers.afterAccountingZeroMs],
      ["right_censored", null, null, null, null]);
  });

  test("zero borrowed must hold to the end of the window to count", () => {
    const late = analyzed(v4, (trial) => { for (const sample of trial.managed.samples) sample.classes.batch.borrowedConcurrent = sample.offsetMs < 104_000 ? 2 : 0; });
    assert.deepEqual([late.valid, late.sustainedZeroBorrowed.upperDelayMs, late.diagnostics.afterSustainedZeroBorrowed.arrivalWindowMs], [true, 44_000, 46_000]);
    const relapse = analyzed(v4, (trial) => { sampleAt(trial, 120_000).classes.batch.borrowedConcurrent = 1; });
    assert.deepEqual([relapse.sustainedZeroBorrowed.upperDelayMs, relapse.sustainedZeroBorrowed.bracket?.lowerEpochMs], [60_250, EPOCH + 119_989]);
    const immediate = analyzed(v3, (trial) => { for (const sample of trial.managed.samples) if (sample.offsetMs >= 60_000) sample.classes.batch.borrowedConcurrent = 0; });
    assert.deepEqual(immediate.sustainedZeroBorrowed, { status: "observed", bracket: { lowerEpochMs: EPOCH + 59_749, upperEpochMs: EPOCH + 60_000 }, upperDelayMs: 0 });
  });

  test("counts borrowed admissions after the return against each bracket", () => {
    const refill = analyzed(v4, (trial) => {
      for (const event of trial.managed.samples[trial.managed.samples.length - 1].admissionProvenance.events) {
        if (event.admissionClass === "batch" && Date.parse(event.admittedAt) > EPOCH + 61_000) event.resources.borrowedConcurrency = true;
      }
    });
    assert.equal(refill.valid, true);
    assert.deepEqual([refill.borrowedAdmissionsAfterReturn?.length, refill.borrowedAdmissionsByRecognition, refill.borrowedAdmissionsByRestoration],
      [44, { definitelyBefore: 0, withinBracket: 0, definitelyAfter: 44 }, { definitelyBefore: 0, withinBracket: 0, definitelyAfter: 44 }]);
    const inside = analyzed(v4, (trial) => { recordOf(trial, "batch-steady-1").admittedAt = new Date(EPOCH + 60_600).toISOString(); recordOf(trial, "batch-steady-1").resources.borrowedConcurrency = true; });
    assert.deepEqual([inside.borrowedAdmissionsByRecognition, inside.borrowedAdmissionsByRestoration],
      [{ definitelyBefore: 0, withinBracket: 0, definitelyAfter: 1 }, { definitelyBefore: 0, withinBracket: 1, definitelyAfter: 0 }]);
  });

  test("v4 counts an admission within the timing budget of the return, and v3 does not", () => {
    const nearReturn = (trial: BurstFixture) => { recordOf(trial, "batch-setup-3").admittedAt = new Date(EPOCH + 59_995).toISOString(); };
    const wide = analyzed(v4, nearReturn);
    assert.deepEqual([wide.borrowedAdmissionsAfterReturn?.length, wide.borrowedAdmissionsByRestoration], [1, { definitelyBefore: 1, withinBracket: 0, definitelyAfter: 0 }]);
    assert.equal(wide.borrowedAdmissionsAfterReturn?.[0].atEpochMs, EPOCH + 59_995);
    const plain = analyzed(v3, nearReturn);
    assert.deepEqual([plain.borrowedAdmissionsAfterReturn, plain.borrowedAdmissionsByRestoration], [[], { definitelyBefore: 0, withinBracket: 0, definitelyAfter: 0 }]);
  });

  test("attaches the scheduler's first sight and first run of a request to its outcome", () => {
    const result = analyzed(v4, (trial) => {
      trial.backendEvents.push({ event: "enqueued", atEpochMs: EPOCH + 60_001, clockErrorMs: 0, requestId: "moflux-bench-interactive-burst-1-a1" },
        { event: "first_scheduled", atEpochMs: EPOCH + 60_050, clockErrorMs: 0, requestId: "moflux-bench-interactive-burst-1-a1", scheduledTokens: 32 });
    });
    assert.deepEqual([result.outcomes[0].enqueued, result.outcomes[0].firstScheduled, result.outcomes[1].enqueued],
      [{ event: "enqueued", atEpochMs: EPOCH + 60_001, clockErrorMs: 0, requestId: "moflux-bench-interactive-burst-1-a1" },
        { event: "first_scheduled", atEpochMs: EPOCH + 60_050, clockErrorMs: 0, requestId: "moflux-bench-interactive-burst-1-a1", scheduledTokens: 32 }, null]);
  });

  test("a trial with no telemetry at all fails closed", () => {
    const result = analyzeBurstTrial({ ...v3, managed: null, loadgen: null, armSummary: null, backendEvents: [] });
    assert.equal(result.valid, false);
    assert.deepEqual(failedGates(result), ["traceMatchesProtocol", "allAttemptsRecorded", "simultaneousBurst", "threeSetupRequestsRunning", "twoBorrowedSlotsOccupied",
      "batchFloorReadyBeforeSetup", "exactBorrowAttribution", "setupCompletionAndLength", "provenanceComplete", "clockStable", "samplerIntegrity", "observerInstalled",
      "runtimeAndEngine", "generatorHeadroom", "healthyRequestPath", "hostAndEngineTelemetry"]);
    assert.deepEqual([result.returnedAtEpochMs, result.horizonEpochMs, result.provenance.reason, result.returnCohort.missing], [null, null, "no_samples", 91]);
    assert.deepEqual(observedBy(result, "samplerIntegrity"), { sampleCount: 0, returnWindowSampleCount: 0, endpointObserved: false, errorCount: null,
      maxAllowedGapMs: 750, maxGapMs: null, gapsOverLimit: [] });
  });
});

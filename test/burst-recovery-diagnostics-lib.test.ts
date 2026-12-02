import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { summarizeBurstEnginePressure, summarizeOriginalBorrowers } from "../demo/burst-recovery-diagnostics-lib.ts";
import type { BurstSetupRequest } from "../demo/burst-recovery-diagnostics-lib.ts";

const request = (requestId: string, borrowedConcurrency: boolean, endedAtEpochMs: number, outcome = "completed"): BurstSetupRequest =>
  ({ requestId, admission: { resources: { borrowedConcurrency } }, attempt: { outcome, endedAtEpochMs } });

const setup = [request("owned", false, 108_000), request("borrowed-a", true, 110_000), request("borrowed-b", true, 115_000)];

const pressureEvents = [
  { event: "pressure", atEpochMs: 99_500, kvUsage: 0.8, runningRequestIds: ["borrowed-a", "borrowed-b"], waitingRequestIds: [] },
  { event: "pressure", atEpochMs: 100_200, kvUsage: 1, runningRequestIds: ["borrowed-b"], waitingRequestIds: ["borrowed-a"] },
  { event: "other", atEpochMs: 100_300, kvUsage: 1 },
  { event: "pressure", atEpochMs: 100_400, kvUsage: 0.9 },
  { event: "pressure", atEpochMs: 100_600, kvUsage: 0.7, runningRequestIds: ["borrowed-a", "borrowed-b"], waitingRequestIds: [] },
  { event: "pressure", atEpochMs: 100_800, kvUsage: 1.1, runningRequestIds: ["borrowed-a"], waitingRequestIds: ["borrowed-b"] },
  { event: "pressure", atEpochMs: "100900", kvUsage: "1", runningRequestIds: "borrowed-a", waitingRequestIds: [] },
  { event: "pressure", kvUsage: 1 },
  { event: "pressure", atEpochMs: 101_000, kvUsage: 1, runningRequestIds: ["borrowed-a", "borrowed-b"], waitingRequestIds: [] },
];

const noPressure = {
  pressureSampleCount: 0, validKvSampleCount: 0, missingOrInvalidKvSampleCount: 0, maxKvUsage: null,
  saturationSampleCount: null, firstSaturationAtEpochMs: null,
};
const wholeCapture = {
  pressureSampleCount: 8, validKvSampleCount: 6, missingOrInvalidKvSampleCount: 2, maxKvUsage: 1,
  saturationSampleCount: 3, firstSaturationAtEpochMs: 100_200,
};

describe("summarizeOriginalBorrowers", () => {
  test("follows the requests that were admitted on borrowed slots", () => {
    assert.deepEqual(summarizeOriginalBorrowers({ setup, returnedAtEpochMs: 100_000, accountingZeroEpochMs: 105_000 }), {
      attributionComplete: true,
      borrowedRequestCount: 2,
      completedCount: 2,
      allStreamsCompleted: true,
      lastCompletedAtEpochMs: 115_000,
      lastCompletionDelayMs: 15_000,
      afterAccountingZeroMs: 10_000,
      borrowers: [
        { requestId: "borrowed-a", outcome: "completed", completedAtEpochMs: 110_000, remainingStreamMs: 10_000 },
        { requestId: "borrowed-b", outcome: "completed", completedAtEpochMs: 115_000, remainingStreamMs: 15_000 },
      ],
    });
  });

  test("a borrower that has not completed leaves the last completion unknown", () => {
    const censored = [setup[0], setup[1], request("borrowed-b", true, 115_000, "censored")];
    const summary = summarizeOriginalBorrowers({ setup: censored, returnedAtEpochMs: 100_000, accountingZeroEpochMs: 105_000 });
    assert.deepEqual(
      [summary.completedCount, summary.allStreamsCompleted, summary.lastCompletedAtEpochMs, summary.lastCompletionDelayMs, summary.afterAccountingZeroMs],
      [1, false, null, null, null],
    );
    assert.deepEqual(summary.borrowers[1], { requestId: "borrowed-b", outcome: "censored", completedAtEpochMs: null, remainingStreamMs: null });
  });

  test("a request that does not say whether it borrowed makes attribution incomplete", () => {
    const unattributed = [setup[0], setup[1], { requestId: "borrowed-b", admission: { resources: {} }, attempt: { outcome: "completed", endedAtEpochMs: 115_000 } }];
    const summary = summarizeOriginalBorrowers({ setup: unattributed });
    assert.deepEqual([summary.attributionComplete, summary.borrowedRequestCount, summary.allStreamsCompleted, summary.lastCompletedAtEpochMs], [false, 1, false, null]);
    assert.equal(summary.borrowers[0].remainingStreamMs, null);
  });

  test("an admission record is read as Tyr sent it, and one that is not a record says nothing", () => {
    const attempt = { outcome: "completed", endedAtEpochMs: 115_000 };
    for (const admission of [undefined, null, "borrowed", 1, [], { resources: null }, { resources: "borrowed" }, { resources: { borrowedConcurrency: "true" } },
      { resources: { borrowedConcurrency: 1 } }]) {
      const summary = summarizeOriginalBorrowers({ setup: [setup[1], { requestId: "unsaid", admission, attempt }] });
      assert.deepEqual([summary.attributionComplete, summary.borrowedRequestCount], [false, 1], JSON.stringify(admission));
    }
    // Fields beside the borrowing flag are carried without being read.
    const record = { sequence: 7, grant: { grantId: "grant" }, resources: { borrowedConcurrency: true, borrowedTokens: 512 } };
    assert.deepEqual(summarizeOriginalBorrowers({ setup: [{ requestId: "recorded", admission: record, attempt }] }).borrowers.map((borrower) => borrower.requestId), ["recorded"]);
  });

  test("a borrower without a completed attempt is counted but has no completion time", () => {
    const summary = summarizeOriginalBorrowers({
      returnedAtEpochMs: 100_000,
      setup: [
        { requestId: "no-attempt", admission: { resources: { borrowedConcurrency: true } } },
        { requestId: "null-end", admission: { resources: { borrowedConcurrency: true } }, attempt: { outcome: "completed", endedAtEpochMs: null } },
        { requestId: "no-outcome", admission: { resources: { borrowedConcurrency: true } }, attempt: {} },
        { requestId: "no-admission" },
        { requestId: "null-admission", admission: null },
        { requestId: "null-resources", admission: { resources: null } },
      ],
    });
    assert.deepEqual([summary.attributionComplete, summary.borrowedRequestCount, summary.completedCount, summary.allStreamsCompleted], [false, 3, 0, false]);
    assert.deepEqual(summary.borrowers, [
      { requestId: "no-attempt", outcome: "missing", completedAtEpochMs: null, remainingStreamMs: null },
      { requestId: "null-end", outcome: "completed", completedAtEpochMs: null, remainingStreamMs: null },
      { requestId: "no-outcome", outcome: "missing", completedAtEpochMs: null, remainingStreamMs: null },
    ]);
  });

  test("times that were not observed leave the differences unknown", () => {
    for (const times of [{ returnedAtEpochMs: null, accountingZeroEpochMs: null }, { returnedAtEpochMs: NaN, accountingZeroEpochMs: Infinity }, {}]) {
      const summary = summarizeOriginalBorrowers({ setup, ...times });
      assert.deepEqual([summary.lastCompletedAtEpochMs, summary.lastCompletionDelayMs, summary.afterAccountingZeroMs], [115_000, null, null]);
      assert.deepEqual(summary.borrowers.map((borrower) => borrower.remainingStreamMs), [null, null]);
    }
  });

  test("a completion before the return is a negative delay, and no borrowers means none completed", () => {
    const early = summarizeOriginalBorrowers({ setup: [setup[1]], returnedAtEpochMs: 120_000, accountingZeroEpochMs: 130_000 });
    assert.deepEqual([early.lastCompletedAtEpochMs, early.lastCompletionDelayMs, early.afterAccountingZeroMs], [110_000, -10_000, -20_000]);
    const owned = summarizeOriginalBorrowers({ setup: [setup[0]], returnedAtEpochMs: 100_000, accountingZeroEpochMs: 105_000 });
    assert.deepEqual([owned.attributionComplete, owned.borrowedRequestCount, owned.allStreamsCompleted, owned.lastCompletedAtEpochMs], [true, 0, false, null]);
    for (const empty of [summarizeOriginalBorrowers(), summarizeOriginalBorrowers({}), summarizeOriginalBorrowers({ setup: [] })]) {
      assert.deepEqual(empty, {
        attributionComplete: false, borrowedRequestCount: 0, completedCount: 0, allStreamsCompleted: false,
        lastCompletedAtEpochMs: null, lastCompletionDelayMs: null, afterAccountingZeroMs: null, borrowers: [],
      });
    }
  });
});

describe("summarizeBurstEnginePressure", () => {
  test("summarizes the capture, the return window and the borrowers' scheduler transitions", () => {
    const pressure = summarizeBurstEnginePressure({
      setup, returnedAtEpochMs: 100_000, horizonEpochMs: 101_000,
      armSummary: { vllm: { preemptions: { start: 3, end: 4, delta: 1 } } },
      backendEvents: pressureEvents,
    });
    assert.deepEqual(pressure, {
      saturationThreshold: 1,
      capture: wholeCapture,
      returnWindow: {
        pressureSampleCount: 4, validKvSampleCount: 3, missingOrInvalidKvSampleCount: 1, maxKvUsage: 1,
        saturationSampleCount: 1, firstSaturationAtEpochMs: 100_200, firstSaturationDelayMs: 200,
      },
      preemptionsDuringArm: { start: 3, end: 4, delta: 1 },
      originalBorrowerTransitions: {
        identitySampleCount: 3,
        runningToWaitingCount: 2,
        waitingToRunningCount: 0,
        transitions: [
          { requestId: "borrowed-a", from: "running", to: "waiting", lowerEpochMs: 99_500, upperEpochMs: 100_200 },
          { requestId: "borrowed-b", from: "running", to: "waiting", lowerEpochMs: 100_600, upperEpochMs: 100_800 },
        ],
      },
    });
    assert.deepEqual(Object.keys(pressure), ["saturationThreshold", "capture", "returnWindow", "preemptionsDuringArm", "originalBorrowerTransitions"]);
  });

  test("a wider window sees the return to running, whatever order the events arrive in", () => {
    for (const backendEvents of [pressureEvents, [...pressureEvents].reverse()]) {
      const pressure = summarizeBurstEnginePressure({ setup, backendEvents, returnedAtEpochMs: 0, horizonEpochMs: 200_000 });
      assert.deepEqual(pressure.returnWindow, {
        pressureSampleCount: 6, validKvSampleCount: 5, missingOrInvalidKvSampleCount: 1, maxKvUsage: 1,
        saturationSampleCount: 2, firstSaturationAtEpochMs: 100_200, firstSaturationDelayMs: 100_200,
      });
      assert.deepEqual(pressure.originalBorrowerTransitions, {
        identitySampleCount: 5,
        runningToWaitingCount: 2,
        waitingToRunningCount: 1,
        transitions: [
          { requestId: "borrowed-a", from: "running", to: "waiting", lowerEpochMs: 99_500, upperEpochMs: 100_200 },
          { requestId: "borrowed-b", from: "running", to: "waiting", lowerEpochMs: 100_600, upperEpochMs: 100_800 },
          { requestId: "borrowed-b", from: "waiting", to: "running", lowerEpochMs: 100_800, upperEpochMs: 101_000 },
        ],
      });
    }
  });

  test("without a known window there is a capture summary and nothing else", () => {
    for (const window of [{}, { returnedAtEpochMs: 101_000, horizonEpochMs: 100_000 }, { returnedAtEpochMs: 100_000, horizonEpochMs: 100_000 }, { returnedAtEpochMs: null, horizonEpochMs: 101_000 }]) {
      const pressure = summarizeBurstEnginePressure({ setup, backendEvents: pressureEvents, ...window });
      assert.deepEqual(pressure.capture, wholeCapture);
      assert.deepEqual([pressure.returnWindow, pressure.originalBorrowerTransitions], [null, null]);
    }
  });

  test("no pressure samples is unknown pressure, not zero pressure", () => {
    const absent = summarizeBurstEnginePressure({ returnedAtEpochMs: 100_000, horizonEpochMs: 101_000 });
    assert.deepEqual(absent, {
      saturationThreshold: 1,
      capture: noPressure,
      returnWindow: { ...noPressure, firstSaturationDelayMs: null },
      preemptionsDuringArm: { start: null, end: null, delta: null },
      originalBorrowerTransitions: { identitySampleCount: 0, runningToWaitingCount: null, waitingToRunningCount: null, transitions: [] },
    });
    for (const nothing of [summarizeBurstEnginePressure(), summarizeBurstEnginePressure({})]) {
      assert.deepEqual([nothing.capture, nothing.returnWindow, nothing.originalBorrowerTransitions], [noPressure, null, null]);
    }
  });

  test("KV usage outside 0 to 1 is not a usable sample", () => {
    const pressure = summarizeBurstEnginePressure({
      returnedAtEpochMs: 1, horizonEpochMs: 10, armSummary: { vllm: null },
      backendEvents: [{ event: "pressure", atEpochMs: 5, kvUsage: 0 }, { event: "pressure", atEpochMs: 6, kvUsage: -0.1 }, { event: "pressure", atEpochMs: 7, kvUsage: NaN }],
    });
    const summary = { pressureSampleCount: 3, validKvSampleCount: 1, missingOrInvalidKvSampleCount: 2, maxKvUsage: 0, saturationSampleCount: 0, firstSaturationAtEpochMs: null };
    assert.deepEqual(pressure.capture, summary);
    assert.deepEqual(pressure.returnWindow, { ...summary, firstSaturationDelayMs: null });
    const untimed = summarizeBurstEnginePressure({ armSummary: {}, backendEvents: [{ event: "pressure" }, {}, { event: null }] });
    assert.deepEqual(untimed.capture, { ...noPressure, pressureSampleCount: 1, missingOrInvalidKvSampleCount: 1 });
  });

  test("reports only the preemption counts that are real numbers", () => {
    const counts = (preemptions: { start?: unknown; end?: unknown; delta?: unknown } | null) =>
      summarizeBurstEnginePressure({ armSummary: { vllm: { preemptions } } }).preemptionsDuringArm;
    assert.deepEqual(counts({ start: "3", end: null, delta: -1 }), { start: null, end: null, delta: null });
    assert.deepEqual(counts({ delta: 0 }), { start: null, end: null, delta: 0 });
    assert.deepEqual(counts({ start: 1.5, end: Infinity, delta: "2" }), { start: 1.5, end: null, delta: null });
    assert.deepEqual(counts(null), { start: null, end: null, delta: null });
    assert.deepEqual(summarizeBurstEnginePressure({ armSummary: null }).preemptionsDuringArm, { start: null, end: null, delta: null });
  });
});

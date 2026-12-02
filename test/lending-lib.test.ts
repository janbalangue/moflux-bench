import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  lendingComparison,
  lendingMetrics,
  peakActiveInWindow,
  percentile,
  windowedInteractive,
} from "../demo/lending-lib.ts";
import type { InteractiveSample, LendingBatchSummary, LendingSummary } from "../demo/lending-lib.ts";

const ENVELOPE = 32;
const INTERACTIVE_CEILING = 28;
const BATCH_ARRIVAL_MS = 15_000;
const RUN_END_MS = 45_000;

/** Interactive completions at a steady rate. */
function interactiveSamples({ ratePerSec, latencyMs, fromMs = 0, toMs = RUN_END_MS }: {
  ratePerSec: number; latencyMs: number; fromMs?: number; toMs?: number;
}): InteractiveSample[] {
  const samples = [];
  for (let t = fromMs; t < toMs; t += Math.round(1000 / ratePerSec)) {
    samples.push({ offsetMs: t, latencyMs, ttftMs: Math.round(latencyMs / 4) });
  }
  return samples;
}

function runSummary({ idleRate, contendedRate, batch }: {
  idleRate: number; contendedRate: number; batch?: LendingBatchSummary;
}): LendingSummary {
  return {
    classes: {
      interactive: {
        samples: [
          ...interactiveSamples({ ratePerSec: idleRate, latencyMs: 3000, toMs: BATCH_ARRIVAL_MS }),
          ...interactiveSamples({ ratePerSec: contendedRate, latencyMs: 5000, fromMs: BATCH_ARRIVAL_MS }),
        ],
      },
      batch,
    },
  };
}

/** Per-second occupancy: `idle` before batch arrives, `contended` after. */
const buckets = (idle: number, contended: number) =>
  Array.from({ length: 45 }, (_, second) => second * 1000 < BATCH_ARRIVAL_MS ? idle : contended);

const servedBatch = { success: 12, firstAttemptAtMs: 15_100, firstResponseHeadersAtMs: 15_300, firstSuccessAtMs: 15_400, responseHeadersGapMs: 200, firstSuccessGapMs: 300 };
const starvedBatch = { success: 0, firstAttemptAtMs: 15_100, firstResponseHeadersAtMs: null, firstSuccessAtMs: null, responseHeadersGapMs: null, firstSuccessGapMs: null };
const emittedWindows = {
  boundaryMs: BATCH_ARRIVAL_MS,
  idle: { completed: 90, goodputRps: 6, p50Ms: 3000, p95Ms: 4000, ttftP50Ms: 700 },
  contended: { completed: 120, goodputRps: 4, p50Ms: 5000, p95Ms: 8000, ttftP50Ms: 900 },
};
const noCompletions = { completed: 0, goodputRps: 0, p50Ms: null, p95Ms: null, ttftP50Ms: null };

const metricsFor = (summary: LendingSummary | null, peakActiveBySecond: unknown[] | null = buckets(32, 32)) => lendingMetrics({
  summary, peakActiveBySecond, batchArrivalMs: BATCH_ARRIVAL_MS, runEndMs: RUN_END_MS,
  interactiveCeiling: INTERACTIVE_CEILING, envelope: ENVELOPE,
});

describe("peakActiveInWindow", () => {
  const b = buckets(32, 28);

  test("scores only the seconds the window covers", () => {
    assert.equal(peakActiveInWindow(b, 0, BATCH_ARRIVAL_MS), 32);
    assert.equal(peakActiveInWindow(b, BATCH_ARRIVAL_MS, RUN_END_MS), 28);
    assert.equal(peakActiveInWindow(b, 0, 500), 32);
    assert.equal(peakActiveInWindow(b, 14_999, 15_001), 32);
    assert.equal(peakActiveInWindow(b, -5000, 2000), 32);
  });

  test("reads each bucket as a number, and a missing one as zero", () => {
    assert.equal(peakActiveInWindow([1, "7", null, undefined, "x", 3], 0, 6000), 7);
  });

  test("has no answer without buckets or without a window", () => {
    assert.equal(peakActiveInWindow([], 0, 1000), null);
    assert.equal(peakActiveInWindow(null, 0, 1), null);
    assert.equal(peakActiveInWindow(undefined, 0, 1), null);
    assert.equal(peakActiveInWindow(b, 5000, 5000), null);
    assert.equal(peakActiveInWindow(b, 100_000, 200_000), null);
    assert.equal(peakActiveInWindow(b, NaN, 5), null);
    assert.equal(peakActiveInWindow(b, 0, Infinity), null);
    assert.equal(peakActiveInWindow(b, 0, null), null);
    assert.equal(peakActiveInWindow(b, undefined, 5), null);
    assert.equal(peakActiveInWindow([2, 9], 5000, 4000), null);
  });
});

describe("percentile", () => {
  test("picks an actual observation, rounded to one place", () => {
    assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
    assert.equal(percentile([10, 20], 0.95), 20);
    assert.equal(percentile([3, 1, 2], 0), 1);
    assert.equal(percentile([3, 1, 2], 1), 3);
    assert.equal(percentile([1.05, 2.25], 0.5), 1.1);
    assert.equal(percentile([5], 2), 5);
  });

  test("no samples means no percentile", () => {
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile(null, 0.5), null);
    assert.equal(percentile(undefined, 0.5), null);
  });
});

describe("windowedInteractive", () => {
  test("splits raw samples at batch arrival", () => {
    assert.deepEqual(windowedInteractive(runSummary({ idleRate: 6, contendedRate: 4, batch: servedBatch }), BATCH_ARRIVAL_MS, RUN_END_MS), {
      idle: { completed: 90, goodputRps: 6, p50Ms: 3000, p95Ms: 3000, ttftP50Ms: 750 },
      contended: { completed: 120, goodputRps: 4, p50Ms: 5000, p95Ms: 5000, ttftP50Ms: 1250 },
    });
  });

  test("prefers the load generator's own windows when their boundary matches", () => {
    const pruned = {
      classes: {
        interactive: { samples: interactiveSamples({ ratePerSec: 4, latencyMs: 5000, fromMs: BATCH_ARRIVAL_MS }), windows: emittedWindows },
        batch: servedBatch,
      },
    };
    assert.deepEqual(windowedInteractive(pruned, BATCH_ARRIVAL_MS, RUN_END_MS), { idle: emittedWindows.idle, contended: emittedWindows.contended });
    const mismatched = { classes: { interactive: { samples: [], windows: { ...emittedWindows, boundaryMs: 999 } }, batch: servedBatch } };
    assert.deepEqual(windowedInteractive(mismatched, BATCH_ARRIVAL_MS, RUN_END_MS), { idle: noCompletions, contended: noCompletions });
  });

  test("a summary without samples completed nothing in either window", () => {
    for (const summary of [null, undefined, {}, { classes: null }, { classes: { interactive: null } }]) {
      assert.deepEqual(windowedInteractive(summary, BATCH_ARRIVAL_MS, RUN_END_MS), { idle: noCompletions, contended: noCompletions });
    }
  });

  test("a window with no length has a count but no rate", () => {
    const summary = runSummary({ idleRate: 6, contendedRate: 4, batch: servedBatch });
    const all = { completed: 210, goodputRps: 4.667, p50Ms: 5000, p95Ms: 5000, ttftP50Ms: 1250 };
    const none = { ...noCompletions, goodputRps: null };
    assert.deepEqual(windowedInteractive(summary, 0, RUN_END_MS), { idle: none, contended: all });
    assert.deepEqual(windowedInteractive(summary, BATCH_ARRIVAL_MS, BATCH_ARRIVAL_MS), {
      idle: { completed: 90, goodputRps: 6, p50Ms: 3000, p95Ms: 3000, ttftP50Ms: 750 }, contended: none,
    });
    assert.deepEqual(windowedInteractive(summary, RUN_END_MS, BATCH_ARRIVAL_MS), { idle: all, contended: none });
  });
});

describe("lendingMetrics", () => {
  test("occupancy above the interactive ceiling while batch is idle is borrowed capacity", () => {
    const metrics = metricsFor(runSummary({ idleRate: 6, contendedRate: 4, batch: servedBatch }));
    assert.deepEqual(metrics, {
      batchArrivalMs: 15_000,
      interactiveCeiling: 28,
      envelope: 32,
      idleWindow: {
        peakActive: 32, borrowedSlots: 4, borrowed: true,
        interactive: { completed: 90, goodputRps: 6, p50Ms: 3000, p95Ms: 3000, ttftP50Ms: 750 },
      },
      contendedWindow: { peakActive: 32, interactive: { completed: 120, goodputRps: 4, p50Ms: 5000, p95Ms: 5000, ttftP50Ms: 1250 } },
      floorReassertion: {
        batchFirstAttemptAtMs: 15_100, batchFirstResponseHeadersAtMs: 15_300, batchFirstSuccessAtMs: 15_400,
        responseHeadersGapMs: 200, firstSuccessGapMs: 300, batchSuccess: 12, responseHeadersObserved: true, reasserted: true,
      },
      handoverCostPercent: 33.33,
    });
    assert.deepEqual(Object.keys(metrics), ["batchArrivalMs", "interactiveCeiling", "envelope", "idleWindow", "contendedWindow", "floorReassertion", "handoverCostPercent"]);
    assert.deepEqual(Object.keys(metrics.floorReassertion), [
      "batchFirstAttemptAtMs", "batchFirstResponseHeadersAtMs", "batchFirstSuccessAtMs", "responseHeadersGapMs", "firstSuccessGapMs",
      "batchSuccess", "responseHeadersObserved", "reasserted",
    ]);
  });

  test("a static split never exceeds its ceiling, so nothing reads as borrowed", () => {
    const metrics = metricsFor(runSummary({ idleRate: 5, contendedRate: 4, batch: servedBatch }), buckets(28, 32));
    assert.deepEqual(metrics.idleWindow, { peakActive: 28, borrowedSlots: 0, borrowed: false, interactive: { completed: 75, goodputRps: 5, p50Ms: 3000, p95Ms: 3000, ttftP50Ms: 750 } });
    assert.equal(metrics.handoverCostPercent, 20);
    const fullCeiling = lendingMetrics({
      summary: runSummary({ idleRate: 6, contendedRate: 4, batch: servedBatch }), peakActiveBySecond: buckets(32, 32),
      batchArrivalMs: BATCH_ARRIVAL_MS, runEndMs: RUN_END_MS, interactiveCeiling: 32, envelope: 32,
    });
    assert.deepEqual([fullCeiling.idleWindow.borrowedSlots, fullCeiling.idleWindow.borrowed], [0, false]);
  });

  test("a batch class that never completed is a floor that did not come back", () => {
    const starved = metricsFor(runSummary({ idleRate: 6, contendedRate: 6, batch: starvedBatch }));
    assert.deepEqual(starved.floorReassertion, {
      batchFirstAttemptAtMs: 15_100, batchFirstResponseHeadersAtMs: null, batchFirstSuccessAtMs: null,
      responseHeadersGapMs: null, firstSuccessGapMs: null, batchSuccess: 0, responseHeadersObserved: false, reasserted: false,
    });
    assert.equal(starved.handoverCostPercent, 0);
    const absent = metricsFor(runSummary({ idleRate: 6, contendedRate: 6 }));
    assert.deepEqual(absent.floorReassertion, {
      batchFirstAttemptAtMs: null, batchFirstResponseHeadersAtMs: null, batchFirstSuccessAtMs: null,
      responseHeadersGapMs: null, firstSuccessGapMs: null, batchSuccess: 0, responseHeadersObserved: false, reasserted: false,
    });
  });

  test("an older result file's admission times are read as response-header times", () => {
    const legacy = { success: 3, firstAttemptAtMs: 15_100, firstAdmissionAtMs: 15_250, admissionGapMs: 150 };
    assert.deepEqual(metricsFor(runSummary({ idleRate: 6, contendedRate: 6, batch: legacy })).floorReassertion, {
      batchFirstAttemptAtMs: 15_100, batchFirstResponseHeadersAtMs: 15_250, batchFirstSuccessAtMs: null,
      responseHeadersGapMs: 150, firstSuccessGapMs: null, batchSuccess: 3, responseHeadersObserved: true, reasserted: true,
    });
  });

  test("without occupancy buckets or a summary the unknowns stay unknown", () => {
    for (const peaks of [[], null]) {
      const metrics = metricsFor(runSummary({ idleRate: 6, contendedRate: 4, batch: servedBatch }), peaks);
      assert.deepEqual([metrics.idleWindow.peakActive, metrics.idleWindow.borrowedSlots, metrics.idleWindow.borrowed, metrics.contendedWindow.peakActive], [null, null, null, null]);
      assert.equal(metrics.handoverCostPercent, 33.33);
    }
    const nothing = metricsFor(null);
    assert.deepEqual([nothing.idleWindow.interactive, nothing.contendedWindow.interactive, nothing.handoverCostPercent], [noCompletions, noCompletions, null]);
    assert.equal(nothing.floorReassertion.reasserted, false);
  });

  test("uses the load generator's windows for the handover cost", () => {
    const metrics = metricsFor({ classes: { interactive: { windows: emittedWindows }, batch: servedBatch } });
    assert.deepEqual([metrics.idleWindow.interactive, metrics.contendedWindow.interactive], [emittedWindows.idle, emittedWindows.contended]);
    assert.equal(metrics.handoverCostPercent, 33.33);
  });

  test("a per-replica ceiling above the fleet envelope is refused as a misconfiguration", () => {
    assert.throws(() => lendingMetrics({
      summary: runSummary({ idleRate: 5, contendedRate: 4, batch: servedBatch }), peakActiveBySecond: buckets(8, 8),
      batchArrivalMs: BATCH_ARRIVAL_MS, runEndMs: RUN_END_MS, interactiveCeiling: 40, envelope: ENVELOPE,
    }), { message: "interactiveCeiling 40 exceeds the provider envelope 32; it must be the fleet-wide slot count, not a per-replica cap" });
  });
});

describe("lendingComparison", () => {
  const staticArm = metricsFor(runSummary({ idleRate: 5, contendedRate: 4, batch: servedBatch }), buckets(28, 32));
  const lendingArm = metricsFor(runSummary({ idleRate: 6, contendedRate: 4, batch: { ...servedBatch, firstResponseHeadersAtMs: 16_000, responseHeadersGapMs: 900 } }));

  test("lending is observed only when idle occupancy actually rose", () => {
    const comparison = lendingComparison(staticArm, lendingArm);
    assert.deepEqual(comparison, {
      idlePeakActiveGain: 4,
      lendingObserved: true,
      idleGoodputChangePercent: 20,
      batchResponseHeadersGapStaticMs: 200,
      batchResponseHeadersGapLendingMs: 900,
      responseHeadersCostMs: 700,
      bothReasserted: true,
    });
    assert.deepEqual(Object.keys(comparison), [
      "idlePeakActiveGain", "lendingObserved", "idleGoodputChangePercent", "batchResponseHeadersGapStaticMs",
      "batchResponseHeadersGapLendingMs", "responseHeadersCostMs", "bothReasserted",
    ]);
  });

  test("a policy compared with itself, or with a better one, shows no lending", () => {
    const same = lendingComparison(staticArm, staticArm);
    assert.deepEqual([same.idlePeakActiveGain, same.lendingObserved, same.idleGoodputChangePercent, same.responseHeadersCostMs], [0, false, 0, 0]);
    const reversed = lendingComparison(lendingArm, staticArm);
    assert.deepEqual([reversed.idlePeakActiveGain, reversed.lendingObserved, reversed.idleGoodputChangePercent, reversed.responseHeadersCostMs], [-4, false, -16.67, -700]);
  });

  test("a missing arm leaves the comparison unknown", () => {
    const unknown = { idlePeakActiveGain: null, lendingObserved: false, idleGoodputChangePercent: null, responseHeadersCostMs: null, bothReasserted: false };
    assert.deepEqual(lendingComparison(null, lendingArm), { ...unknown, batchResponseHeadersGapStaticMs: null, batchResponseHeadersGapLendingMs: 900 });
    assert.deepEqual(lendingComparison(staticArm, undefined), { ...unknown, batchResponseHeadersGapStaticMs: 200, batchResponseHeadersGapLendingMs: null });
    assert.deepEqual(lendingComparison({}, {}), { ...unknown, batchResponseHeadersGapStaticMs: null, batchResponseHeadersGapLendingMs: null });
    assert.equal(lendingComparison({ idleWindow: { peakActive: 0 } }, lendingArm).idlePeakActiveGain, null);
  });

  test("reads an older result file's admission gap, and rounds the cost to one place", () => {
    const comparison = lendingComparison(
      { floorReassertion: { admissionGapMs: 100, reasserted: true } },
      { floorReassertion: { admissionGapMs: 350.26, reasserted: true } },
    );
    assert.deepEqual(
      [comparison.batchResponseHeadersGapStaticMs, comparison.batchResponseHeadersGapLendingMs, comparison.responseHeadersCostMs, comparison.bothReasserted],
      [100, 350.26, 250.3, true],
    );
  });
});

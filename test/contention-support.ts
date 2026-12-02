/**
 * Shared builders for the local contention unit tests: a sample of a managed
 * arm, a load summary, and a seed whose three arms and evidence pass the proof.
 */
import { capacityInvariantViolations } from "../demo/local-contention-invariants-lib.ts";
import { summarizeClassHandoffSafety, summarizeLendingEpisodes } from "../demo/local-contention-lending-lib.ts";
import { summarizeArmClasses } from "../demo/local-contention-metrics-lib.ts";
import { nominalClassGrant } from "../demo/local-contention-policy-lib.ts";
import { compareLocalContention } from "../demo/local-contention-sweep-proof-lib.ts";
import type { ManagedClassSample, ManagedSample } from "../types/arm-telemetry.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";
import type { ContentionLoadClass, ContentionLoadSummary } from "../types/local-contention.ts";

/** When the fixture runs start, on the wall clock. */
export const RUN_START = Date.parse("2026-09-09T00:00:00.000Z");

/** An instant as Tyr and Latchflo write it, `offsetMs` into a fixture run. */
export const at = (offsetMs: number): string => new Date(RUN_START + offsetMs).toISOString();

/** What a test changes in a sample: either class's state, the pool, or the provenance ring's position. */
export interface SampleChange {
  interactive?: ManagedClassSample;
  batch?: ManagedClassSample;
  pool?: ManagedSample["pool"];
  provenanceNextSequence?: number | null;
}

/** A sample with both classes at their nominal grant and nothing in flight. */
export function sampleAt(offsetMs: number, change: SampleChange = {}): ManagedSample {
  const nominal = nominalClassGrant();
  const quiet = (admissionClass: string): ManagedClassSample => ({
    limits: { ...nominal[admissionClass] }, inFlight: 0, inFlightTokens: 0, borrowedConcurrent: 0, recentAdmissions: 0,
  });
  return {
    offsetMs,
    pool: change.pool ?? { maxConcurrent: 4, tokenBudget: 4_000, inFlight: 0, sharedMaxConcurrent: 0 },
    ...(change.provenanceNextSequence === undefined ? {} : { provenanceNextSequence: change.provenanceNextSequence }),
    classes: {
      interactive: { ...quiet("interactive"), ...change.interactive },
      batch: { ...quiet("batch"), ...change.batch },
    },
  };
}

/** A sample taken while the pool held no grant: Tyr had nothing to enforce. */
export const leaseGapAt = (offsetMs: number): ManagedSample => ({ offsetMs, pool: { maxConcurrent: 0, tokenBudget: 0 }, classes: {} });

/** The interactive class with its whole concurrency floor lent, down to the token slice that is never lent. */
export const LENT_FLOOR: ManagedClassSample = {
  limits: { protectedConcurrent: 0, maxConcurrent: 4, protectedInFlightTokens: 1_200, maxInFlightTokens: 4_000 },
};

/** What a test sets in a load summary. Anything left out takes the value of a run that went well. */
export interface LoadChange {
  /** The interactive TTFT p95 in the contention window, which is also the one contention-window sample's TTFT. */
  ttftContention?: number;
  goodputContention?: number;
  /** Batch completions in the borrow window. */
  borrowCompleted?: number;
  batchSuccess?: number;
  interactive?: ContentionLoadClass;
  batch?: ContentionLoadClass;
}

/** A load summary of a 90 s run whose interactive class returns at 60 s for 25 s. */
export function loadSummary({ ttftContention = 300, goodputContention = 0.3, borrowCompleted = 6, batchSuccess = 6, interactive = {}, batch = {} }: LoadChange = {}): ContentionLoadSummary {
  return {
    workload: { durationMs: 90_000 },
    config: { durationMs: 90_000, interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 },
    classes: {
      interactive: {
        logical: 20, attempts: 22, success: 18, outputTokens: 576, inputTokens: 1_940, inputTokensReported: 18, localReject: 2,
        localRejectReasons: { concurrency_limit: 2 }, localRejectConstraints: { admission_class_protection: 2 },
        borrowedDeadlineAbandoned: 0, transportError: 0, serverError: 0, upstreamReject: 0, exhausted: 0,
        admissionClassResponses: { interactive: 22 },
        phaseSamples: [
          { offsetMs: 1_500, arrivalMs: 1_000, latencyMs: 900, ttftMs: 100 },
          { offsetMs: 70_000, arrivalMs: 65_000, latencyMs: 1_200, ttftMs: ttftContention },
        ],
        windows: {
          idle: { completed: 6, goodputRps: 0.24, p50Ms: 900, p95Ms: 1_000, ttftP50Ms: 90, ttftP95Ms: 120 },
          borrow: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          contention: { completed: 9, goodputRps: goodputContention, p50Ms: 1_100, p95Ms: 2_000, ttftP50Ms: 400, ttftP95Ms: ttftContention },
          drainCompleted: 3,
        },
        ...interactive,
      },
      batch: {
        logical: 12, attempts: 15, success: batchSuccess, outputTokens: 384, inputTokens: 5_400, inputTokensReported: 6, localReject: 5,
        localRejectReasons: { concurrency_limit: 5 }, localRejectConstraints: { admission_class_protection: 5 },
        borrowedDeadlineAbandoned: 0, transportError: 0, serverError: 0, upstreamReject: 0, exhausted: 0,
        admissionClassResponses: { batch: 15 },
        phaseSamples: [{ offsetMs: 36_000, arrivalMs: 30_000, latencyMs: 6_000, ttftMs: 800 }],
        windows: {
          idle: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          borrow: { completed: borrowCompleted, goodputRps: 0.2, p50Ms: 6_000, p95Ms: 7_000, ttftP50Ms: 700, ttftP95Ms: 900 },
          contention: { completed: 2, goodputRps: 0.07, p50Ms: 8_000, p95Ms: 9_000, ttftP50Ms: 1_200, ttftP95Ms: 1_500 },
          drainCompleted: 1,
        },
        ...batch,
      },
    },
  };
}

/** One arm's result for a seed, from a load summary. */
export const armResult = (summary: ContentionLoadSummary, hash = "trace-hash") => ({ trace: { hash }, classes: summarizeArmClasses(summary) });

/**
 * The three arms of a seed that supports both hypotheses. The direct arm's
 * interactive requests queued behind batch (a 6 s TTFT tail, over the 5 s
 * objective), the static arm refused batch work, and the lending arm kept
 * interactive fast while completing three times the static arm's borrow-window
 * batch work.
 */
export function seedArms({ mofluxTtft = 300, directTtft = 6_000, mofluxBorrow = 6, staticBorrow = 2 } = {}) {
  return {
    direct: armResult(loadSummary({ ttftContention: directTtft, goodputContention: 0.1, borrowCompleted: 4 })),
    static: armResult(loadSummary({ ttftContention: 500, goodputContention: 0.25, borrowCompleted: staticBorrow })),
    moflux: armResult(loadSummary({ ttftContention: mofluxTtft, goodputContention: 0.3, borrowCompleted: mofluxBorrow })),
  };
}

/** A handoff's events in Latchflo's log: prepared with one drain grant, acknowledged, and committed. */
export function handoffEvents(handoffId: string, pool: string, startMs: number, firstId = 1): ControllerEvent[] {
  return [
    { id: firstId, type: "admission_class.handoff_prepared", createdAt: at(startMs), entityId: pool,
      payload: { pool, handoffId, grants: [{ grantId: `${handoffId}-drain`, role: "drain" }, { grantId: `${handoffId}-staged`, role: "staged" }] } },
    { id: firstId + 1, type: "admission_class.handoff_grant_applied", createdAt: at(startMs + 40), entityId: `${handoffId}-drain`, payload: { pool, handoffId } },
    { id: firstId + 2, type: "admission_class.handoff_committed", createdAt: at(startMs + 80), entityId: pool, payload: { pool, handoffId } },
  ];
}

/** The lending arm's evidence on a seed where nothing unsafe happened: one lend that came back when its owner asked. */
export function cleanEvidence() {
  const samples = [
    sampleAt(0),
    sampleAt(30_000, { interactive: LENT_FLOOR, batch: { inFlight: 3, borrowedConcurrent: 2 } }),
    sampleAt(60_000, { interactive: { ...LENT_FLOOR, recentRejections: 1, demandState: "demanding" }, batch: { inFlight: 3, borrowedConcurrent: 2 } }),
    sampleAt(60_250, { interactive: { inFlight: 1, demandState: "demanding" }, batch: { inFlight: 1 } }),
  ];
  return {
    invariants: capacityInvariantViolations(samples),
    lending: summarizeLendingEpisodes(samples),
    handoff: summarizeClassHandoffSafety(handoffEvents("h1", "local-moflux", 60_000), "local-moflux", { startedAtMs: RUN_START }),
  };
}

/** Everything the seed proof takes, for a seed that passes it. */
export function passingSeed() {
  const arms = seedArms();
  return { comparison: compareLocalContention(arms), arms, ...cleanEvidence(), warmupRequestsPerClass: 5 };
}

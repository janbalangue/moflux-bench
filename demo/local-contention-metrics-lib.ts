/**
 * Per-class metrics for one arm of the contention benchmark, read off a load
 * generator summary, and the percentile its aggregates are built on.
 */

import { dig } from "../load/json-lib.ts";
import { summarizeServerErrorCauses, zeroCapacityEnvelope } from "../load/rejection-lib.ts";
import { CONTENTION_WORKLOAD, HYPOTHESIS_THRESHOLDS } from "./local-contention-lib.ts";
import type {
  ContentionLoadSummary,
  ContentionLoadWindow,
  ContentionPhaseSample,
} from "../types/local-contention.ts";

/** The two limits a completed interactive request must meet to count as useful work. */
export interface SloThresholds {
  interactiveSloTtftMaxMs: number;
  interactiveSloLatencyMaxMs: number;
}

/** `Number.isFinite` as a guard, so that a filtered list is a list of numbers. */
export const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

/** Nearest-rank percentile over finite values only; null when there are none. */
export function percentile(values: readonly unknown[], quantile: number): number | null {
  const finite = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const index = Math.min(
    finite.length - 1,
    Math.max(0, Math.ceil(quantile * finite.length) - 1),
  );
  return +finite[index].toFixed(2);
}

/** Median helper used for cross-seed aggregates. */
export function median(values: readonly unknown[]): number | null {
  return percentile(values, 0.5);
}

/** A count as a number: zero for anything that is not a positive finite number. */
export function count(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/**
 * A finite number, or `null`. Used wherever a value may legitimately be absent.
 *
 * `0` and "missing" are different claims and the summary must not conflate
 * them. Before 0.34.0 a window in which every request was rejected reported
 * `ttftP95Ms: 0`, which reads as the fastest window in the run.
 */
export function observed(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * One phase window, with counts and rates kept numeric and distributions kept
 * honest.
 *
 * `completed: 0` really is zero completions and `goodputRps: 0` really is zero
 * useful work per second — both are measurements. The four percentiles are
 * `null` at zero completions, and are forced to `null` even if an upstream
 * summary supplied a zero, so a summary produced by an older load generator
 * cannot reintroduce the lie through this path.
 */
function windowMetrics(
  window: ContentionLoadWindow | null | undefined,
  { sloGoodputRps = null }: { sloGoodputRps?: number | null } = {},
) {
  if (!window) return null;
  const completed = count(window.completed);
  const distribution = (value: unknown) => (completed > 0 ? observed(value) : null);
  return Object.freeze({
    completed,
    goodputRps: observed(window.goodputRps),
    sloGoodputRps,
    latencyP50Ms: distribution(window.p50Ms),
    latencyP95Ms: distribution(window.p95Ms),
    ttftP50Ms: distribution(window.ttftP50Ms),
    ttftP95Ms: distribution(window.ttftP95Ms),
  });
}

function phaseArrivalMs(sample: ContentionPhaseSample | null | undefined): number | null {
  const arrival = Number(sample?.arrivalMs);
  if (Number.isFinite(arrival)) return arrival;
  const legacy = Number(sample?.offsetMs);
  return Number.isFinite(legacy) ? legacy : null;
}

function contentionSloGoodput(
  samples: readonly (ContentionPhaseSample | null | undefined)[],
  loadgenSummary: ContentionLoadSummary | null | undefined,
  thresholds: SloThresholds = HYPOTHESIS_THRESHOLDS,
): number | null {
  const config = loadgenSummary?.config ?? {};
  const fromMs = Number(config.interactiveResumeStartMs ?? CONTENTION_WORKLOAD.interactiveResumeStartMs);
  const durationMs = Number(config.interactiveResumeDurationMs ?? CONTENTION_WORKLOAD.interactiveResumeDurationMs);
  const toMs = fromMs + durationMs;
  if (!(durationMs > 0)) return null;
  const useful = samples.filter((sample) => {
    const arrivalMs = phaseArrivalMs(sample);
    return (
      arrivalMs !== null &&
      arrivalMs >= fromMs &&
      arrivalMs < toMs &&
      Number(sample?.ttftMs) <= thresholds.interactiveSloTtftMaxMs &&
      Number(sample?.latencyMs) <= thresholds.interactiveSloLatencyMaxMs
    );
  }).length;
  return +(useful / (durationMs / 1000)).toFixed(4);
}

/**
 * Per-class metrics for one arm, read straight off a load-generator summary.
 *
 * Every field is either something the client observed or something Tyr told it
 * in a response header. Nothing is inferred about the server's internal state.
 */
export function summarizeArmClasses(
  loadgenSummary: ContentionLoadSummary | null | undefined,
  thresholds: SloThresholds = HYPOTHESIS_THRESHOLDS,
) {
  const classes = loadgenSummary?.classes ?? {};
  const classMetrics = (workload: string) => {
    const values = classes[workload] ?? {};
    const windows = values.windows ?? {};
    const rejectionDetails = (Array.isArray(values.localRejectDetails)
      ? values.localRejectDetails
      : []
    ).map((detail) => Object.freeze({
      pool: detail?.pool ?? null,
      reason: detail?.reason ?? null,
      grantUnavailable: detail?.grantUnavailable === true,
      count: count(detail?.count),
      requestedMin: observed(detail?.requestedMin),
      requestedMax: observed(detail?.requestedMax),
      availableMin: observed(detail?.availableMin),
      availableMax: observed(detail?.availableMax),
      budgetMin: observed(detail?.budgetMin),
      budgetMax: observed(detail?.budgetMax),
    }));
    const rejectSnapshots = Array.isArray(values.localRejectSnapshots)
      ? values.localRejectSnapshots
      : [];
    // Classified from Tyr's own detail rather than the load generator's flag,
    // so summaries of results recorded before the flag existed agree.
    const grantUnavailableSnapshots = rejectSnapshots
      .filter((snapshot) => zeroCapacityEnvelope(snapshot?.detail))
      .map((snapshot) => Object.freeze({
        requestId: snapshot?.requestId ?? null,
        requestClass: snapshot?.requestClass ?? null,
        attempt: observed(snapshot?.attempt),
        rejectedAtMs: observed(snapshot?.rejectedAtMs),
        reason: snapshot?.reason ?? null,
        admissionRevision: observed(snapshot?.admissionRevision ?? dig(snapshot?.detail, "limitRevision")),
        grantId: snapshot?.grant?.id ?? null,
      }));
    const budgetRejectionSnapshots = rejectSnapshots
      .filter((snapshot) =>
        snapshot?.reason === "budget_limit" && !zeroCapacityEnvelope(snapshot?.detail))
      .map((snapshot) => Object.freeze({
        requestId: snapshot?.requestId ?? null,
        requestClass: snapshot?.requestClass ?? null,
        attempt: observed(snapshot?.attempt),
        rejectedAtMs: observed(snapshot?.rejectedAtMs),
        constraint: dig(snapshot?.detail, "constraint") ?? null,
        globalInFlight: observed(dig(snapshot?.detail, "inFlight")),
        globalMaxConcurrent: observed(dig(snapshot?.detail, "maxConcurrent")),
        pending: observed(dig(snapshot?.detail, "pending")),
        maxQueue: observed(dig(snapshot?.detail, "maxQueue")),
        tokenBudget: Object.freeze({
          budget: observed(dig(snapshot?.detail, "tokenBudget", "budget")),
          inFlightTokens: observed(dig(snapshot?.detail, "tokenBudget", "inFlightTokens")),
          effectiveBudget: observed(dig(snapshot?.detail, "tokenBudget", "effectiveBudget")),
          available: observed(dig(snapshot?.detail, "tokenBudget", "available")),
          requested: observed(dig(snapshot?.detail, "tokenBudget", "requested")),
        }),
      }));
    const logical = count(values.logical);
    const success = count(values.success);
    const samples = Array.isArray(values.phaseSamples) ? values.phaseSamples : [];
    const drainTimeoutSnapshots = Array.isArray(values.drainTimeoutSnapshots)
      ? values.drainTimeoutSnapshots
      : [];
    const contentionFromMs = Number(
      loadgenSummary?.config?.interactiveResumeStartMs ??
        CONTENTION_WORKLOAD.interactiveResumeStartMs,
    );
    const contentionDurationMs = Number(
      loadgenSummary?.config?.interactiveResumeDurationMs ??
        CONTENTION_WORKLOAD.interactiveResumeDurationMs,
    );
    const contentionToMs = contentionFromMs + contentionDurationMs;
    const drainTimeoutCensoredContention = drainTimeoutSnapshots.filter((snapshot) => {
      const arrivalMs = Number(snapshot?.arrivalMs);
      return (
        Number.isFinite(arrivalMs) &&
        arrivalMs >= contentionFromMs &&
        arrivalMs < contentionToMs
      );
    }).length;
    const latencies = samples.map((sample) => Number(sample.latencyMs));
    const ttfts = samples.map((sample) => Number(sample.ttftMs));
    const durationMs = Number(
      loadgenSummary?.config?.durationMs ??
        loadgenSummary?.workload?.durationMs ??
        CONTENTION_WORKLOAD.durationMs,
    );
    const spanSeconds = durationMs / 1000;
    const interactiveSloGoodput =
      workload === "interactive" ? contentionSloGoodput(samples, loadgenSummary, thresholds) : null;
    return Object.freeze({
      logical,
      attempts: count(values.attempts),
      success,
      successRate: logical > 0 ? +(success / logical).toFixed(4) : null,
      goodputRps: spanSeconds > 0 ? +(success / spanSeconds).toFixed(4) : null,
      // `percentile` is already null-on-empty; the class carries `success` so a
      // reader can tell a missing distribution from a fast one.
      ttftMs: Object.freeze({
        p50: percentile(ttfts, 0.5),
        p95: percentile(ttfts, 0.95),
      }),
      latencyMs: Object.freeze({
        p50: percentile(latencies, 0.5),
        p95: percentile(latencies, 0.95),
      }),
      completionTokens: count(values.outputTokens),
      promptTokens: count(values.inputTokens),
      promptTokenReports: count(values.inputTokensReported),
      totalTokens: count(values.outputTokens) + count(values.inputTokens),
      /** Admission refusals: Tyr said no before any upstream work was spent. */
      rejectedAdmissions: count(values.localReject),
      rejectionReasons: Object.freeze({ ...(values.localRejectReasons ?? {}) }),
      rejectionConstraints: Object.freeze({ ...(values.localRejectConstraints ?? {}) }),
      /** Compact admission-time token ranges; full snapshots stay in the arm file. */
      rejectionDetails: Object.freeze(rejectionDetails),
      /** Exact binding state for token refusals, without unrelated rejection payloads. */
      budgetRejectionSnapshots: Object.freeze(budgetRejectionSnapshots),
      /**
       * Refusals made with a zero capacity envelope (no live grant), under any
       * reported reason. A control-plane gap, not token pressure or contention.
       */
      grantUnavailableRejections: grantUnavailableSnapshots.length,
      grantUnavailableSnapshots: Object.freeze(grantUnavailableSnapshots),
      /** Zero by construction: no arm here configures a borrowed-slot deadline. */
      deadlineAbandonments: count(values.borrowedDeadlineAbandoned),
      tornStreams: count(values.transportError),
      serverErrors: count(values.serverError),
      /** 5xx responses by Tyr's `error.cause.code`, else `error.type`, else status. */
      serverErrorCauses: summarizeServerErrorCauses(values.serverErrorSnapshots),
      requestErrors: count(values.requestError),
      requestErrorReasons: Object.freeze({ ...(values.requestErrorReasons ?? {}) }),
      upstreamRejects: count(values.upstreamReject),
      exhausted: count(values.exhausted),
      /**
       * Requests still incomplete when the direct arm reached its absolute
       * drain ceiling. They are censored failures, not successful tail samples.
       */
      drainTimeoutCensored: count(values.drainTimeoutCensored),
      drainTimeoutCensoredContention,
      admissionClassResponses: Object.freeze({ ...(values.admissionClassResponses ?? {}) }),
      windows: Object.freeze({
        idle: windowMetrics(windows.idle),
        borrow: windowMetrics(windows.borrow),
        contention: windowMetrics(windows.contention, { sloGoodputRps: interactiveSloGoodput }),
        drainCompleted: count(windows.drainCompleted),
      }),
    });
  };
  const out: Record<string, ReturnType<typeof classMetrics>> = {};
  for (const workload of ["interactive", "batch"]) out[workload] = classMetrics(workload);
  return Object.freeze(out);
}
